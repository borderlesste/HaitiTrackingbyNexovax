import type { NextRequest } from "next/server";
import {
  allowPanelLogin, createPanelClient, getPanelAccess, limitedBody, panelAccessToken,
  panelEvent, panelJson, readPanelSession, revokePanelSession, sameOrigin, setPanelSession,
} from "@/lib/panel-server";

export async function POST(request: NextRequest) {
  if (!sameOrigin(request)) return panelJson({ status: "denied" }, 403);
  const raw = await limitedBody(request, 16_384);
  let body;
  try {
    body = raw && JSON.parse(raw);
  } catch {
    return panelJson({ status: "error" }, 400);
  }
  if (!body || !["read", "login", "logout", "enroll", "verify"].includes(body.action)) {
    return panelJson({ status: "error" }, 400);
  }

  if (body.action === "logout") {
    const revoked = await Promise.resolve()
      .then(() => revokePanelSession(createPanelClient(), request))
      .catch(() => false);
    if (!revoked) panelEvent("logout_unconfirmed");
    const response = revoked ? panelJson({ status: "signed_out" }) : panelJson({ status: "logout_unconfirmed" }, 503);
    return setPanelSession(response, null);
  }

  try {
    const client = createPanelClient();
    let session;
    if (body.action === "login") {
      const { email, password } = body;
      if (typeof email !== "string" || email.length > 254 || !email.trim().includes("@") ||
          typeof password !== "string" || password.length < 1 || password.length > 1024) {
        return panelJson({ status: "error" }, 400);
      }
      if (!allowPanelLogin(email.trim())) {
        panelEvent("login_rate_limited");
        return panelJson({ status: "error" }, 429);
      }
      const { data, error } = await client.auth.signInWithPassword({ email: email.trim(), password });
      if (!data.session) {
        panelEvent("login_failed");
        return panelJson({ status: "error" }, error?.status === 429 ? 429 : 401);
      }
      session = data.session;
    } else {
      session = await readPanelSession(client, request);
      if (!session) return setPanelSession(panelJson({ status: "signed_out" }), null);
    }

    let access = await getPanelAccess(client);
    if (access.status === "error") return panelJson(access, 503);
    if (access.status === "denied") {
      panelEvent("role_denied");
      await client.auth.signOut({ scope: "local" });
      return setPanelSession(body.action === "login" ? panelJson({ status: "error" }, 401) : panelJson(access, 403), null);
    }

    if (body.action === "enroll") {
      if (access.status !== "enroll") return panelJson({ status: "error" }, 403);
      const { data: factors, error: listError } = await client.auth.mfa.listFactors();
      if (listError) return panelJson({ status: "error" }, 503);
      for (const factor of factors.all) {
        if (factor.status === "unverified" && factor.factor_type === "totp" && factor.friendly_name?.startsWith("Panel ")) {
          const { error } = await client.auth.mfa.unenroll({ factorId: factor.id });
          if (error) return panelJson({ status: "error" }, 503);
        }
      }
      const { data, error } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: `Panel ${new Date().toISOString()}` });
      if (error || !data) return panelJson({ status: "error" }, 503);
      const response = panelJson({ status: "enroll", factor: { id: data.id, qr: data.totp.qr_code, secret: data.totp.secret } });
      return session.access_token === panelAccessToken(request) ? response : setPanelSession(response, session);
    }

    if (body.action === "verify") {
      if (access.status !== "verify" && access.status !== "enroll") return panelJson({ status: "error" }, 403);
      if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code)) return panelJson({ status: "error" }, 400);
      const { data: factors, error: listError } = await client.auth.mfa.listFactors();
      if (listError) return panelJson({ status: "error" }, 503);
      const factor = access.status === "verify" ? factors.totp[0] : factors.all.find((entry) =>
        entry.id === body.factorId && entry.status === "unverified" && entry.factor_type === "totp" && entry.friendly_name?.startsWith("Panel "));
      if (!factor) return panelJson({ status: "error" }, 403);
      const { error } = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code: body.code });
      if (error) {
        panelEvent("mfa_verification_failed");
        return panelJson({ status: "error" }, error.status === 429 ? 429 : 401);
      }
      const { data } = await client.auth.getSession();
      access = await getPanelAccess(client);
      if (!data.session || access.status !== "allowed") return panelJson({ status: "error" }, 403);
      session = data.session;
    }

    const response = panelJson({ ...access, email: session.user.email, userId: session.user.id });
    return session.access_token === panelAccessToken(request) ? response : setPanelSession(response, session);
  } catch {
    panelEvent("provider_request_failed");
    return panelJson({ status: "error" }, 503);
  }
}
