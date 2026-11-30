import type { NextRequest } from "next/server";
import {
  authorizePanel, limitedBody, panelConfig, panelEvent, panelJson, privateHeaders, sameOrigin,
} from "@/lib/panel-server";

const tables = new Set([
  "admin_actions_view", "admin_areas_list", "api_projects_admin", "billing_plans", "billing_subscriptions_view",
  "campaign_requests_view", "contribution_flags", "developer_profiles", "invoice_payments_view", "invoices_view",
  "mission_budgets", "missions", "missions_admin", "org_establishments_view", "organization_documents_view",
  "organizations", "place_claims_view", "places", "places_admin", "platform_settings", "review_queue",
  "reward_events", "support_tickets", "withdrawals_admin",
]);
const procedures = new Set([
  "admin_adjust_reward", "admin_answer_ticket", "admin_create_invoice", "admin_dashboard", "admin_export_places",
  "admin_process_withdrawal", "admin_release_rewards", "admin_set_invoice_status", "admin_set_restriction",
  "admin_set_role", "admin_set_subscription", "admin_update_api_project", "admin_users", "check_duplicates",
  "review_campaign", "review_contribution", "review_establishment", "review_organization", "review_organization_document",
  "review_place_claim",
]);

function allowedPath(path: string[], method: string) {
  const [api, version, resource, name] = path;
  if (version !== "v1") return false;
  if (api === "rest") {
    if (resource === "rpc") return method === "POST" && path.length === 4 && procedures.has(name);
    if (path.length !== 3 || !tables.has(resource)) return false;
    if (method === "GET") return true;
    if (method === "POST") return resource === "missions" || resource === "platform_settings";
    return method === "PATCH" && (resource === "missions" || resource === "billing_plans");
  }
  return api === "storage" && path.slice(2, 5).join("/") === "object/sign/evidence" && method === "POST" &&
    path.length <= 8 && path.slice(5).every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== "..");
}

async function relay(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  if (!sameOrigin(request)) return panelJson({ message: "Origen no autorizado." }, 403);
  const { path } = await params;
  if (!allowedPath(path, request.method)) return panelJson({ message: "Operación no disponible." }, 404);
  try {
    const access = await authorizePanel(request);
    if (access.status === "anonymous") return panelJson({ message: "Sesión requerida." }, 401);
    if (access.status === "expired") {
      const response = panelJson({ message: "Sesión requerida." }, 401);
      response.headers.set("X-Panel-Session", "expired");
      return response;
    }
    if (access.status === "denied") {
      panelEvent("data_access_denied");
      return panelJson({ message: "Acceso denegado." }, 403);
    }

    const { origin, key } = panelConfig();
    const url = new URL(`/${path.map(encodeURIComponent).join("/")}`, origin);
    url.search = request.nextUrl.search;
    const headers = new Headers({ apikey: key, authorization: `Bearer ${access.token}` });
    for (const name of ["accept", "content-type", "prefer", "range", "range-unit"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const body = request.method === "GET" ? undefined : await limitedBody(request, 262_144);
    if (body === null) return panelJson({ message: "Solicitud inválida o demasiado grande." }, 400);
    const response = await fetch(url, {
      method: request.method, headers, body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      if (response.status >= 500) panelEvent("data_provider_failed");
      const error = await response.json().catch(() => null);
      const message = error?.code === "P0001" && typeof error.message === "string" && error.message.length <= 240
        ? error.message : "No se pudo completar la operación.";
      const code = error?.code === "23505" ? "23505" : undefined;
      return panelJson({ message, code }, response.status);
    }
    const resultHeaders = new Headers(privateHeaders);
    for (const name of ["content-type", "content-range"]) {
      const value = response.headers.get(name);
      if (value) resultHeaders.set(name, value);
    }
    return new Response(response.body, { headers: resultHeaders, status: response.status });
  } catch {
    panelEvent("data_provider_failed");
    return panelJson({ message: "Servicio temporalmente no disponible." }, 503);
  }
}

export const GET = relay;
export const POST = relay;
export const PATCH = relay;
