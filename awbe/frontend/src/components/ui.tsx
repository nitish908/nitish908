import { ReactNode, useState } from "react";

export const cx = (...c: (string | false | undefined | null)[]) => c.filter(Boolean).join(" ");
export const fmtTime = (s?: string | null) => (s ? new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
export const fmtNum = (n?: number | null) => (n ?? 0).toLocaleString();

const SEV: Record<string, string> = {
  critical: "bg-red-500/15 text-red-300 ring-red-500/40", high: "bg-orange-500/15 text-orange-300 ring-orange-500/40",
  medium: "bg-amber-400/15 text-amber-200 ring-amber-400/40", low: "bg-sky-400/15 text-sky-300 ring-sky-400/40",
};
const STATUS: Record<string, string> = {
  established: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40", learning: "bg-amber-400/15 text-amber-200 ring-amber-400/40",
  none: "bg-slate-500/15 text-slate-300 ring-slate-500/40", open: "bg-red-500/10 text-red-300 ring-red-500/30",
  explained: "bg-violet-500/15 text-violet-300 ring-violet-500/40", accepted: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40",
  dismissed: "bg-slate-500/15 text-slate-300 ring-slate-500/40", recommended: "bg-sky-400/15 text-sky-300 ring-sky-400/40",
  simulated: "bg-violet-500/15 text-violet-300 ring-violet-500/40", approved: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40",
  exported: "bg-teal-500/15 text-teal-300 ring-teal-500/40", rejected: "bg-red-500/15 text-red-300 ring-red-500/40",
  superseded: "bg-slate-500/15 text-slate-400 ring-slate-500/30", syntax_ok: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40",
  failed: "bg-red-500/15 text-red-300 ring-red-500/40", unvalidated: "bg-slate-500/15 text-slate-300 ring-slate-500/40",
  fact: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40", hypothesis: "bg-amber-400/15 text-amber-200 ring-amber-400/40",
  pending: "bg-sky-400/15 text-sky-300 ring-sky-400/40", acknowledged: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40",
  ready_for_review: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/40", would_break_legitimate_behaviour: "bg-red-500/15 text-red-300 ring-red-500/40",
};

export function Badge({ children, tone }: { children: ReactNode; tone?: string }) {
  const k = String(tone ?? children);
  return <span className={cx("inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset", SEV[k] ?? STATUS[k] ?? "bg-slate-500/15 text-slate-300 ring-slate-500/30")}>{String(children).replace(/_/g, " ")}</span>;
}

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("card", className)}>
      {(title || actions) && <header className="flex items-center justify-between gap-3 border-b border-ink-700 px-4 py-3"><h2 className="text-sm font-semibold text-slate-100">{title}</h2><div className="flex gap-2">{actions}</div></header>}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "bad" | "good" | "warn" }) {
  const c = tone === "bad" ? "text-red-300" : tone === "good" ? "text-emerald-300" : tone === "warn" ? "text-amber-200" : "text-slate-50";
  return (
    <div className="card p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-slate-400">{label}</div>
      <div className={cx("mt-2 text-3xl font-semibold tabular-nums", c)}>{value}</div>
      {sub && <div className="mt-1 text-xs text-slate-400">{sub}</div>}
    </div>
  );
}

export function PageHeader({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div><h1 className="text-xl font-semibold tracking-tight text-slate-50">{title}</h1>{sub && <p className="mt-1 max-w-3xl text-sm text-slate-400">{sub}</p>}</div>
      <div className="flex flex-wrap gap-2">{actions}</div>
    </div>
  );
}

export const Spinner = () => <div className="py-10 text-center text-sm text-slate-400" role="status">Loading…</div>;
export const ErrorBox = ({ message }: { message: string }) => message ? <div role="alert" className="mb-3 rounded-lg border border-red-800 bg-red-950/50 px-3 py-2 text-sm text-red-200">{message}</div> : null;
export const Empty = ({ children }: { children: ReactNode }) => <div className="rounded-lg border border-dashed border-ink-600 px-4 py-8 text-center text-sm text-slate-400">{children}</div>;

export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[600px] divide-y divide-ink-700">
        <thead><tr>{head.map((h) => <th key={h} className="th">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-ink-800">{children}</tbody>
      </table>
    </div>
  );
}

export function Code({ children, max = "max-h-96" }: { children: string; max?: string }) {
  return <pre className={cx("overflow-auto rounded-lg border border-ink-700 bg-ink-950 p-3 font-mono text-xs leading-relaxed text-slate-300", max)}><code>{children}</code></pre>;
}

export function Bars({ data, height = 120, color = "#2dd4bf" }: { data: { label: string; value: number }[]; height?: number; color?: string }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  return (
    <div>
      <div className="flex items-end gap-[2px]" style={{ height }} role="img" aria-label="bar chart">
        {data.map((d, i) => <div key={i} title={`${d.label}: ${d.value}`} className="flex-1 rounded-t-sm" style={{ height: `${Math.max(2, (d.value / max) * 100)}%`, background: color, opacity: d.value ? 0.9 : 0.25 }} />)}
      </div>
      {data.length > 0 && <div className="mt-1 flex justify-between text-[10px] text-slate-500"><span>{data[0].label}</span><span>{data[data.length - 1].label}</span></div>}
    </div>
  );
}

export function SeverityBar({ counts }: { counts: Record<string, number> }) {
  const order = ["critical", "high", "medium", "low"]; const colors: Record<string, string> = { critical: "#ef4444", high: "#f97316", medium: "#fbbf24", low: "#38bdf8" };
  const total = order.reduce((a, k) => a + (counts[k] ?? 0), 0);
  if (!total) return <p className="text-sm text-slate-400">No unresolved deviations.</p>;
  return (
    <div>
      <div className="flex h-3 overflow-hidden rounded-full bg-ink-700">{order.map((k) => counts[k] ? <div key={k} style={{ width: `${(counts[k] / total) * 100}%`, background: colors[k] }} title={`${k}: ${counts[k]}`} /> : null)}</div>
      <div className="mt-2 flex flex-wrap gap-3 text-xs text-slate-300">{order.map((k) => <span key={k} className="flex items-center gap-1"><i className="inline-block h-2 w-2 rounded-full" style={{ background: colors[k] }} />{k} {counts[k] ?? 0}</span>)}</div>
    </div>
  );
}

export interface Claim { text: string; status: "fact" | "hypothesis"; evidence: string[]; confidence: number | null; origin: string }
export function Claims({ claims }: { claims: Claim[] }) {
  const facts = claims.filter((c) => c.status === "fact"), hyps = claims.filter((c) => c.status === "hypothesis");
  const row = (c: Claim, i: number) => (
    <li key={i} className="flex gap-2 text-sm">
      <Badge tone={c.status}>{c.status === "fact" ? "fact" : "hypothesis"}</Badge>
      <div><span className="text-slate-200">{c.text}</span>
        <div className="mt-0.5 text-[11px] text-slate-500">source: {c.origin === "platform" ? "platform data" : c.origin === "model" ? "language model" : "rule"}{c.confidence != null && ` · confidence ${(c.confidence * 100).toFixed(0)}%`}{c.evidence.length > 0 && ` · evidence: ${c.evidence.slice(0, 3).join(", ")}${c.evidence.length > 3 ? "…" : ""}`}</div>
      </div>
    </li>
  );
  return (
    <div className="space-y-3">
      {facts.length > 0 && <div><h4 className="mb-1 text-xs font-semibold uppercase text-emerald-300">Verified from platform data</h4><ul className="space-y-2">{facts.map(row)}</ul></div>}
      {hyps.length > 0 && <div><h4 className="mb-1 text-xs font-semibold uppercase text-amber-200">Hypotheses — not verified</h4><ul className="space-y-2">{hyps.map(row)}</ul></div>}
    </div>
  );
}

export function Tabs({ tabs, active, onChange }: { tabs: string[]; active: string; onChange: (t: string) => void }) {
  return <div role="tablist" className="mb-4 flex flex-wrap gap-1 border-b border-ink-700">{tabs.map((t) => (
    <button key={t} role="tab" aria-selected={active === t} onClick={() => onChange(t)} className={cx("-mb-px border-b-2 px-3 py-2 text-sm", active === t ? "border-accent-500 text-accent-400" : "border-transparent text-slate-400 hover:text-slate-200")}>{t}</button>))}</div>;
}

export function Collapsible({ title, children, open = false }: { title: ReactNode; children: ReactNode; open?: boolean }) {
  const [o, setO] = useState(open);
  return <div className="rounded-lg border border-ink-700"><button className="flex w-full items-center justify-between px-3 py-2 text-left text-sm" onClick={() => setO(!o)} aria-expanded={o}>{title}<span className="text-slate-500">{o ? "−" : "+"}</span></button>{o && <div className="border-t border-ink-700 p-3">{children}</div>}</div>;
}
