import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { allowPanelLogin, getPanelAccess, limitedBody, panelEvent, panelJson, panelOrigin, sameOrigin, setPanelSession } from "../src/lib/panel-server.ts";

process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.example.invalid";
process.env.PANEL_ORIGIN = "https://panel.example.invalid";
const { supabase, toCsv } = await import("../src/lib/supabase.ts");

test("access requires verified assurance and a server-confirmed staff role", async (t) => {
  const assurance = t.mock.fn();
  const rpc = t.mock.fn(async () => ({ data: true }));
  const client = { auth: { mfa: { getAuthenticatorAssuranceLevel: assurance } }, rpc };
  assurance.mock.mockImplementation(async () => ({ data: { currentLevel: "aal1", nextLevel: "aal1" } }));

  assert.deepEqual(await getPanelAccess(client), { status: "enroll" });
  assert.deepEqual(rpc.mock.calls.map((call) => call.arguments), [["is_panel_staff"]]);

  assurance.mock.mockImplementation(async () => ({ data: { currentLevel: "aal1", nextLevel: "aal2" } }));
  assert.deepEqual(await getPanelAccess(client), { status: "verify" });
  rpc.mock.mockImplementation(async () => ({ data: false }));
  assert.deepEqual(await getPanelAccess(client), { status: "denied" });

  assurance.mock.mockImplementation(async () => ({ data: { currentLevel: "aal2", nextLevel: "aal2" } }));
  assert.deepEqual(await getPanelAccess(client), { status: "denied" });
  rpc.mock.mockImplementation(async (name, args) => ({ data: name === "has_role" && args.r === "admin" }));
  assert.deepEqual(await getPanelAccess(client), { status: "allowed", roles: ["admin"] });
});

test("assurance and role lookup failures leave the panel closed", async (t) => {
  const assurance = t.mock.fn(async () => ({ error: new Error("unavailable") }));
  const rpc = t.mock.fn(async () => ({ error: new Error("unavailable") }));
  const client = { auth: { mfa: { getAuthenticatorAssuranceLevel: assurance } }, rpc };
  assert.deepEqual(await getPanelAccess(client), { status: "error" });
  assert.equal(rpc.mock.callCount(), 0);

  assurance.mock.mockImplementation(async () => ({ data: { currentLevel: "aal2", nextLevel: "aal2" } }));
  assert.deepEqual(await getPanelAccess(client), { status: "error" });
});

test("panel session cookies are host-bound, secure and absent from JSON", async () => {
  const result = setPanelSession(panelJson({ status: "allowed" }), { access_token: "opaque-access", refresh_token: "opaque-refresh" });
  const cookies = result.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  for (const cookie of cookies) assert.match(cookie, /^__Host-haiti-panel-.*; Path=\/; Secure; HttpOnly; SameSite=strict$/i);
  assert.deepEqual(await result.json(), { status: "allowed" });
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.ok(setPanelSession(panelJson({ status: "signed_out" }), null).headers.getSetCookie().every((cookie) => cookie.includes("Max-Age=0")));
});

test("panel rejects cross-origin mutations and oversized JSON", async () => {
  const url = "https://panel.example.invalid/api/panel/session";
  assert.equal(sameOrigin(new NextRequest(url, { method: "POST" })), false);
  assert.equal(sameOrigin(new NextRequest(url, { method: "POST", headers: { origin: "https://foreign.invalid" } })), false);
  assert.equal(sameOrigin(new NextRequest(url, { headers: { "sec-fetch-site": "same-site" } })), false);
  assert.equal(sameOrigin(new NextRequest(url, { method: "POST", headers: { origin: new URL(url).origin } })), true);
  assert.equal(sameOrigin(new NextRequest(url.replace("https:", "http:"), { method: "POST", headers: { origin: new URL(url).origin } })), false);
  assert.equal(panelOrigin(new NextRequest(url)).protocol, "https:");
  const request = (body) => new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(await limitedBody(request('{"ok":true}'), 16), '{"ok":true}');
  assert.equal(await limitedBody(request('{"ok":true}'), 5), null);
});

test("panel login limits repeat attempts for the same account and recovers after the window", () => {
  for (let i = 0; i < 8; i++) assert.equal(allowPanelLogin("staff@example.invalid", 1000), true);
  assert.equal(allowPanelLogin("STAFF@example.invalid", 1001), false);
  assert.equal(allowPanelLogin("other@example.invalid", 1001), true);
  assert.equal(allowPanelLogin("staff@example.invalid", 301000), true);
});

test("security alerts emit once per threshold window without account data", (t) => {
  const log = t.mock.method(console, "warn", () => {});
  for (let i = 0; i < 10; i++) panelEvent("mfa_verification_failed", 1000);
  for (let i = 0; i < 5; i++) panelEvent("mfa_verification_failed", 301000);
  const alerts = log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)).filter((entry) => entry.event === "security_alert");
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts[0], { area: "admin_panel", event: "security_alert", source: "mfa_verification_failed", count: 5, window_seconds: 300 });
  assert.deepEqual(alerts[1], alerts[0]);
});

test("the panel SDK sends data operations to its own origin without bearer tokens", async (t) => {
  const relay = t.mock.method(globalThis, "fetch", async (target) => Response.json(
    target.includes("/storage/") ? { signedURL: "/object/sign/evidence/photo.jpg?token=local" } : [{ id: "test" }],
  ));
  assert.deepEqual((await supabase.from("missions").select("id")).data, [{ id: "test" }]);
  const { data } = await supabase.storage.from("evidence").createSignedUrl("photo.jpg", 300);
  assert.equal(data.signedUrl, "https://supabase.example.invalid/storage/v1/object/sign/evidence/photo.jpg?token=local");
  const document = await supabase.storage.from("evidence").createSignedUrl("org-docs/document.pdf", 300, { download: true });
  assert.equal(new URL(document.data.signedUrl).searchParams.has("download"), true);
  assert.deepEqual(relay.mock.calls.map((call) => call.arguments[0]), [
    "/api/panel/data/rest/v1/missions?select=id",
    "/api/panel/data/storage/v1/object/sign/evidence/photo.jpg",
    "/api/panel/data/storage/v1/object/sign/evidence/org-docs/document.pdf",
  ]);
  for (const { arguments: [, init] } of relay.mock.calls) {
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.headers.has("authorization"), false);
    assert.equal(init.headers.has("apikey"), false);
  }
});

test("CSV protects text cells and preserves numeric values, quotes and line breaks", () => {
  assert.equal(toCsv([]), "");
  assert.equal(toCsv([{ nombre: "=literal", telefono: "+5091234", moneda: -12, coma: 'a,"b"', salto: "a\rb" }]),
    "nombre,telefono,moneda,coma,salto\n'=literal,'+5091234,-12,\"a,\"\"b\"\"\",\"a\rb\"");
  assert.equal(toCsv([{ texto: "  ＝literal", otro: "\tliteral" }]), "texto,otro\n'  ＝literal,'\tliteral");
});
