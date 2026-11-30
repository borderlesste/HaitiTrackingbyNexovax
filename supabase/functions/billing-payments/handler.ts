// Función Edge billing-payments: cobro en línea de facturas de planes.
//
//   POST /checkout         {invoice_id, provider}  (sesión del cliente) → {payment_id, url, amount, currency}
//   POST /verify           {payment_id}            (sesión del cliente) → {status}
//   POST /stripe/webhook   evento firmado de Stripe
//   GET  /stripe/return    página de regreso de Stripe Checkout
//   GET  /moncash/return   URL de retorno configurada en el portal MonCash Business (?transactionId=…)
//
// El importe y la moneda los fija la base de datos (begin_invoice_checkout). Una factura solo se marca
// pagada con la confirmación del proveedor consultada servidor a servidor o con un webhook firmado,
// y record_invoice_payment compara el monto exacto y es idempotente.
import type { MoncashProvider } from "./providers/moncash.ts";
import { sessionConfirmation, type StripeProvider, type StripeSession, verifyStripeSignature } from "./providers/stripe.ts";
import type { Confirmation, Currency, Fetch, PaymentProvider, ProviderId } from "./providers/types.ts";

export type BillingConfig = {
  url: string;
  publicKey: string;
  serviceKey: string;
  functionUrl: string;
  moncash?: MoncashProvider;
  stripe?: StripeProvider;
  stripeWebhookSecret?: string;
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const checkoutMessages = new Set([
  "Este método de pago no está disponible", "Factura no encontrada", "Esta factura ya no está pendiente",
  "Esta factura no requiere pago", "Demasiados intentos. Espera unos minutos.", "Tasa de cambio no configurada",
]);
type CheckoutAttempt = {
  state: "create" | "reuse";
  payment_id: string;
  order_id: string;
  amount: string;
  currency: Currency;
  invoice_number: string;
  description: string;
  checkout_url: string | null;
} | { state: "active" } | {
  state: "reconcile";
  payment_id: string;
  provider: ProviderId;
  order_id: string;
  provider_ref: string | null;
};

function json(status: number, value: Record<string, unknown>) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

function page(status: number, text: string) {
  return new Response(text + "\n", { status, headers: {
    "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  } });
}

function throttled(seconds: number) {
  const response = json(429, { error: "too_many_requests", message: "Espera unos segundos antes de volver a verificar el pago." });
  response.headers.set("retry-after", String(seconds));
  return response;
}

async function readBody(request: Request, limit: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let length = 0;
  let body = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Error("too_large");
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const value = JSON.parse(await readBody(request, 2048) || "{}");
  return value && typeof value === "object" ? value : {};
}

export function createBillingHandler(config: BillingConfig, supabaseFetch: Fetch = fetch) {
  const base = config.url.replace(/\/$/, "");
  const providers: Partial<Record<ProviderId, PaymentProvider>> = { moncash: config.moncash, stripe: config.stripe };

  const supabase = (path: string, init: RequestInit) =>
    supabaseFetch(base + path, { ...init, redirect: "error", signal: AbortSignal.timeout(8000) });
  const serviceHeaders = {
    apikey: config.serviceKey,
    ...(config.serviceKey.startsWith("sb_secret_") ? {} : { authorization: "Bearer " + config.serviceKey }),
    "content-type": "application/json",
  };
  const userHeaders = (authorization: string) => ({ apikey: config.publicKey, authorization, "content-type": "application/json" });

  async function serviceRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const res = await supabase("/rest/v1/rpc/" + name, { method: "POST", headers: serviceHeaders, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(`rpc ${name} ${res.status}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async function sessionUser(request: Request) {
    const authorization = request.headers.get("authorization");
    if (!authorization?.match(/^Bearer [\w.-]+$/i)) return null;
    const res = await supabase("/auth/v1/user", { headers: userHeaders(authorization) });
    if (!res.ok) return null;
    const user = await res.json() as { id?: string; is_anonymous?: boolean };
    return user.id && uuid.test(user.id) && !user.is_anonymous ? { authorization, userId: user.id } : null;
  }

  async function claimLookup(subject: { p_transaction: string } | { p_account: string }) {
    const retry = await serviceRpc<number>("claim_billing_lookup", subject);
    if (!Number.isInteger(retry) || retry < -1 || retry > 60) throw new Error("Invalid lookup budget");
    return retry;
  }

  /** Aplica una confirmación del proveedor. Devuelve el resultado de record_invoice_payment. */
  async function apply(provider: ProviderId, c: Confirmation, eventId: string | null, payload: Record<string, unknown>) {
    if (c.status === "paid") {
      return await serviceRpc<string>("record_invoice_payment", {
        p_provider: provider, p_order_id: c.orderId, p_provider_ref: c.providerRef, p_amount: c.amount,
        p_currency: c.currency, p_payer: c.payer, p_event_id: eventId, p_payload: payload,
      });
    }
    if (c.status === "failed" || c.status === "expired") {
      await serviceRpc("confirm_invoice_checkout_closed", {
        p_provider: provider, p_order_id: c.orderId, p_status: c.status === "failed" ? "FAILED" : "EXPIRED",
      });
    }
    return c.status;
  }

  async function checkout(request: Request) {
    const session = await sessionUser(request);
    if (!session) return json(401, { error: "session_required" });
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return json(400, { error: "invalid_input" });
    }
    if (typeof body.invoice_id !== "string" || !uuid.test(body.invoice_id)) return json(400, { error: "invalid_input" });
    const providerId = body.provider;
    const provider = providerId === "moncash" || providerId === "stripe" ? providers[providerId] : undefined;
    if (!provider) return json(400, { error: "provider_unavailable", message: "Este método de pago no está disponible." });

    const start = () => supabase("/rest/v1/rpc/begin_invoice_checkout", {
      method: "POST",
      headers: userHeaders(session.authorization),
      body: JSON.stringify({ p_invoice: body.invoice_id, p_provider: providerId }),
    });
    let started = await start();
    let p = started.ok ? await started.json() as CheckoutAttempt : null;
    const active = () => json(409, {
      error: "checkout_active", message: "Hay un pago en curso. Usa el enlace anterior o vuelve a intentar cuando venza.",
    });
    if (p?.state === "reconcile") {
      const previous = providers[p.provider];
      if (!previous) return active();
      const retry = await claimLookup({ p_account: session.userId });
      if (retry > 0) return throttled(retry);
      const confirmation = await previous.lookup({ orderId: p.order_id, providerRef: p.provider_ref });
      if (confirmation?.status === "paid") {
        await apply(p.provider, confirmation, null, { source: "checkout" });
        return json(409, { error: "checkout_reconciled", message: "Se recibió un pago para la factura. Actualiza su estado antes de reintentar." });
      }
      if (confirmation?.status !== "expired" && !(p.provider === "moncash" && confirmation === null)) return active();
      await serviceRpc("retire_invoice_checkout", { p_payment: p.payment_id });
      started = await start();
      p = started.ok ? await started.json() as CheckoutAttempt : null;
    }
    if (!started.ok) {
      const err = await started.json().catch(() => ({})) as { message?: string };
      const message = started.status < 500 && typeof err.message === "string" && checkoutMessages.has(err.message)
        ? err.message : "No se pudo iniciar el pago.";
      const status = started.status >= 500 ? 503 : message === "Demasiados intentos. Espera unos minutos." ? 429 : 400;
      return json(status, { error: "cannot_start", message });
    }
    if (!p || p.state === "active" || p.state === "reconcile") return active();
    if (p.state === "reuse" && p.checkout_url) {
      return json(200, { payment_id: p.payment_id, url: p.checkout_url, amount: p.amount, currency: p.currency });
    }
    if (p.state !== "create") return active();

    let url: string;
    try {
      const co = await provider.createCheckout({
        paymentId: p.payment_id, orderId: p.order_id, amount: p.amount, currency: p.currency,
        invoiceNumber: p.invoice_number, description: p.description, functionUrl: config.functionUrl,
      });
      url = co.url;
      await serviceRpc("store_invoice_checkout", {
        p_payment: p.payment_id, p_provider_ref: co.providerRef, p_url: co.url, p_expires_at: co.expiresAt,
      });
    } catch {
      await serviceRpc("retire_invoice_checkout", { p_payment: p.payment_id }).catch(() => {});
      return json(502, { error: "provider_error", message: "El procesador de pagos no respondió. Inténtalo de nuevo." });
    }
    return json(200, { payment_id: p.payment_id, url, amount: p.amount, currency: p.currency });
  }

  async function verify(request: Request) {
    const session = await sessionUser(request);
    if (!session) return json(401, { error: "session_required" });
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch {
      return json(400, { error: "invalid_input" });
    }
    if (typeof body.payment_id !== "string" || !uuid.test(body.payment_id)) return json(400, { error: "invalid_input" });
    // La lectura con la sesión del cliente respeta RLS: solo ve sus propios intentos.
    const read = () => supabase(`/rest/v1/invoice_payments?id=eq.${body.payment_id}&select=id,provider,order_id,provider_ref,status`, { headers: userHeaders(session.authorization) })
      .then((r) => r.ok ? r.json() as Promise<{ provider: ProviderId; order_id: string; provider_ref: string | null; status: string }[]> : []);
    const [pay] = await read();
    if (!pay) return json(404, { error: "not_found" });
    const provider = providers[pay.provider];
    if (provider && (pay.status === "CREATED" || pay.status === "EXPIRED")) {
      const retry = await claimLookup({ p_account: session.userId });
      if (retry > 0) return throttled(retry);
      const c = await provider.lookup({ orderId: pay.order_id, providerRef: pay.provider_ref });
      if (c) await apply(pay.provider, c, null, { source: "verify" });
    }
    const [after] = await read();
    return json(200, { status: after?.status ?? pay.status });
  }

  async function stripeWebhook(request: Request) {
    if (!config.stripe || !config.stripeWebhookSecret) return json(404, { error: "not_configured" });
    let body: string;
    try {
      body = await readBody(request, 256 * 1024);
    } catch {
      return json(413, { error: "too_large" });
    }
    if (!await verifyStripeSignature(body, request.headers.get("stripe-signature"), config.stripeWebhookSecret)) {
      return json(400, { error: "bad_signature" });
    }
    const event = JSON.parse(body) as { id: string; type: string; data?: { object?: StripeSession } };
    const session = event.data?.object;
    const relevant = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"];
    if (!session || !relevant.includes(event.type)) return json(200, { received: true });
    const c = sessionConfirmation(session, null);
    if (!c) return json(200, { received: true, ignored: true });
    if (event.type === "checkout.session.async_payment_failed") c.status = "failed";
    const result = await apply("stripe", c, event.id, { type: event.type, session: session.id, amount_total: session.amount_total, currency: session.currency });
    return json(200, { received: true, result });
  }

  function stripeReturn(url: URL) {
    if (url.searchParams.has("cancelled")) return page(200, "Pago cancelado. Puedes volver a la aplicación Haiti Tracking.");
    return page(200, "Vuelve a la aplicación Haiti Tracking y pulsa «Verificar pago» para consultar el estado.");
  }

  async function moncashReturn(request: Request, url: URL) {
    if (!config.moncash) return json(404, { error: "not_configured" });
    let transactionId = url.searchParams.get("transactionId") ?? url.searchParams.get("transaction_id");
    if (!transactionId && request.method === "POST") {
      const raw = await readBody(request, 4096).catch(() => "");
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        transactionId = String(obj.transactionId ?? obj.transaction_id ?? "");
      } catch {
        transactionId = new URLSearchParams(raw).get("transactionId");
      }
    }
    if (!transactionId || !/^[0-9A-Za-z-]{1,40}$/.test(transactionId)) return page(400, "Falta la referencia de MonCash.");
    const retry = await claimLookup({ p_transaction: transactionId });
    const response = page(retry > 0 ? 429 : 200, "Vuelve a la aplicación Haiti Tracking y pulsa «Verificar pago» para consultar el estado.");
    if (retry > 0) response.headers.set("retry-after", String(retry));
    if (retry === 0) {
      // El aviso no está firmado: solo sirve para saber qué consultar.
      const c = await config.moncash.lookupTransaction(transactionId);
      if (c) await apply("moncash", c, "txn:" + transactionId, { source: "return", transaction_id: transactionId });
    }
    return response;
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^.*?\/billing-payments/, "").replace(/\/$/, "");
    try {
      if (request.method === "POST" && route === "/checkout") return await checkout(request);
      if (request.method === "POST" && route === "/verify") return await verify(request);
      if (request.method === "POST" && route === "/stripe/webhook") return await stripeWebhook(request);
      if (request.method === "GET" && route === "/stripe/return") return stripeReturn(url);
      if ((request.method === "GET" || request.method === "POST") && route === "/moncash/return") return await moncashReturn(request, url);
      return json(404, { error: "not_found" });
    } catch {
      // 5xx: Stripe reintenta el webhook; la app puede volver a verificar.
      return json(503, { error: "unavailable" });
    }
  };
}
