import { Fragment, useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Card, Claims, Empty, ErrorBox, PageHeader, Spinner, Table, fmtTime } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";

export default function Behaviour() {
  const [f, setF] = useState({ status: "unresolved", severity: "", kind: "" });
  const { data, error, loading, reload } = useApi<any[]>("/deviations", { status: f.status || undefined, severity: f.severity || undefined, kind: f.kind || undefined });
  const [open, setOpen] = useState<string>("");
  const sel = (k: keyof typeof f, opts: string[], label: string) => <select className="input !w-40" aria-label={label} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })}><option value="">{label}: all</option>{opts.map((o) => <option key={o}>{o}</option>)}</select>;
  return (
    <>
      <PageHeader title="Behaviour analysis" sub="Deviations from each workload's approved baseline, detected by deterministic rules and statistical checks. AI is used afterwards to interpret them." />
      <Card actions={<>{sel("status", ["unresolved", "open", "explained", "accepted", "dismissed"], "status")}{sel("severity", ["critical", "high", "medium", "low"], "severity")}{sel("kind", ["process", "file", "network", "rate"], "kind")}</>}>
        <ErrorBox message={error} />
        {loading && !data ? <Spinner /> : !data?.length ? <Empty>No deviations match. Behaviour is consistent with baselines.</Empty> :
          <Table head={["Severity", "Workload", "Type", "Subject", "Count", "Status", "First seen", ""]}>
            {data.map((d) => <Fragment key={d.id}>
              <tr className="hover:bg-ink-800/60"><td className="td"><Badge tone={d.severity}>{d.severity}</Badge></td>
                <td className="td"><Link className="text-accent-400 hover:underline" to={`/workloads/${d.workload_id}`}>{d.workload}</Link></td><td className="td">{d.kind}</td>
                <td className="td max-w-md break-all font-mono text-xs">{d.subject}</td><td className="td tabular-nums">{d.count}</td><td className="td"><Badge>{d.status}</Badge></td>
                <td className="td text-slate-400">{fmtTime(d.first_seen)}</td><td className="td"><button className="btn" onClick={() => setOpen(open === d.id ? "" : d.id)}>{open === d.id ? "Close" : "Investigate"}</button></td></tr>
              {open === d.id && <tr><td colSpan={8} className="bg-ink-950/60 p-4"><Detail id={d.id} onChange={reload} /></td></tr>}
            </Fragment>)}
          </Table>}
      </Card>
    </>
  );
}

const ASSESS: Record<string, string> = { likely_malicious: "critical", suspicious: "high", unknown: "medium", likely_benign: "low" };

function Detail({ id, onChange }: { id: string; onChange: () => void }) {
  const { data, reload, error } = useApi(`/deviations/${id}`);
  const act = useAction();
  const [note, setNote] = useState("");
  if (!data) return error ? <ErrorBox message={error} /> : <Spinner />;
  const ins = data.insights[0];
  const resolve = (action: "accept" | "dismiss") => act.run(async () => { await api(`/deviations/${id}/resolve`, { body: { action, note } }); setNote(""); reload(); onChange(); });
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="space-y-3">
        <p className="text-sm text-slate-200">{data.reason}</p>
        <p className="text-xs text-slate-400">Rule <code>{data.rule}</code> · baseline v{data.baseline_version} · evidence events {data.evidence_event_ids.join(", ") || "—"}</p>
        {data.status === "open" || data.status === "explained" ? <>
          <ErrorBox message={act.error} />
          <textarea className="input h-20" placeholder="Decision note (required, recorded in the audit log)…" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Decision note" />
          <div className="flex flex-wrap gap-2">
            {session.can("analyst") && <button className="btn" disabled={act.busy} onClick={() => act.run(async () => { await api(`/deviations/${id}/explain`, { method: "POST" }); reload(); onChange(); })}>{ins ? "Re-run AI explanation" : "Explain with AI"}</button>}
            {session.can("analyst") && <button className="btn" disabled={act.busy || note.length < 5} onClick={() => resolve("dismiss")}>Dismiss</button>}
            {session.can("approver") && data.kind !== "rate" && <button className="btn btn-primary" disabled={act.busy || note.length < 5} title="Extends the approved behaviour contract" onClick={() => confirm("Accept this behaviour as legitimate? This widens the baseline contract (existing policies are not changed until regenerated and approved).") && resolve("accept")}>Accept as legitimate</button>}
          </div></> : <p className="text-sm text-slate-300">Resolved by {data.resolved_by}: {data.resolution_note}</p>}
      </div>
      <div>{ins ? <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2"><span className="text-xs text-slate-400">Assessment (hypothesis)</span><Badge tone={ASSESS[ins.validation.assessment]}>{ins.validation.assessment}</Badge>
          <Badge tone={ins.source === "ollama" ? "explained" : "none"}>{ins.source === "ollama" ? ins.model : "deterministic"}</Badge>
          {ins.validation.attack && <Badge tone="medium">ATT&CK {ins.validation.attack[1]}</Badge>}</div>
        <p className="text-sm text-slate-200">{ins.summary}</p><Claims claims={ins.claims} />
        <div><h4 className="mb-1 text-xs font-semibold uppercase text-slate-400">Questions for a human</h4><ul className="list-disc pl-5 text-sm text-slate-300">{ins.validation.questions.map((q: string, i: number) => <li key={i}>{q}</li>)}</ul></div>
      </div> : <Empty>No AI explanation yet.</Empty>}</div>
    </div>
  );
}
