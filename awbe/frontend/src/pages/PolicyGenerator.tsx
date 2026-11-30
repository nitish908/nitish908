import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Card, Code, Collapsible, Empty, ErrorBox, PageHeader } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";

export function PolicyCard({ p, full }: { p: any; full?: any }) {
  const d = full ?? p;
  return (
    <Card title={<span className="flex flex-wrap items-center gap-2">{p.name}<Badge tone="recommended">v{p.version}</Badge></span>} actions={<><Badge>{p.status}</Badge><Badge tone={p.validation_status}>{p.validation_status}</Badge></>}>
      <div className="grid gap-3 text-sm md:grid-cols-2">
        <p><span className="text-slate-400">Description. </span>{p.description}</p><p><span className="text-slate-400">Security objective. </span>{p.objective}</p>
        <p><span className="text-slate-400">Risk reduced. </span>{p.risk_reduced}</p><p><span className="text-slate-400">Potential application impact. </span>{p.impact}</p>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-400">
        <span>Confidence <b className="text-slate-100">{(p.confidence * 100).toFixed(0)}%</b></span>
        {Object.entries(p.confidence_factors).map(([k, v]) => <span key={k} className="rounded bg-ink-700 px-1.5 py-0.5">{k.replace("_", " ")} {String(v)}</span>)}
        <span>mode <b className="text-slate-100">{p.mode}</b></span>{p.weakens && <Badge tone="critical">widens allowlist</Badge>}
      </div>
      {p.validation_detail && <p className="mt-2 text-xs text-slate-500">Validation: {p.validation_detail}</p>}
      {d.content && <div className="mt-3 space-y-2"><Collapsible title="Policy content"><Code>{d.content}</Code></Collapsible>
        <Collapsible title={`Supporting evidence (${d.evidence?.items?.length ?? 0} items, baseline v${d.evidence?.baseline_version})`}>
          <ul className="space-y-1 text-xs">{d.evidence?.items?.map((e: any, i: number) => <li key={i}><Badge tone="none">{e.type}</Badge> <code>{e.key}</code> ×{e.count} · events {e.event_ids.join(", ")}</li>)}</ul>
          {Object.values(d.evidence?.excluded_rare ?? {}).flat().length > 0 && <p className="mt-2 text-xs text-amber-200">Excluded as rare (seen fewer than the minimum count): {Object.values(d.evidence.excluded_rare).flat().map((x: any) => x.key).join(", ")}</p>}</Collapsible>
        {d.diff_from_previous?.added && <Collapsible title="Changes from previous version" open={p.weakens}><Code>{[...d.diff_from_previous.weakening.map((x: string) => `WEAKENS  ${x}`), ...d.diff_from_previous.added.map((x: string) => `+ ${x}`), ...d.diff_from_previous.removed.map((x: string) => `- ${x}`)].join("\n")}</Code></Collapsible>}</div>}
    </Card>
  );
}

export default function PolicyGenerator() {
  const [sp] = useSearchParams();
  const [wid, setWid] = useState(sp.get("workload") ?? "");
  const wls = useApi<any[]>("/workloads");
  const act = useAction();
  const [out, setOut] = useState<any>(null);
  const [full, setFull] = useState<Record<string, any>>({});
  const gen = () => act.run(async () => {
    const r = await api(`/workloads/${wid}/policies/generate`, { method: "POST" }); setOut(r);
    const details: Record<string, any> = {}; for (const p of r.created) details[p.id] = await api(`/policies/${p.id}`); setFull(details);
  });
  return (
    <>
      <PageHeader title="Policy generator" sub="Least-privilege policies derived deterministically from the approved baseline. Policy text is never written by a language model, and every policy starts in recommendation/audit mode." />
      <Card><div className="flex flex-wrap items-end gap-3"><label className="text-sm text-slate-300">Workload<select className="input mt-1 !w-72" value={wid} onChange={(e) => setWid(e.target.value)}><option value="">Select…</option>{wls.data?.map((w) => <option key={w.id} value={w.id} disabled={w.baseline_status !== "established"}>{w.name} {w.baseline_status !== "established" ? `(${w.baseline_status})` : ""}</option>)}</select></label>
        {session.can("analyst") ? <button className="btn btn-primary" disabled={!wid || act.busy} onClick={gen}>{act.busy ? "Generating…" : "Generate policies"}</button> : <span className="text-sm text-slate-400">Requires analyst role.</span>}</div><ErrorBox message={act.error} /></Card>
      {out && <div className="mt-4 space-y-4">{out.created.length === 0 ? <Empty>Nothing changed since the last generation: {out.unchanged} policies are already up to date.</Empty> :
        <><p className="text-sm text-slate-300">{out.created.length} recommendation(s) created. Next: <Link className="text-accent-400" to="/simulation">simulate</Link> each, then request approval in <Link className="text-accent-400" to="/policies">Policy management</Link>.</p>
          {out.created.map((p: any) => <div key={p.id}><PolicyCard p={p} full={full[p.id]} /><Link className="btn mt-2" to={`/simulation?policy=${p.id}`}>Simulate this policy</Link></div>)}</>}</div>}
    </>
  );
}
