import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Badge, Bars, Card, Claims, Empty, ErrorBox, PageHeader, Spinner, Table, Tabs, fmtNum, fmtTime } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";

export default function WorkloadDetail() {
  const { id } = useParams();
  const [tab, setTab] = useState("Summary");
  const w = useApi(`/workloads/${id}`);
  const act = useAction();
  const [insight, setInsight] = useState<any>(null);
  if (w.loading && !w.data) return <Spinner />;
  if (!w.data) return <ErrorBox message={w.error} />;
  const d = w.data;
  return (
    <>
      <PageHeader title={d.name} sub={<>{d.kind} · namespace {d.namespace || "—"} · cluster {d.cluster} · first seen {fmtTime(d.first_seen)}</>}
        actions={<>{session.can("analyst") && <button className="btn" disabled={act.busy} onClick={() => act.run(async () => { setInsight(await api(`/workloads/${id}/insights/behaviour`, { method: "POST" })); setTab("AI analysis"); })}>Analyse behaviour with AI</button>}
          {session.can("analyst") && <button className="btn" disabled={act.busy} onClick={() => act.run(async () => { await api(`/workloads/${id}/analyze`, { method: "POST" }); w.reload(); })}>Re-evaluate</button>}
          {session.can("approver") && <button className="btn" disabled={act.busy} onClick={() => confirm("Re-learn the baseline from the learning window? Accepted extensions are kept.") && act.run(async () => { await api(`/workloads/${id}/baseline/rebuild`, { method: "POST", body: { note: "manual rebuild from UI" } }); w.reload(); })}>Rebuild baseline</button>}</>} />
      <ErrorBox message={act.error} />
      <div className="mb-4 flex flex-wrap gap-2"><Badge>{d.baseline_status}</Badge><Badge tone={d.open_deviations ? "high" : "low"}>{d.open_deviations} open deviations</Badge><Badge tone="recommended">{d.active_policies} active policies</Badge></div>
      <Tabs tabs={["Summary", "Baseline", "Deviations", "Events", "Context documents", "AI analysis"]} active={tab} onChange={setTab} />
      {tab === "Summary" && <Summary id={id!} d={d} />}
      {tab === "Baseline" && <BaselineTab id={id!} />}
      {tab === "Deviations" && <DeviationsTab id={id!} />}
      {tab === "Events" && <EventsTab id={id!} />}
      {tab === "Context documents" && <DocsTab id={id!} />}
      {tab === "AI analysis" && <AiTab id={id!} fresh={insight} />}
    </>
  );
}

function Summary({ id, d }: { id: string; d: any }) {
  const act = useApi<any[]>(`/workloads/${id}/activity`, { hours: "72" });
  const hours = Array.from(new Set((act.data ?? []).map((a) => a.hour))).sort();
  const series = (kind: string) => hours.map((h) => ({ label: new Date(h).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit" }), value: (act.data ?? []).filter((a) => a.hour === h && a.kind === kind).reduce((s, a) => s + a.count, 0) }));
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card title="Identity" className="lg:col-span-1"><dl className="space-y-2 text-sm">
        <div><dt className="text-slate-400">Images</dt><dd className="font-mono text-xs">{d.images.join(", ") || "—"}</dd></div>
        <div><dt className="text-slate-400">Pods</dt><dd className="font-mono text-xs break-all">{d.pods.slice(0, 5).join(", ") || "—"}</dd></div>
        <div><dt className="text-slate-400">Labels</dt><dd className="flex flex-wrap gap-1">{Object.entries(d.labels).map(([k, v]) => <span key={k} className="rounded bg-ink-700 px-1.5 py-0.5 font-mono text-xs">{k}={String(v)}</span>)}</dd></div>
        <div><dt className="text-slate-400">Events</dt><dd>{Object.entries(d.event_counts).map(([k, v]) => `${k.replace("_", " ")}: ${fmtNum(v as number)}`).join(" · ")}</dd></div>
        {d.baseline && <div><dt className="text-slate-400">Baseline</dt><dd>v{d.baseline.version} · {fmtNum(d.baseline.event_count)} events · {d.baseline.stats.hours}h · {d.baseline.stats.distinct_processes} processes · {d.baseline.stats.distinct_destinations} destinations</dd></div>}
      </dl></Card>
      <Card title="Activity by type (72h)" className="lg:col-span-2"><div className="space-y-4">
        {["process_exec", "network_connect", "file_access"].map((k, i) => <div key={k}><div className="mb-1 text-xs text-slate-400">{k.replace("_", " ")}</div><Bars data={series(k)} height={56} color={["#2dd4bf", "#a78bfa", "#fbbf24"][i]} /></div>)}
      </div></Card>
    </div>
  );
}

function BaselineTab({ id }: { id: string }) {
  const { data, error, loading } = useApi(`/workloads/${id}/baseline`);
  if (loading) return <Spinner />;
  if (!data) return <ErrorBox message={error} />;
  return (
    <div className="space-y-4">
      <Card title={`Baseline v${data.version}`} actions={<Badge>{data.status}</Badge>}>
        <p className="text-sm text-slate-300">Built {fmtTime(data.built_at)} from {fmtNum(data.event_count)} events between {fmtTime(data.window_start)} and {fmtTime(data.window_end)}. Deterministic frequency profile; no model involved.</p>
        {Object.keys(data.accepted_extensions ?? {}).length > 0 && <p className="mt-2 text-sm text-emerald-300">Human-accepted extensions: {JSON.stringify(data.accepted_extensions)}</p>}
        <div className="mt-3 flex flex-wrap gap-4 text-sm text-slate-300">{Object.entries(data.rates).map(([k, r]: any) => <span key={k}>{k.replace("_", " ")}: μ {r.mean.toFixed(1)}/h σ {r.std.toFixed(1)}</span>)}<span>UIDs: {Object.entries(data.uids).map(([u, c]) => `${u}×${c}`).join(", ")}</span></div>
      </Card>
      <Card title={`Processes (${data.processes.length})`}><Table head={["Binary", "Count", "Parents", "Sample arguments"]}>{data.processes.map((p: any) => <tr key={p.binary}><td className="td font-mono text-xs">{p.binary}</td><td className="td tabular-nums">{p.count}</td><td className="td font-mono text-xs">{Object.keys(p.parents).join(", ")}</td><td className="td font-mono text-xs text-slate-400">{p.arg_samples[0] ?? ""}</td></tr>)}</Table></Card>
      <Card title={`Network destinations (${data.network.length})`}><Table head={["Destination", "Scope", "Count", "Processes"]}>{data.network.map((n: any) => <tr key={n.destination}><td className="td font-mono text-xs">{n.destination}</td><td className="td"><Badge tone={n.public ? "medium" : "low"}>{n.public ? "public" : "internal"}</Badge></td><td className="td tabular-nums">{n.count}</td><td className="td font-mono text-xs">{Object.keys(n.binaries).join(", ")}</td></tr>)}</Table></Card>
      <Card title={`File patterns (top ${data.files.length})`}><Table head={["Path pattern", "Operations", "Count"]}>{data.files.map((f: any) => <tr key={f.path}><td className="td font-mono text-xs break-all">{f.path}</td><td className="td text-xs">{Object.entries(f.ops).map(([o, c]) => `${o}×${c}`).join(" ")}</td><td className="td tabular-nums">{f.count}</td></tr>)}</Table></Card>
    </div>
  );
}

function DeviationsTab({ id }: { id: string }) {
  const { data, error, loading } = useApi<any[]>("/deviations", { workload_id: id });
  if (loading) return <Spinner />;
  return <Card><ErrorBox message={error} />{!data?.length ? <Empty>No deviations: behaviour matches the baseline.</Empty> :
    <Table head={["Severity", "Kind", "Subject", "Count", "Status", "Last seen"]}>{data.map((x) => <tr key={x.id}><td className="td"><Badge tone={x.severity}>{x.severity}</Badge></td><td className="td">{x.kind}</td><td className="td font-mono text-xs break-all">{x.subject}</td><td className="td">{x.count}</td><td className="td"><Badge>{x.status}</Badge></td><td className="td text-slate-400">{fmtTime(x.last_seen)}</td></tr>)}</Table>}
    <Link to="/behaviour" className="mt-3 inline-block text-sm text-accent-400">Triage in Behaviour analysis →</Link></Card>;
}

function EventsTab({ id }: { id: string }) {
  const [kind, setKind] = useState("");
  const { data, error, loading } = useApi<any[]>(`/workloads/${id}/events`, { kind: kind || undefined, limit: "100" });
  return <Card title="Recent runtime events" actions={<select className="input !w-44" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Event type"><option value="">all types</option><option value="process_exec">process exec</option><option value="file_access">file access</option><option value="network_connect">network</option></select>}>
    <ErrorBox message={error} />{loading ? <Spinner /> : <Table head={["ID", "Time", "Type", "Binary", "Detail", "UID"]}>{(data ?? []).map((e) => <tr key={e.id}><td className="td font-mono text-xs">{e.id}</td><td className="td text-slate-400">{fmtTime(e.ts)}</td><td className="td">{e.kind.replace("_", " ")}</td><td className="td font-mono text-xs">{e.binary}</td><td className="td font-mono text-xs break-all">{e.kind === "process_exec" ? `${e.args} (parent ${e.parent_binary})` : e.kind === "file_access" ? `${e.file_op} ${e.path}` : e.dst}</td><td className="td">{e.uid}</td></tr>)}</Table>}</Card>;
}

function DocsTab({ id }: { id: string }) {
  const { data, reload, error } = useApi<any[]>(`/workloads/${id}/documents`);
  const [form, setForm] = useState({ kind: "manifest", name: "", content: "" });
  const act = useAction();
  return (
    <div className="space-y-4">
      <Card title="Application context (untrusted input)"><p className="mb-3 text-sm text-slate-400">Manifests, Dockerfiles and docs inform AI analysis. They are secret-redacted on ingest, scanned for prompt-injection text, and never executed.</p>
        <ErrorBox message={error} />{!data?.length ? <Empty>No documents attached.</Empty> : <Table head={["Name", "Type", "Extracted", "Safety"]}>{data.map((d) => <tr key={d.id}><td className="td">{d.name}</td><td className="td">{d.kind}</td>
          <td className="td font-mono text-xs break-all">{JSON.stringify(d.extracted).slice(0, 220)}</td><td className="td">{d.injection_flags.length ? <Badge tone="high">{d.injection_flags.length} injection pattern(s) redacted</Badge> : <Badge tone="low">clean</Badge>}</td></tr>)}</Table>}</Card>
      {session.can("analyst") && <Card title="Attach a document"><ErrorBox message={act.error} />
        <div className="grid gap-3 md:grid-cols-3"><select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} aria-label="Document type">{["manifest", "dockerfile", "config", "docs", "policy"].map((k) => <option key={k}>{k}</option>)}</select>
          <input className="input md:col-span-2" placeholder="Name, e.g. deployment.yaml" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Document name" /></div>
        <textarea className="input mt-3 h-40 font-mono text-xs" placeholder="Paste content…" value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} aria-label="Document content" />
        <button className="btn btn-primary mt-3" disabled={act.busy || !form.name || !form.content} onClick={() => act.run(async () => { await api(`/workloads/${id}/documents`, { body: form }); setForm({ ...form, name: "", content: "" }); reload(); })}>Attach</button></Card>}
    </div>
  );
}

function AiTab({ id, fresh }: { id: string; fresh: any }) {
  const { data, loading } = useApi<any[]>("/insights", { workload_id: id, kind: "behaviour", limit: "1" });
  const ins = fresh ?? data?.[0];
  if (loading && !ins) return <Spinner />;
  if (!ins) return <Empty>No AI analysis yet. Use “Analyse behaviour with AI”.</Empty>;
  return <Card title="Application understanding" actions={<><Badge tone={ins.source === "ollama" ? "explained" : "none"}>{ins.source === "ollama" ? `model: ${ins.model}` : "deterministic (no model)"}</Badge></>}>
    <p className="mb-4 text-sm text-slate-200">{ins.summary}</p><Claims claims={ins.claims} />
    {ins.validation?.note && <p className="mt-3 text-xs text-slate-500">Note: {ins.validation.note}</p>}</Card>;
}
