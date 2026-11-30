import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://supabase.invalid";

export const supabase = createClient(
  supabaseUrl,
  "sb_publishable_panel_proxy",
  {
    accessToken: async () => null,
    global: {
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (!/^\/(?:rest|storage)\/v1\//.test(url.pathname)) throw new Error("Ruta del panel no disponible");
        const headers = new Headers(init?.headers);
        headers.delete("Authorization");
        headers.delete("apikey");
        const target = `/api/panel/data${url.pathname}${url.search}`;
        const options = { ...init, headers, credentials: "same-origin", cache: "no-store" } as const;
        const response = await fetch(target, options);
        if (response.status !== 401 || response.headers.get("X-Panel-Session") !== "expired") return response;
        if ((await panelAction("read")).status !== "allowed") return response;
        return fetch(target, options);
      },
    },
  },
);

export type Role = "admin" | "moderator";

export type PanelAccess =
  | { status: "denied" | "verify" | "enroll" | "error" }
  | { status: "allowed"; roles: Role[] };

export type PanelSession = (PanelAccess | { status: "signed_out" | "logout_unconfirmed" }) & {
  email?: string;
  userId?: string;
  factor?: { id: string; qr: string; secret: string };
};

export async function panelAction(action: "read" | "login" | "logout" | "enroll" | "verify", fields = {}): Promise<PanelSession> {
  const send = async () => {
    const response = await fetch("/api/panel/session", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...fields }),
    });
    return response.json() as Promise<PanelSession>;
  };
  try {
    return await (navigator.locks ? navigator.locks.request("haiti-panel-session", send) : send());
  } catch {
    return { status: "error" };
  }
}

export function clearLegacyPanelSession() {
  const project = new URL(supabaseUrl).hostname.split(".")[0];
  try {
    window.localStorage.removeItem(`sb-${project}-auth-token`);
  } catch {
    // El navegador puede bloquear el acceso al almacenamiento local.
  }
}

export function usd(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `$${Number(v).toFixed(2)}`;
}

export function fmtDate(v: string | null | undefined, withTime = true): string {
  if (!v) return "—";
  const d = new Date(v);
  return withTime
    ? d.toLocaleString("es", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("es", { day: "2-digit", month: "short", year: "numeric" });
}

export function htg(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `${Number(v).toLocaleString("es", { maximumFractionDigits: 0 })} HTG`;
}

/** Lee un ajuste de platform_settings (jsonb) con valor por defecto. */
export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const { data } = await supabase.from("platform_settings").select("value").eq("key", key).maybeSingle();
  return data ? ({ ...fallback, ...(data.value as object) } as T) : fallback;
}

export async function saveSetting(key: string, value: unknown): Promise<string | null> {
  const { error } = await supabase
    .from("platform_settings")
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  return error?.message ?? null;
}

export function toCsv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const cols = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    let s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    if (typeof v !== "number" && (/^[\t\r\n]/.test(s) || /^\s*[=+\-@＝＋－＠]/u.test(s))) s = `'${s}`;
    return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map(esc).join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

/** Descarga filas como CSV (conciliación, informes). */
export function downloadCsv(filename: string, rows: Record<string, unknown>[]) {
  if (rows.length === 0) return;
  const url = URL.createObjectURL(new Blob(["\ufeff" + toCsv(rows)], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const MISSION_STATUS_ES: Record<string, string> = {
  DRAFT: "Borrador",
  IN_REVIEW: "En revisión",
  APPROVED: "Aprobada",
  SCHEDULED: "Programada",
  ACTIVE: "Activa",
  PAUSED: "Pausada",
  COMPLETED: "Cerrada",
  EXPIRED: "Vencida",
  CANCELLED: "Cancelada",
  ARCHIVED: "Archivada",
};
