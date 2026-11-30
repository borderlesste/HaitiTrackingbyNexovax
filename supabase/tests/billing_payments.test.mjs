import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createBillingHandler } from "../functions/billing-payments/handler.ts";
import { MoncashProvider } from "../functions/billing-payments/providers/moncash.ts";
import { StripeProvider, verifyStripeSignature } from "../functions/billing-payments/providers/stripe.ts";
import { decimal2, fromMinor, toMinor } from "../functions/billing-payments/providers/types.ts";

const base = "https://fixture.invalid";
const fnUrl = base + "/functions/v1/billing-payments";
const userAuth = "Bearer header.payload.sig";
const invoiceId = "0e226dcb-aba0-4168-90c8-6f7f09241960";
const paymentId = "4594bde3-b8ab-47df-87d7-66eb113285c0";
const whsec = "whsec_fixture";
const moncashToken = { token: "tok123", created: "2019-05-24 12:36:55:107", expired: "2019-05-24 12:46:55:107" };
const startBody = { state: "create", payment_id: paymentId, order_id: "2026112600000001", amount: "3814.00", currency: "HTG", invoice_number: "FAC-2026-000001", description: "Plan Negocio" };
const pendingPayment = { provider: "moncash", order_id: startBody.order_id, provider_ref: null, status: "CREATED" };

function sign(body, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac("sha256", whsec).update(`${t}.${body}`).digest("hex")}`;
}

function fixture({ starts = [{ status: 200, body: startBody }], moncashPayment = null, payments = [], paymentToken = moncashToken, storeStatus = 204, claim = () => 0 } = {}) {
  const calls = [];
  const responses = [...starts];
  const http = async (url, options = {}) => {
    const u = new URL(url);
    const body = options.body ? (String(options.body).startsWith("{") ? JSON.parse(options.body) : String(options.body)) : null;
    calls.push({ host: u.host, path: u.pathname, body, headers: options.headers ?? {} });
    if (u.pathname === "/auth/v1/user") return Response.json({ id: "70c04811-2765-4446-b7ed-b067bc4a0235" });
    if (u.pathname === "/rest/v1/rpc/begin_invoice_checkout") {
      const start = responses.shift();
      assert.ok(start, "unexpected checkout request");
      return Response.json(start.body, { status: start.status });
    }
    if (u.pathname === "/rest/v1/rpc/record_invoice_payment") return Response.json("paid");
    if (u.pathname === "/rest/v1/rpc/claim_billing_lookup") return Response.json(claim(body));
    if (u.pathname === "/rest/v1/rpc/store_invoice_checkout") return new Response(null, { status: storeStatus });
    if (u.pathname.startsWith("/rest/v1/rpc/")) return new Response(null, { status: 204 });
    if (u.pathname === "/rest/v1/invoice_payments") return Response.json(payments);
    if (u.pathname === "/Api/oauth/token") return Response.json({ access_token: "mc-token", expires_in: 59 });
    if (u.pathname === "/Api/v1/CreatePayment") return Response.json({ payment_token: paymentToken, status: 202, mode: "sandbox" }, { status: 202 });
    if (u.pathname === "/Api/v1/RetrieveOrderPayment" || u.pathname === "/Api/v1/RetrieveTransactionPayment") {
      return moncashPayment ? Response.json({ payment: moncashPayment, status: 200 }) : Response.json({ status: 404 }, { status: 404 });
    }
    if (u.host === "api.stripe.com" && u.pathname === "/v1/checkout/sessions") return Response.json({
      id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1", expires_at: 1795712400,
    });
    throw new Error("Unexpected " + url);
  };
  const handler = createBillingHandler({
    url: base, publicKey: "pk", serviceKey: "sb_secret_fixture", functionUrl: fnUrl,
    moncash: new MoncashProvider({ clientId: "id", clientSecret: "secret", live: false }, http, () => Date.UTC(2026, 10, 26)),
    stripe: new StripeProvider({ secretKey: "sk_test_x", webhookSecret: whsec }, http),
    stripeWebhookSecret: whsec,
  }, http);
  const call = (path, { method = "POST", body, headers = { authorization: userAuth } } = {}) =>
    handler(new Request(fnUrl + path, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }));
  return { calls, call };
}

test("importes exactos sin coma flotante", () => {
  assert.equal(decimal2(29), "29.00");
  assert.equal(decimal2("0.1"), "0.10");
  assert.equal(toMinor("19.99"), 1999);
  assert.equal(fromMinor(2900), "29.00");
  assert.throws(() => decimal2("1e3"));
  assert.throws(() => decimal2(-1));
});

test("checkout MonCash: importe de la base, token y URL del gateway sandbox", async () => {
  const { calls, call } = fixture();
  const res = await call("/checkout", { body: { invoice_id: invoiceId, provider: "moncash" } });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.url, "https://sandbox.moncashbutton.digicelgroup.com/Moncash-middleware/Payment/Redirect?token=tok123");
  const start = calls.find((c) => c.path === "/rest/v1/rpc/begin_invoice_checkout");
  assert.equal(start.headers.authorization, userAuth, "inicia con la sesión del cliente");
  const create = calls.find((c) => c.path === "/Api/v1/CreatePayment");
  assert.deepEqual(create.body, { amount: 3814, orderId: "2026112600000001" });
  const attach = calls.find((c) => c.path === "/rest/v1/rpc/store_invoice_checkout");
  assert.equal(attach.headers.apikey, "sb_secret_fixture");
  assert.equal(attach.body.p_expires_at, "2026-11-26T00:10:00.000Z");
});

test("checkout sin sesión o con datos no válidos", async () => {
  const { call } = fixture();
  assert.equal((await call("/checkout", { body: { invoice_id: invoiceId, provider: "moncash" }, headers: {} })).status, 401);
  assert.equal((await call("/checkout", { body: { invoice_id: "x", provider: "moncash" } })).status, 400);
  assert.equal((await call("/checkout", { body: { invoice_id: invoiceId, provider: "paypal" } })).status, 400);
});

test("checkout Stripe: centavos exactos e idempotencia por orden", async () => {
  const { calls, call } = fixture({ starts: [{ status: 200, body: { ...startBody, order_id: "2026112600000002", amount: "29.00", currency: "USD" } }] });
  const res = await call("/checkout", { body: { invoice_id: invoiceId, provider: "stripe" } });
  assert.equal(res.status, 200);
  const create = calls.find((c) => c.host === "api.stripe.com");
  const form = new URLSearchParams(create.body);
  assert.equal(form.get("line_items[0][price_data][unit_amount]"), "2900");
  assert.equal(form.get("metadata[order_id]"), "2026112600000002");
  assert.equal(create.headers["idempotency-key"], "checkout-2026112600000002");
});

test("checkout solo publica errores comerciales conocidos", async () => {
  const { call } = fixture({ starts: [
    { status: 400, body: { message: "Esta factura ya no está pendiente" } },
    { status: 400, body: { message: "Detalle interno del servidor" } },
  ] });
  const res = await call("/checkout", { body: { invoice_id: invoiceId, provider: "moncash" } });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).message, "Esta factura ya no está pendiente");
  const unexpected = await call("/checkout", { body: { invoice_id: invoiceId, provider: "moncash" } });
  assert.equal((await unexpected.json()).message, "No se pudo iniciar el pago.");
});

test("checkout reutiliza el enlace vigente y conserva un solo intento abierto", async () => {
  const checkoutUrl = "https://fixture.invalid/checkout";
  const { calls, call } = fixture({ starts: [
    { status: 200, body: { ...startBody, state: "reuse", checkout_url: checkoutUrl } },
    { status: 200, body: { state: "active" } },
  ] });
  const reused = await call("/checkout", { body: { invoice_id: invoiceId, provider: "moncash" } });
  assert.deepEqual(await reused.json(), { payment_id: paymentId, url: checkoutUrl, amount: "3814.00", currency: "HTG" });
  const waiting = await call("/checkout", { body: { invoice_id: invoiceId, provider: "stripe" } });
  assert.equal(waiting.status, 409);
  assert.ok(calls.every((c) => c.host === "fixture.invalid"));
});

test("checkout concilia el intento anterior antes de ofrecer otro enlace", async () => {
  const previous = { state: "reconcile", payment_id: paymentId, provider: "moncash", order_id: startBody.order_id };
  const body = { invoice_id: invoiceId, provider: "moncash" };
  const unpaid = fixture({ starts: [{ status: 200, body: previous }, { status: 200, body: startBody }] });
  assert.equal((await unpaid.call("/checkout", { body })).status, 200);
  const lookup = unpaid.calls.findIndex((c) => c.path.endsWith("/RetrieveOrderPayment"));
  const retired = unpaid.calls.findIndex((c) => c.path.endsWith("/retire_invoice_checkout"));
  assert.ok(lookup >= 0 && retired > lookup);
  const paid = fixture({
    starts: [{ status: 200, body: previous }],
    moncashPayment: { reference: previous.order_id, transaction_id: "1", cost: "3814", message: "successful" },
  });
  assert.equal((await paid.call("/checkout", { body })).status, 409);
  assert.ok(paid.calls.some((c) => c.path.endsWith("/record_invoice_payment")));
  assert.ok(!paid.calls.some((c) => c.path.endsWith("/CreatePayment")));
});

test("checkout solo entrega enlaces con vencimiento y registro confirmado", async () => {
  const body = { invoice_id: invoiceId, provider: "moncash" };
  for (const options of [{ paymentToken: { token: "tok123" } }, { storeStatus: 409 }]) {
    const { call, calls } = fixture(options);
    const res = await call("/checkout", { body });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).url, undefined);
    assert.ok(calls.some((c) => c.path.endsWith("/retire_invoice_checkout")));
  }
});

test("webhook Stripe: firma obligatoria y monto en decimal", async () => {
  const event = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { id: "cs_test_1", payment_status: "paid", amount_total: 2900, currency: "usd", metadata: { order_id: "2026112600000002" } } } });
  const { calls, call } = fixture();
  assert.equal((await call("/stripe/webhook", { body: event, headers: { "stripe-signature": "t=1,v1=00" } })).status, 400);
  assert.equal((await call("/stripe/webhook", { body: event, headers: { "stripe-signature": sign(event, Math.floor(Date.now() / 1000) - 3600) } })).status, 400);
  const ok = await call("/stripe/webhook", { body: event, headers: { "stripe-signature": sign(event) } });
  assert.equal(ok.status, 200);
  const record = calls.find((c) => c.path === "/rest/v1/rpc/record_invoice_payment");
  assert.equal(record.body.p_amount, "29.00");
  assert.equal(record.body.p_currency, "USD");
  assert.equal(record.body.p_event_id, "evt_1");
  assert.equal(record.body.p_order_id, "2026112600000002");
});

test("Stripe registra como cerrado un intento rechazado por el procesador", async () => {
  const event = JSON.stringify({ id: "evt_failed", type: "checkout.session.async_payment_failed", data: {
    object: { id: "cs_test_1", payment_status: "unpaid", amount_total: 2900, currency: "usd", metadata: { order_id: "2026112600000002" } },
  } });
  const { calls, call } = fixture();
  assert.equal((await call("/stripe/webhook", { body: event, headers: { "stripe-signature": sign(event) } })).status, 200);
  const close = calls.find((c) => c.path.endsWith("/confirm_invoice_checkout_closed"));
  assert.deepEqual(close.body, { p_provider: "stripe", p_order_id: "2026112600000002", p_status: "FAILED" });
});

test("retorno MonCash consulta la transacción antes de registrar", async () => {
  const { calls, call } = fixture({ moncashPayment: { reference: "2026112600000001", transaction_id: "12874820", cost: 3814, message: "successful", payer: "50937007294" } });
  const res = await call("/moncash/return?transactionId=12874820", { method: "GET", headers: {} });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Verificar pago/);
  assert.ok(calls.some((c) => c.path === "/Api/v1/RetrieveTransactionPayment" && c.body.transactionId === "12874820"));
  const record = calls.find((c) => c.path === "/rest/v1/rpc/record_invoice_payment");
  assert.equal(record.body.p_amount, "3814.00");
  assert.equal(record.body.p_event_id, "txn:12874820");
});

test("retorno MonCash sin pago confirmado no registra", async () => {
  const { calls, call } = fixture();
  const res = await call("/moncash/return?transactionId=999", { method: "GET", headers: {} });
  assert.match(await res.text(), /Verificar pago/);
  assert.ok(!calls.some((c) => c.path === "/rest/v1/rpc/record_invoice_payment"));
});

test("el límite del retorno público conserva la verificación autenticada", async () => {
  const { calls, call } = fixture({
    claim: (scope) => scope.p_transaction ? 17 : 0,
    payments: [pendingPayment],
  });
  const limited = await call("/moncash/return?transactionId=12874820", { method: "GET", headers: {} });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "17");
  assert.match(await limited.text(), /Verificar pago/);
  assert.ok(calls.every((c) => c.host === "fixture.invalid"));

  assert.equal((await call("/verify", { body: { payment_id: paymentId } })).status, 200);
  assert.ok(calls.some((c) => c.path.endsWith("/RetrieveOrderPayment")));
  const claims = calls.filter((c) => c.path.endsWith("/claim_billing_lookup"));
  assert.deepEqual(claims.map((c) => c.body), [
    { p_transaction: "12874820" },
    { p_account: "70c04811-2765-4446-b7ed-b067bc4a0235" },
  ]);
  assert.ok(claims.every((c) => c.headers.apikey === "sb_secret_fixture"));
});

test("retorno MonCash ya registrado muestra la misma página sin repetir la consulta", async () => {
  const known = fixture({ claim: () => -1 });
  const pending = fixture();
  const input = { method: "GET", headers: {} };
  const current = await known.call("/moncash/return?transactionId=12874820", input);
  const other = await pending.call("/moncash/return?transactionId=12874821", input);
  assert.equal(current.status, 200);
  assert.equal(other.status, current.status);
  assert.equal(await other.text(), await current.text());
  assert.ok(known.calls.every((c) => c.host === "fixture.invalid"));
});

test("retorno Stripe es informativo y no consulta al proveedor", async () => {
  const { calls, call } = fixture();
  const res = await call("/stripe/return?session_id=cs_test_1", { method: "GET", headers: {} });
  assert.match(await res.text(), /Verificar pago/);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(calls, []);
});

test("verificar consulta al proveedor con la orden del intento", async () => {
  const { calls, call } = fixture({
    payments: [pendingPayment],
    moncashPayment: { reference: "2026112600000001", transaction_id: "1", cost: "3814", message: "successful", payer: "509" },
  });
  const res = await call("/verify", { body: { payment_id: paymentId } });
  assert.equal(res.status, 200);
  assert.ok(calls.some((c) => c.path === "/Api/v1/RetrieveOrderPayment" && c.body.orderId === "2026112600000001"));
  assert.ok(calls.some((c) => c.path === "/rest/v1/rpc/record_invoice_payment"));
});

test("verificación y conciliación de checkout respetan el límite de la misma cuenta", async () => {
  const { calls, call } = fixture({
    starts: [{ status: 200, body: { state: "reconcile", payment_id: paymentId, provider: "moncash", order_id: startBody.order_id } }],
    payments: [pendingPayment],
    claim: () => 13,
  });
  for (const [route, body] of [
    ["/verify", { payment_id: paymentId }],
    ["/checkout", { invoice_id: invoiceId, provider: "moncash" }],
  ]) {
    const res = await call(route, { body });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "13");
  }
  assert.ok(calls.every((c) => c.host === "fixture.invalid"));
  assert.equal(calls.filter((c) => c.path.endsWith("/claim_billing_lookup")).length, 2);
});

test("verificar comprueba la visibilidad del pago y suspende la consulta si falla el control", async () => {
  const missing = fixture();
  assert.equal((await missing.call("/verify", { body: { payment_id: paymentId } })).status, 404);
  assert.ok(!missing.calls.some((c) => c.path.endsWith("/claim_billing_lookup")));

  const unavailable = fixture({ payments: [pendingPayment], claim: () => null });
  assert.equal((await unavailable.call("/verify", { body: { payment_id: paymentId } })).status, 503);
  assert.ok(unavailable.calls.every((c) => c.host === "fixture.invalid"));
});

test("firma Stripe acepta varias v1", async () => {
  const body = "{}";
  const t = Math.floor(Date.now() / 1000);
  const good = createHmac("sha256", whsec).update(`${t}.${body}`).digest("hex");
  assert.equal(await verifyStripeSignature(body, `t=${t},v1=${"0".repeat(64)},v1=${good}`, whsec), true);
  assert.equal(await verifyStripeSignature(body, `t=${t},v1=${good}`, "otro"), false);
});
