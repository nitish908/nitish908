import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Badge, Card, Empty, ErrorBox, PageHeader, Table, fmtNum, fmtTime } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";

export function SimResult({ s }: { s: any }) {
  const r = s.results;
  const pct = (a: number, t: number) => (t ? `${((a / t) * 100).toFixed(1)}%` : "—");
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-sm"><Badge tone={r.verdict}>{r.verdict}</Badge><span className="text-slate-400">engine {s.engine} {s.engine_version} · {fmtNum(s.total_events)} events · {r.distinct_behaviours_evaluated} distinct behaviours · {fmtTime(s.created_at)} by {s.created_by}</span></div>
      <div className="grid gap-3 md:grid-cols-4">
        {[["Would be allowed", s.allowed, "text-emerald-300"], ["Would be blocked", s.blocked, "text-red-300"], ["Legitimate behaviour at risk", r.legitimate_at_risk.length, r.legitimate_at_risk.length ? "text-red-300" : "text-emerald-300"], ["Deviations caught", r.deviations_caught.length, "text-accent-400"]].map(([l, v, c]) =>
          <div key={String(l)} className="rounded-lg border border-ink-700 p-3"><div className="text-xs text-slate-400">{l}</div><div className={`text-2xl font-semibold tabular-nums ${c}`}>{fmtNum(v as number)}</div></div>)}
      </div>
      <div className="grid gap-3 text-xs text-slate-300 md:grid-cols-2">
        <div className="rounded-lg border border-ink-700 p-3">Baseline window (historical normal): {fmtNum(r.baseline_window.events)} events, <b className="text-red-300">{fmtNum(r.baseline_window.blocked)}</b> blocked ({pct(r.baseline_window.blocked, r.baseline_window.events)})</div>
        <div className="rounded-lg border border-ink-700 p-3">After baseline (current behaviour): {fmtNum(r.after_baseline.events)} events, <b className="text-red-300">{fmtNum(r.after_baseline.blocked)}</b> blocked ({pct(r.after_baseline.blocked, r.after_baseline.events)})</div></div>
      {r.legitimate_at_risk.length > 0 && <Card title="Legitimate application functions that might break"><Table head={["Behaviour", "Type", "Seen in baseline", "Why"]}>{r.legitimate_at_risk.map((x: any, i: number) => <tr key={i}><td className="td font-mono text-xs break-all">{x.key}</td><td className="td">{x.kind.replace("_", " ")}</td><td className="td">{x.count_baseline_window}×</td><td className="td text-xs">{x.why}</td></tr>)}</Table></Card>}
      {r.dependencies_affected.length > 0 && <Card title="Dependencies that may be affected"><Table head={["Destination", "Service", "Baseline connections", "Impact"]}>{r.dependencies_affected.map((x: any, i: number) => <tr key={i}><td className="td font-mono text-xs">{x.destination}</td><td className="td">{x.service || "unknown"}</td><td className="td">{x.count}</td><td className="td text-xs">{x.impact}</td></tr>)}</Table></Card>}
      <Card title={`Blocked behaviour (${r.would_block.length})`}>{r.would_block.length ? <Table head={["Behaviour", "Type", "In baseline", "After baseline", "Matches deviation"]}>{r.would_block.slice(0, 40).map((x: any, i: number) => <tr key={i}><td className="td font-mono text-xs break-all">{x.key}</td><td className="td">{x.kind.replace("_", " ")}</td><td className="td">{x.count_baseline_window}</td><td className="td">{x.count_after_baseline}</td><td className="td">{x.matches_open_deviation ? <Badge tone="high">yes</Badge> : <span className="text-slate-500">no</span>}</td></tr>)}</Table> : <Empty>Nothing would be blocked.</Empty>}</Card>
      <Card title="Needs further testing">{r.needs_further_testing.length ? <ul className="list-disc space-y-1 pl-5 text-sm text-slate-300">{r.needs_further_testing.map((x: string, i: number) => <li key={i}>{x}</li>)}</ul> : <p className="text-sm text-slate-400">Nothing flagged.</p>}
        {r.notes.map((n: string, i: number) => <p key={i} className="mt-3 text-xs text-slate-500">{n}</p>)}</Card>
    </div>
  );
}

export default function Simulation() {
  const [sp, setSp] = useSearchParams();
  const pid = sp.get("policy") ?? "";
  const pols = useApi<any[]>("/policies");
  const hist = useApi<any[]>("/simulations");
  const act = useAction();
  const [sim, setSim] = useState<any>(null);
  const shown = sim ?? (pid ? hist.data?.find((s) => s.policy_id === pid) : null);
  return (
    <>
      <PageHeader title="Policy simulation" sub="Replay recorded events against a candidate policy with the OPA engine before anything is enforced. Simulation never touches a cluster." />
      <Card><div className="flex flex-wrap items-end gap-3"><label className="text-sm text-slate-300">Policy<select className="input mt-1 !w-[28rem] max-w-full" value={pid} onChange={(e) => { setSim(null); setSp(e.target.value ? { policy: e.target.value } : {}); }}><option value="">Select…</option>{pols.data?.filter((p) => !["superseded", "rejected"].includes(p.status)).map((p) => <option key={p.id} value={p.id}>{p.name} v{p.version} [{p.status}]</option>)}</select></label>
        {session.can("analyst") && <button className="btn btn-primary" disabled={!pid || act.busy} onClick={() => act.run(async () => { setSim(await api(`/policies/${pid}/simulate`, { method: "POST" })); hist.reload(); pols.reload(); })}>{act.busy ? "Simulating…" : "Run simulation"}</button>}</div><ErrorBox message={act.error} /></Card>
      <div className="mt-4">{shown ? <SimResult s={shown} /> : <Empty>Select a policy and run a simulation to see what would be allowed, blocked and at risk.</Empty>}</div>
    </>
  );
}
