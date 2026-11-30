"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Banknote,
  BarChart3,
  ClipboardCheck,
  Code2,
  Download,
  FileClock,
  Headphones,
  LayoutDashboard,
  LogOut,
  Map as MapIcon,
  Megaphone,
  PiggyBank,
  Receipt,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Store,
  Target,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { clearLegacyPanelSession, panelAction, type PanelSession, type Role } from "@/lib/supabase";

const PanelContext = createContext<{ roles: Role[]; userId?: string }>({ roles: [] });
export const useRoles = () => useContext(PanelContext).roles;
export const usePanelUserId = () => useContext(PanelContext).userId;

export default function AuthGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<PanelSession | { status: "logout_failed" } | null>(null);
  const logout = useRef({ pauseRefresh: false });

  useEffect(() => {
    clearLegacyPanelSession();
    let active = true;
    async function refresh() {
      const currentLogout = logout.current;
      if (currentLogout.pauseRefresh) return;
      const result = await panelAction("read");
      if (active && currentLogout === logout.current) {
        setSession((previous) => result.status === "error" && previous ? previous : result);
      }
    }
    void refresh();
    const interval = window.setInterval(refresh, 60_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  async function signOut() {
    logout.current = { pauseRefresh: true };
    setSession(null);
    const result = await panelAction("logout");
    setSession(result.status === "signed_out" || result.status === "logout_unconfirmed" ? result : { status: "logout_failed" });
  }

  if (!session) return <div className="center muted">Cargando…</div>;
  if (session.status === "signed_out" || session.status === "logout_unconfirmed") {
    return <Login logoutUnconfirmed={session.status === "logout_unconfirmed"} onResult={(result) => {
      logout.current = { pauseRefresh: false };
      setSession(result);
    }} />;
  }
  if (session.status === "verify") return <MfaVerify onResult={setSession} signOut={signOut} />;
  if (session.status === "enroll") return <MfaEnroll onResult={setSession} signOut={signOut} />;
  if (session.status !== "allowed") {
    return (
      <div className="center login-bg">
        <div className="card narrow">
          <h2>Sin acceso</h2>
          <p role={session.status === "logout_failed" ? "alert" : undefined}>{session.status === "logout_failed"
            ? "No pudimos confirmar el cierre de sesión. Inténtalo de nuevo."
            : session.status === "error"
            ? "No pudimos comprobar tus permisos. Recarga la página o inicia sesión de nuevo."
            : "La cuenta no tiene rol de administrador ni de moderador."}</p>
          <button className="btn" onClick={signOut}>
            Cerrar sesión
          </button>
        </div>
      </div>
    );
  }
  return (
    <PanelContext.Provider value={session}>
      <Shell email={session.email ?? ""} roles={session.roles} signOut={signOut}>
        {children}
      </Shell>
    </PanelContext.Provider>
  );
}

type NavItem = { href: string; label: string; icon: LucideIcon; adminOnly?: boolean };
const NAV: { title: string; items: NavItem[] }[] = [
  {
    title: "Operación",
    items: [
      { href: "/", label: "Dashboard", icon: LayoutDashboard },
      { href: "/aportes", label: "Revisar aportes", icon: ClipboardCheck },
      { href: "/fraude", label: "Duplicados y fraude", icon: ShieldAlert },
      { href: "/mapa", label: "Mapa operativo", icon: MapIcon },
      { href: "/misiones", label: "Misiones", icon: Target },
      { href: "/exportar", label: "Exportar datos", icon: Download, adminOnly: true },
    ],
  },
  {
    title: "Usuarios",
    items: [
      { href: "/colaboradores", label: "Colaboradores", icon: Users },
      { href: "/empresas", label: "Empresas", icon: Store },
      { href: "/campanas", label: "Solicitudes de misión", icon: Megaphone },
      { href: "/desarrolladores", label: "Desarrolladores", icon: Code2 },
      { href: "/soporte", label: "Soporte", icon: Headphones },
    ],
  },
  {
    title: "Finanzas",
    items: [
      { href: "/recompensas", label: "Tarifas y recompensas", icon: Wallet, adminOnly: true },
      { href: "/presupuestos", label: "Presupuestos", icon: PiggyBank },
      { href: "/retiros", label: "Retiros MonCash", icon: Banknote, adminOnly: true },
      { href: "/facturacion", label: "Facturación", icon: Receipt, adminOnly: true },
    ],
  },
  {
    title: "Sistema",
    items: [
      { href: "/configuracion", label: "Configuración", icon: Settings, adminOnly: true },
      { href: "/auditoria", label: "Auditoría", icon: FileClock },
    ],
  },
];

function Shell({ children, email, roles, signOut }: { children: ReactNode; email: string; roles: Role[]; signOut: () => void }) {
  const path = usePathname();
  const isAdmin = roles.includes("admin");
  const routeRequiresAdmin = NAV.some(({ items }) => items.some((item) => item.adminOnly && item.href === path));
  const [open, setOpen] = useState(false);
  return (
    <div className="shell">
      <aside className={`sidebar ${open ? "open" : ""}`}>
        <div className="brand">
          <span className="pin">●</span> HAITI TRACKING
          <div className="muted small">by Nexovax · Admin</div>
        </div>
        <nav onClick={() => setOpen(false)}>
          {NAV.map((g) => {
            const items = g.items.filter((i) => isAdmin || !i.adminOnly);
            if (items.length === 0) return null;
            return (
              <div key={g.title} className="navgroup">
                <div className="navtitle">{g.title}</div>
                {items.map((n) => {
                  const Icon = n.icon;
                  const active = n.href === "/" ? path === "/" : path.startsWith(n.href);
                  return (
                    <Link key={n.href} href={n.href} className={active ? "active" : ""}>
                      <Icon size={16} /> {n.label}
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className="sidefoot">
          <div className="small">{email}</div>
          <div className="small muted">
            <ShieldCheck size={12} /> {roles.join(", ")}
          </div>
          <button className="btn ghost small" onClick={signOut}>
            <LogOut size={14} /> Salir
          </button>
        </div>
      </aside>
      <div className="main">
        <header className="mobilebar">
          <button className="btn small" onClick={() => setOpen((v) => !v)}>
            <BarChart3 size={14} /> Menú
          </button>
          <b>HAITI TRACKING · Admin</b>
        </header>
        <main className="content">
          {routeRequiresAdmin && !isAdmin ? <p>Esta sección requiere el rol de administrador.</p> : children}
        </main>
      </div>
    </div>
  );
}

type AuthProps = { onResult: (session: PanelSession) => void; signOut: () => void };

function Login({ onResult, logoutUnconfirmed }: Pick<AuthProps, "onResult"> & { logoutUnconfirmed: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await panelAction("login", { email, password });
    setBusy(false);
    if (result.status === "error" || result.status === "denied") {
      setError("No se pudo iniciar sesión. Verifica tus credenciales o inténtalo más tarde.");
    } else onResult(result);
  }

  return (
    <div className="center login-bg">
      <form className="card narrow" onSubmit={submit}>
        <h1 className="brand-lg">
          <span className="pin">●</span> HAITI TRACKING
        </h1>
        <p className="muted">Panel administrativo privado. Acceso con contraseña y verificación en dos pasos.</p>
        {logoutUnconfirmed && <p className="error" role="alert">Se cerró el acceso en este navegador. No pudimos confirmar la revocación en Supabase.</p>}
        <label>
          Correo
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" />
        </label>
        <label>
          Contraseña
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn primary" disabled={busy}>
          {busy ? "Entrando…" : "Entrar"}
        </button>
      </form>
    </div>
  );
}

function MfaVerify({ onResult, signOut }: AuthProps) {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = await panelAction("verify", { code: code.trim() });
    setBusy(false);
    if (result.status === "error") setError("No se pudo verificar el código. Inténtalo de nuevo.");
    else onResult(result);
  }

  return (
    <div className="center login-bg">
      <form className="card narrow" onSubmit={submit}>
        <h2>
          <ShieldCheck size={20} /> Verificación en dos pasos
        </h2>
        <p className="muted">Escribe el código de 6 dígitos de tu app autenticadora (Google Authenticator, Authy, 1Password…).</p>
        <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} autoFocus required className="code" />
        {error && <p className="error">{error}</p>}
        <button className="btn primary" disabled={busy}>{busy ? "Verificando…" : "Verificar"}</button>
        <button type="button" className="btn" onClick={signOut}>Cancelar</button>
      </form>
    </div>
  );
}

function MfaEnroll({ onResult, signOut }: AuthProps) {
  const [factor, setFactor] = useState<PanelSession["factor"]>();
  const enrollment = useRef<Promise<PanelSession> | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    enrollment.current ??= panelAction("enroll");
    void enrollment.current.then((result) => {
      if (!active) return;
      if (result.factor) setFactor(result.factor);
      else setError("No se pudo configurar el autenticador. Contacta con el equipo de administración.");
    });
    return () => { active = false; };
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!factor) return;
    setBusy(true);
    setError(null);
    const result = await panelAction("verify", { factorId: factor.id, code: code.trim() });
    setBusy(false);
    if (result.status === "error") setError("No se pudo verificar el código. Comprueba la hora del teléfono e inténtalo de nuevo.");
    else onResult(result);
  }

  return (
    <div className="center login-bg">
      <form className="card narrow" onSubmit={submit}>
        <h2>
          <ShieldCheck size={20} /> Activa la verificación en dos pasos
        </h2>
        <p className="muted small">
          El panel maneja pagos y datos personales. Escanea el código QR con una app autenticadora y escribe el código de 6 dígitos.
        </p>
        {factor ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={factor.qr} alt="Código QR del autenticador" className="qr" />
            <p className="small muted">
              ¿No puedes escanear? Clave: <span className="mono">{factor.secret}</span>
            </p>
            <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required className="code" />
            <button className="btn primary" disabled={busy}>{busy ? "Verificando…" : "Activar y entrar"}</button>
          </>
        ) : (
          !error && <p className="muted">Preparando…</p>
        )}
        {error && <p className="error">{error}</p>}
        <button type="button" className="btn" onClick={signOut}>Cancelar</button>
      </form>
    </div>
  );
}
