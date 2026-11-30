import { useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Card, Empty, ErrorBox, PageHeader, Spinner, Table, fmtTime } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";
import { PolicyCard } from "./PolicyGenerator";
import { SimResult } from "./Simulation";

export default function PolicyManagement() {
  const [status, setStatus] = useState("");
  const { data, error, loading, reload } = useApi<any[]>("/policies", { status: status || undefined });
  const [sel, setSel] = useState("");
  return (
    <>
      <PageHeader title="Policy management" sub="Review, approve and export policies. Approval requires a prior simulation and an approver role; AWBE exports approved files for your GitOps pipeline and never applies anything to a cluster."
        actions={<select className="input !w-48" aria-label="Status filter" value={status} onChange={(e) => setStatus(e.target.value)}>{["", "awaiting_approval", "approved", "exported", "rejected", "superseded"].map((s) => <option key={s} value={s}>{s ? s.replace("_", " ") : "all statuses"}</option>)}</select>} />
      <Card><ErrorBox message={error} />{loading && !data ? <Spinner /> : !data?.length ? <Empty>No policies. Generate recommendations from a workload with an established baseline.</Empty> :
        <Table head={["Policy", "Workload", "Type", "Ver.", "Confidence", "Validation", "Status", "Created", ""]}>{data.map((p) => <tr key={p.id} className={p.id === sel ? "bg-ink-800" : "hover:bg-ink-800/60"}>
          <td className="td max-w-xs">{p.name}{p.weakens && <> <Badge tone="critical">widens</Badge></>}</td><td className="td">{p.workload}</td><td className="td text-xs">{p.kind.replace(/_/g, " ")}</td><td className="td">{p.version}</td>
          <td className="td tabular-nums">{(p.confidence * 100).toFixed(0)}%</td><td className="td"><Badge tone={p.validation_status}>{p.validation_status}</Badge></td><td className="td"><Badge>{p.status}</Badge></td>
          <td className="td text-slate-400">{fmtTime(p.created_at)}</td><td className="td"><button className="btn" onClick={() => setSel(p.id === sel ? "" : p.id)}>{p.id === sel ? "Close" : "Review"}</button></td></tr>)}</Table>}</Card>
      {sel && <Detail id={sel} onChange={reload} />}
    </>
  );
}

function Detail({ id, onChange }: { id: string; onChange: () => void }) {
  const { data, reload } = useApi(`/policies/${id}`);
  const act = useAction();
  const [just, setJust] = useState(""); const [confirm, setConfirm] = useState(false); const [done, setDone] = useState("");
  if (!data) return <Spinner />;
  const sim = data.simulations[0];
  const go = (fn: () => Promise<any>) => act.run(async () => { const r = await fn(); if (r?.path) setDone(`Exported to ${r.path} (sha256 ${r.sha256.slice(0, 12)}…). Apply it through your CD pipeline.`); reload(); onChange(); });
  return (
    <div className="mt-4 space-y-4">
      <PolicyCard p={data} full={data} />
      <Card title="Simulation">{sim ? <SimResult s={sim} /> : <div><Empty>Not simulated yet. Approval requires a simulation.</Empty><Link className="btn btn-primary mt-3" to={`/simulation?policy=${id}`}>Go to simulation</Link></div>}</Card>
      <Card title="Decision">
        <ErrorBox message={act.error} />{done && <div className="mb-3 rounded-lg border border-emerald-700 bg-emerald-950/40 px-3 py-2 text-sm text-emerald-200">{done}</div>}
        {data.approved_by && <p className="mb-3 text-sm text-slate-300">Approved by {data.approved_by} on {fmtTime(data.approved_at)}.</p>}
        {!session.can("approver") ? <p className="text-sm text-slate-400">Approval, rejection and export require the approver role.</p> : <>
          {["recommended", "simulated"].includes(data.status) && <div className="space-y-3">
            <textarea className="input h-20" placeholder={data.weakens || sim?.results.verdict !== "ready_for_review" ? "Justification required: this version widens the allowlist or the simulation shows legitimate behaviour at risk…" : "Justification (optional)…"} value={just} onChange={(e) => setJust(e.target.value)} aria-label="Justification" />
            <div className="flex gap-2"><button className="btn btn-primary" disabled={act.busy || !sim} onClick={() => go(() => api(`/policies/${id}/approve`, { body: { justification: just } }))}>Approve</button>
              <button className="btn btn-danger" disabled={act.busy} onClick={() => go(() => api(`/policies/${id}/reject`, { body: { justification: just } }))}>Reject</button></div></div>}
          {["approved", "exported"].includes(data.status) && <div className="space-y-3">
            <label className="flex items-start gap-2 text-sm text-slate-300"><input type="checkbox" className="mt-1" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />I understand this writes a policy file for deployment by my pipeline. Enforce mode (Sigkill/blocking) requires a clean simulation.</label>
            <div className="flex gap-2"><button className="btn" disabled={act.busy || !confirm} onClick={() => go(() => api(`/policies/${id}/export`, { body: { mode: "audit", confirm } }))}>Export (audit mode)</button>
              <button className="btn btn-danger" disabled={act.busy || !confirm} onClick={() => go(() => api(`/policies/${id}/export`, { body: { mode: "enforce", confirm } }))}>Export (enforce mode)</button></div></div>}
        </>}
      </Card>
    </div>
  );
}
