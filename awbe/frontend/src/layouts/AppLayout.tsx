import { useState } from "react";
import { NavLink, Navigate, Outlet, useNavigate } from "react-router-dom";
import { cx } from "../components/ui";
import { session } from "../services/api";

const NAV = [
  ["/", "Overview"], ["/workloads", "Workload inventory"], ["/behaviour", "Behaviour analysis"], ["/recommendations", "AI recommendations"],
  ["/generator", "Policy generator"], ["/simulation", "Policy simulation"], ["/policies", "Policy management"], ["/assistant", "AI security assistant"],
  ["/audit", "Audit history"], ["/config", "Platform configuration"],
] as const;

export default function AppLayout() {
  const s = session.get();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  if (!s) return <Navigate to="/login" replace />;
  return (
    <div className="min-h-screen lg:flex">
      <aside className={cx("fixed inset-y-0 left-0 z-30 w-64 transform border-r border-ink-700 bg-ink-900 transition lg:static lg:translate-x-0", open ? "translate-x-0" : "-translate-x-full")}>
        <div className="flex h-16 items-center gap-2 border-b border-ink-700 px-5">
          <div className="grid h-8 w-8 place-items-center rounded-lg bg-accent-600 text-sm font-bold text-ink-950">AW</div>
          <div className="leading-tight"><div className="text-sm font-semibold text-slate-50">Workload Behaviour</div><div className="text-[11px] text-slate-400">Engineer</div></div>
        </div>
        <nav aria-label="Primary" className="space-y-1 p-3">
          {NAV.map(([to, label]) => (
            <NavLink key={to} to={to} end={to === "/"} onClick={() => setOpen(false)}
              className={({ isActive }) => cx("block rounded-lg px-3 py-2 text-sm", isActive ? "bg-ink-700 text-accent-400" : "text-slate-300 hover:bg-ink-800")}>{label}</NavLink>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between border-b border-ink-700 bg-ink-950/90 px-4 backdrop-blur lg:px-8">
          <button className="btn lg:hidden" onClick={() => setOpen(!open)} aria-label="Toggle navigation">Menu</button>
          <div className="hidden text-xs text-slate-400 lg:block">Tenant <span className="font-mono text-slate-300">{s.tenant}</span></div>
          <div className="flex items-center gap-3 text-sm">
            <span className="text-slate-300">{s.email}</span><span className="rounded bg-ink-700 px-2 py-0.5 text-xs uppercase text-accent-400">{s.role}</span>
            <button className="btn" onClick={() => { session.set(null); nav("/login"); }}>Sign out</button>
          </div>
        </header>
        <main className="mx-auto w-full max-w-[1400px] flex-1 p-4 lg:p-8"><Outlet /></main>
      </div>
    </div>
  );
}
