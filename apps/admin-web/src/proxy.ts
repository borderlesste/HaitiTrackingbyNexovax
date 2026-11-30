import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { authorizePanel, panelEvent, panelOrigin, privateHeaders } from "@/lib/panel-server";

const staffPages = new Set(["aportes", "auditoria", "campanas", "colaboradores", "desarrolladores", "empresas", "fraude", "mapa", "misiones", "presupuestos", "soporte"]);
const adminPages = new Set(["configuracion", "exportar", "facturacion", "recompensas", "retiros"]);

export async function proxy(request: NextRequest) {
  const origin = panelOrigin(request);
  if (origin?.protocol === "https:" && request.nextUrl.protocol !== "https:") {
    origin.pathname = request.nextUrl.pathname;
    origin.search = request.nextUrl.search;
    return NextResponse.redirect(origin, { status: 308, headers: privateHeaders });
  }

  const page = request.nextUrl.pathname.split("/")[1];
  if (staffPages.has(page) || adminPages.has(page)) {
    try {
      const access = await authorizePanel(request, adminPages.has(page));
      if (access.status !== "allowed") return NextResponse.redirect(new URL("/", request.url), { headers: privateHeaders });
    } catch {
      panelEvent("page_authorization_unavailable");
      return new NextResponse("Acceso temporalmente no disponible.", { status: 503, headers: privateHeaders });
    }
  }

  const nonce = randomBytes(16).toString("base64");
  const development = process.env.NODE_ENV === "development";
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseOrigin = supabaseUrl ? ` ${new URL(supabaseUrl).origin}` : "";
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: https://tile.openstreetmap.org${supabaseOrigin}`,
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(development ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
