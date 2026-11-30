import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const panelOrigin = "http://localhost:3401";
const providerOrigin = "http://127.0.0.1:54331";
const accessName = "__Host-haiti-panel-access";
const refreshName = "__Host-haiti-panel-refresh";
const factor = { id: "synthetic-factor", status: "verified", factor_type: "totp", friendly_name: "Test" };
const staff = { id: "e2c25368-8313-4311-b6cd-b2ced5100d13", email: "staff@example.invalid", app_metadata: {}, user_metadata: {}, factors: [factor] };
const member = { ...staff, id: "4ee9f14d-fef1-44d0-8bb4-103179c9511d", email: "member@example.invalid" };

function jwt(user, aal, exp = Math.floor(Date.now() / 1000) + 3600) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: user.id, aal, exp, role: "authenticated" })}`;
  return `${body}.${createHmac("sha256", "local-fixture-only").update(body).digest("base64url")}`;
}

async function startPanel(t, localOrigin, configuredOrigin) {
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "localhost", "-p", new URL(localOrigin).port], {
    env: { ...process.env, PANEL_ORIGIN: configuredOrigin, SUPABASE_URL: providerOrigin, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_local_synthetic" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childOutput = "";
  child.stdout.on("data", (data) => { childOutput += data; });
  child.stderr.on("data", (data) => { childOutput += data; });
  t.after(() => child.kill());
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await fetch(localOrigin, { redirect: "manual" }).then(() => true).catch(() => false)) break;
    assert.equal(child.exitCode, null, childOutput);
    assert.ok(attempt < 39, childOutput);
    await delay(250);
  }
  return () => childOutput;
}

test("compiled panel enforces sessions, CSRF, MFA and role boundaries over HTTP", { timeout: 45_000 }, async (t) => {
  const aal1 = jwt(staff, "aal1");
  const aal2 = jwt(staff, "aal2");
  const aal2Member = jwt(member, "aal2");
  const expired = jwt(staff, "aal2", Math.floor(Date.now() / 1000) - 1);
  const users = new Map([[aal1, staff], [aal2, staff], [aal2Member, member]]);
  const session = (user, token, refresh = "local-refresh-a") => ({ access_token: token, refresh_token: refresh, token_type: "bearer", expires_in: 3600, user });
  let staffEnabled = true;
  let adminEnabled = true;
  let relays = 0;
  let authLogoutStatus = 200;
  let fallbackAvailable = true;
  let fallbackRequests = 0;

  const provider = createServer(async (request, response) => {
    const url = new URL(request.url, providerOrigin);
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    const user = users.get(token);
    const send = (payload, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };

    if (url.pathname === "/auth/v1/token") {
      if (url.searchParams.get("grant_type") === "refresh_token") {
        return body.refresh_token === "local-refresh-a" ? send(session(staff, aal2, "local-refresh-b")) : send({ msg: "invalid" }, 400);
      }
      if (body.password !== "local-staging-password") return send({ msg: "invalid" }, 400);
      return body.email === staff.email ? send(session(staff, aal1)) : send(session(member, aal2Member));
    }
    if (url.pathname === "/auth/v1/user") return user ? send(user) : send({ msg: "invalid" }, 401);
    if (url.pathname === "/auth/v1/logout") return send({}, authLogoutStatus);
    if (url.pathname === "/rest/v1/rpc/revoke_panel_session") {
      assert.equal(token, aal2);
      assert.deepEqual(body, {});
      fallbackRequests++;
      return fallbackAvailable ? send(true) : send({}, 503);
    }
    if (url.pathname === "/auth/v1/factors/synthetic-factor/challenge" && user === staff) return send({ id: "challenge" });
    if (url.pathname === "/auth/v1/factors/synthetic-factor/verify" && user === staff) {
      return body.code === "111111" ? send(session(staff, aal2)) : send({ msg: "invalid" }, 400);
    }
    if (url.pathname === "/rest/v1/rpc/is_panel_staff") return send(user === staff && staffEnabled);
    if (url.pathname === "/rest/v1/rpc/has_role") return send(user === staff && staffEnabled && adminEnabled && token === aal2 && body.r === "admin");
    if (url.pathname === "/rest/v1/missions" && user === staff && token === aal2) {
      relays += 1;
      return send([{ id: "synthetic-mission", status: "DRAFT" }]);
    }
    return send({ msg: "no synthetic route" }, 404);
  });
  provider.listen(54331, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());

  const childOutput = await startPanel(t, panelOrigin, panelOrigin);

  const auth = (body, cookie, origin = panelOrigin) => fetch(`${panelOrigin}/api/panel/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
  const get = (path, cookie) => fetch(`${panelOrigin}${path}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
  const jar = (response) => response.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
  const missions = "/api/panel/data/rest/v1/missions";
  const signIn = (user) => auth({ action: "login", email: user.email, password: "local-staging-password" });
  const recoveryRequest = { action: "read" };

  assert.equal((await get("/retiros")).status, 307);
  assert.equal((await get(missions)).status, 401);
  assert.equal((await auth(recoveryRequest, null, "https://different.example.invalid")).status, 403);
  const nonStaff = await signIn(member);
  assert.equal(nonStaff.status, 401);
  assert.deepEqual(await nonStaff.json(), { status: "error" });
  assert.ok(nonStaff.headers.getSetCookie().every((cookie) => cookie.includes("Max-Age=0")));

  const login = await signIn(staff);
  assert.equal(login.status, 200);
  const loginBody = await login.json();
  assert.deepEqual(Object.keys(loginBody).sort(), ["email", "status", "userId"]);
  assert.equal(loginBody.status, "verify");
  const cookiesAal1 = jar(login);
  assert.equal(login.headers.getSetCookie().length, 2);
  assert.ok(login.headers.getSetCookie().every((cookie) => /; Secure; HttpOnly; SameSite=strict$/i.test(cookie)));
  assert.equal((await get(missions, cookiesAal1)).status, 403);
  assert.equal((await get("/retiros", cookiesAal1)).status, 307);
  assert.equal((await auth({ action: "verify", code: "222222" }, cookiesAal1)).status, 401);
  const authorized = await auth({ action: "verify", code: "111111" }, cookiesAal1);
  assert.equal(authorized.status, 200, childOutput());
  assert.deepEqual((await authorized.json()).roles, ["admin"]);
  const cookiesAal2 = jar(authorized);
  const page = await get("/retiros", cookiesAal2);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /nonce-[^']+/);
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  const response = await get(missions, cookiesAal2);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ id: "synthetic-mission", status: "DRAFT" }]);
  assert.equal(relays, 1);
  assert.equal((await get("/api/panel/data/auth/v1/user", cookiesAal2)).status, 404);
  const oldCookies = `${accessName}=${expired}; ${refreshName}=local-refresh-a`;
  assert.equal((await get(missions, oldCookies)).headers.get("x-panel-session"), "expired");
  const refresh = await auth(recoveryRequest, oldCookies);
  assert.equal((await refresh.json()).status, "allowed");
  assert.match(jar(refresh), /local-refresh-b/);

  adminEnabled = false;
  assert.equal((await get("/retiros", cookiesAal2)).status, 307);
  assert.equal((await get("/misiones", cookiesAal2)).status, 200);
  staffEnabled = false;
  assert.equal((await get(missions, cookiesAal2)).status, 403);
  assert.equal(relays, 1);
  const logout = await auth({ action: "logout" }, cookiesAal2);
  assert.deepEqual(await logout.json(), { status: "signed_out" });
  const clearedCookies = (response) => response.headers.getSetCookie().filter((cookie) => cookie.includes("Max-Age=0")).length;
  assert.equal(clearedCookies(logout), 2);
  assert.equal(fallbackRequests, 0);
  authLogoutStatus = 403;
  const fallback = await auth({ action: "logout" }, cookiesAal2);
  assert.equal(fallback.status, 200);
  assert.deepEqual(await fallback.json(), { status: "signed_out" });
  assert.equal(clearedCookies(fallback), 2);
  assert.equal(fallbackRequests, 1);
  authLogoutStatus = 503;
  fallbackAvailable = false;
  const unconfirmed = await auth({ action: "logout" }, cookiesAal2);
  assert.equal(unconfirmed.status, 503);
  assert.deepEqual(await unconfirmed.json(), { status: "logout_unconfirmed" });
  assert.equal(clearedCookies(unconfirmed), 2);
  assert.equal(fallbackRequests, 2);
  const logs = childOutput();
  assert.match(logs, /"event":"mfa_verification_failed"/);
  assert.match(logs, /"event":"data_access_denied"/);
  assert.match(logs, /"event":"provider_logout_failed"/);
  assert.match(logs, /"event":"logout_unconfirmed"/);
  for (const sensitive of [aal1, aal2, staff.email, "local-staging-password"]) {
    assert.equal(logs.includes(sensitive), false);
  }
});

test("compiled panel sends HTTP requests to its configured HTTPS origin", { timeout: 15_000 }, async (t) => {
  const localOrigin = "http://localhost:3403";
  await startPanel(t, localOrigin, "https://staging.example.invalid");
  const response = await fetch(localOrigin + "/retiros?tab=pendientes", { redirect: "manual" });
  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), "https://staging.example.invalid/retiros?tab=pendientes");
});
