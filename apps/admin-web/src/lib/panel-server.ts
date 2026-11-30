import { createHash } from "node:crypto";
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server.js";
import type { PanelAccess, Role } from "./supabase";

const accessCookie = "__Host-haiti-panel-access";
const refreshCookie = "__Host-haiti-panel-refresh";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict", path: "/" } as const;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export function panelJson(data: object, status = 200) {
  return NextResponse.json(data, { status, headers: privateHeaders });
}

export function panelOrigin(request: NextRequest) {
  const configured = process.env.PANEL_ORIGIN || (process.env.NODE_ENV === "development" ? request.nextUrl.origin : "");
  try {
    const url = new URL(configured);
    if (url.origin === configured && (url.protocol === "https:" || (url.protocol === "http:" && loopbackHosts.has(url.hostname)))) return url;
  } catch {
    return null;
  }
  return null;
}

export function sameOrigin(request: NextRequest) {
  const expected = panelOrigin(request);
  if (!expected || expected.protocol !== request.nextUrl.protocol) return false;
  if (request.headers.get("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin") return false;
  const origin = request.headers.get("origin");
  return origin === expected.origin || (origin === null && request.method === "GET");
}

export async function limitedBody(request: Request, limit: number) {
  if (!request.body || !/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function panelConfig() {
  const url = new URL(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "");
  const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "";
  const legacyRole = key.startsWith("eyJ") ? JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString()).role : null;
  const loopback = loopbackHosts.has(url.hostname);
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (!key.startsWith("sb_publishable_") && legacyRole !== "anon")) {
    throw new Error("Configuración de Supabase inválida para el panel");
  }
  return { origin: url.origin, key };
}

export function createPanelClient() {
  const { origin, key } = panelConfig();
  return createClient(origin, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store", redirect: "error", signal: init?.signal ?? AbortSignal.timeout(10_000) }) },
  });
}

export function panelAccessToken(request: NextRequest) {
  return request.cookies.get(accessCookie)?.value;
}

export async function authorizePanel(request: NextRequest, requireAdmin = false) {
  const token = panelAccessToken(request);
  if (!token) return { status: "anonymous" } as const;
  const client = createPanelClient();
  const { data, error } = await client.auth.getClaims(token);
  if (error && (error.status === 429 || !error.status || error.status >= 500)) throw error;
  if (!data?.claims.sub) return { status: "expired" } as const;
  if (data.claims.aal !== "aal2") return { status: "denied" } as const;
  const result = requireAdmin
    ? await client.rpc("has_role", { r: "admin" }).setHeader("Authorization", `Bearer ${token}`)
    : await client.rpc("is_panel_staff").setHeader("Authorization", `Bearer ${token}`);
  if (result.error) throw result.error;
  return result.data === true ? { status: "allowed", token } as const : { status: "denied" } as const;
}

export async function readPanelSession(client: SupabaseClient, request: NextRequest) {
  const access_token = panelAccessToken(request);
  const refresh_token = request.cookies.get(refreshCookie)?.value;
  if (!access_token || !refresh_token) return null;
  const { data, error } = await client.auth.setSession({ access_token, refresh_token });
  if (error && (error.status === 429 || !error.status || error.status >= 500)) throw error;
  return data.session;
}

export async function revokePanelSession(client: SupabaseClient, request: NextRequest) {
  let token = panelAccessToken(request);
  if (!token && !request.cookies.has(refreshCookie)) return true;
  try {
    const session = await readPanelSession(client, request);
    token = session?.access_token ?? token;
    // La llamada directa conserva los errores de Auth y usa el JWT del usuario.
    if (token && !(await client.auth.admin.signOut(token, "local")).error) return true;
  } catch {
    // PostgREST puede revocar con el último JWT aunque Auth no responda.
  }
  panelEvent("provider_logout_failed");
  if (!token) return false;
  const { data, error } = await client.rpc("revoke_panel_session").setHeader("Authorization", `Bearer ${token}`);
  return !error && data === true;
}

export function setPanelSession(response: NextResponse, session: Session | null) {
  if (session) {
    response.cookies.set(accessCookie, session.access_token, cookieOptions);
    response.cookies.set(refreshCookie, session.refresh_token, cookieOptions);
  } else {
    response.cookies.set(accessCookie, "", { ...cookieOptions, maxAge: 0 });
    response.cookies.set(refreshCookie, "", { ...cookieOptions, maxAge: 0 });
  }
  return response;
}

export async function getPanelAccess(client: SupabaseClient): Promise<PanelAccess> {
  const { data: assurance, error: assuranceError } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
  if (assuranceError || !assurance?.currentLevel) return { status: "error" };
  if (assurance.currentLevel !== "aal2") {
    const { data, error } = await client.rpc("is_panel_staff");
    if (error) return { status: "error" };
    if (data !== true) return { status: "denied" };
    return { status: assurance.nextLevel === "aal2" ? "verify" : "enroll" };
  }

  const roles: Role[] = [];
  for (const r of ["admin", "moderator"] as const) {
    const { data, error } = await client.rpc("has_role", { r });
    if (error) return { status: "error" };
    if (data === true) roles.push(r);
  }
  return roles.length ? { status: "allowed", roles } : { status: "denied" };
}

const alertThresholds = new Map([
  ["login_failed", 10],
  ["mfa_verification_failed", 5],
  ["role_denied", 10],
  ["data_access_denied", 15],
]);
const alertWindows = new Map<string, { count: number; until: number }>();

export function panelEvent(event: string, now = Date.now()) {
  console.warn(JSON.stringify({ area: "admin_panel", event }));
  const threshold = alertThresholds.get(event);
  if (!threshold) return;
  let window = alertWindows.get(event);
  if (!window || window.until <= now) {
    window = { count: 0, until: now + 5 * 60_000 };
    alertWindows.set(event, window);
  }
  // shortcut: esta señal se agrega por instancia, delegarla al alojamiento para correlación distribuida.
  if (++window.count === threshold) {
    console.warn(JSON.stringify({ area: "admin_panel", event: "security_alert", source: event, count: threshold, window_seconds: 300 }));
  }
}

const loginAttempts = new Map<string, { count: number; until: number }>();

export function allowPanelLogin(email: string, now = Date.now()) {
  const key = createHash("sha256").update(email.toLowerCase()).digest("hex");
  let entry = loginAttempts.get(key);
  if (!entry || entry.until <= now) {
    if (loginAttempts.size >= 5_000) {
      for (const [id, attempt] of loginAttempts) if (attempt.until <= now) loginAttempts.delete(id);
      if (loginAttempts.size >= 5_000) return false;
    }
    entry = { count: 0, until: now + 5 * 60_000 };
    loginAttempts.set(key, entry);
  }
  // shortcut: el límite es por instancia, usar un contador compartido al distribuir el panel.
  return ++entry.count <= 8;
}
