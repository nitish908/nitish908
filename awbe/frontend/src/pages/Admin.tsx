import { useState } from "react";
import { Badge, Card, Empty, ErrorBox, PageHeader, Spinner, Table, fmtTime } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";

export function Audit() {
  const [action, setAction] = useState("");
  const { data, error, loading } = useApi<any[]>("/audit", { limit: "200", action: action || undefined });
  const [verify, setVerify] = useState<any>(null);
  const act = useAction();
  return (
    <>
      <PageHeader title="Audit history" sub="Every recommendation, approval, modification, export and sign-in. Entries are hash-chained per tenant, so tampering is detectable."
        actions={<><select className="input !w-44" aria-label="Action filter" value={action} onChange={(e) => setAction(e.target.value)}>{["", "policy", "deviation", "ai", "auth", "user", "apikey", "baseline", "document"].map((a) => <option key={a} value={a}>{a || "all actions"}</option>)}</select>
          {session.can("approver") && <button className="btn" disabled={act.busy} onClick={() => act.run(async () => setVerify(await api("/audit/verify")))}>Verify integrity</button>}</>} />
      <ErrorBox message={error || act.error} />
      {verify && <div className={`mb-4 rounded-lg border px-4 py-2 text-sm ${verify.valid ? "border-emerald-700 bg-emerald-950/40 text-emerald-200" : "border-red-700 bg-red-950/40 text-red-200"}`}>{verify.valid ? `Chain intact: ${verify.checked} entries verified.` : `INTEGRITY FAILURE: chain broken at entry #${verify.broken_at}.`}</div>}
      <Card>{loading && !data ? <Spinner /> : !data?.length ? <Empty>No audit entries.</Empty> : <Table head={["#", "Time", "Actor", "Action", "Entity", "Detail"]}>{data.map((a) => <tr key={a.seq}>
        <td className="td tabular-nums text-slate-500">{a.seq}</td><td className="td text-slate-400">{fmtTime(a.ts)}</td><td className="td">{a.actor}<div className="text-[11px] uppercase text-slate-500">{a.role}</div></td>
        <td className="td"><Badge tone="none">{a.action}</Badge></td><td className="td font-mono text-xs">{a.entity_type} {a.entity_id.slice(0, 8)}</td><td className="td max-w-lg break-all font-mono text-xs text-slate-400">{JSON.stringify(a.detail).slice(0, 260)}</td></tr>)}</Table>}</Card>
    </>
  );
}

const Row = ({ k, children }: { k: string; children: React.ReactNode }) => <div className="flex items-start justify-between gap-4 border-b border-ink-800 py-2 text-sm last:border-0"><span className="text-slate-400">{k}</span><span className="text-right">{children}</span></div>;

export function Config() {
  const st = useApi("/platform/status");
  const isAdmin = session.can("admin");
  const users = useApi<any[]>(isAdmin ? "/users" : null);
  const keys = useApi<any[]>(isAdmin ? "/api-keys" : null);
  const act = useAction();
  const [nu, setNu] = useState({ email: "", password: "", role: "viewer" }); const [kn, setKn] = useState(""); const [newKey, setNewKey] = useState("");
  const s = st.data;
  if (!s) return st.error ? <ErrorBox message={st.error} /> : <Spinner />;
  return (
    <>
      <PageHeader title="Platform configuration" sub="Integration health and access control. Nothing is reported healthy unless it was actually probed." />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Integrations">
          <Row k="Ollama (local model)">{s.ollama.enabled ? (s.ollama.reachable ? <Badge tone={s.ollama.model_present ? "established" : "learning"}>{s.ollama.model_present ? `ready · ${s.ollama.model}` : `reachable, model ${s.ollama.model} not pulled`}</Badge> : <Badge tone="failed">unreachable</Badge>) : <Badge tone="none">disabled</Badge>}</Row>
          {s.ollama.enabled && !s.ollama.reachable && <p className="py-1 text-xs text-slate-500">AI features fall back to deterministic analysis and are labelled as such. {s.ollama.error}</p>}
          <Row k="OPA engine">{s.opa.available ? <Badge tone="established">v{s.opa.version}</Badge> : <Badge tone="failed">binary not found</Badge>}</Row>
          <Row k="PostgreSQL"><Badge tone="established">{s.database.server_version.split(" ")[0]}</Badge></Row>
          <Row k="Tetragon ingest"><span className="text-xs">{s.tetragon.events_total.toLocaleString()} events · {s.tetragon.events_real.toLocaleString()} live · {s.tetragon.events_synthetic_fixture.toLocaleString()} synthetic<br />last event {fmtTime(s.tetragon.last_event_at)}</span></Row>
          <p className="pt-2 text-xs text-slate-500">{s.tetragon.note}</p>
          <Row k="Enforcement">{s.enforcement.backend}</Row><p className="pt-1 text-xs text-slate-500">{s.enforcement.note}</p>
        </Card>
        <Card title="Detection thresholds (read-only; set via AWBE_* environment)">{Object.entries(s.thresholds).map(([k, v]) => <Row key={k} k={k.replace(/_/g, " ")}><code>{String(v)}</code></Row>)}<Row k="Environment"><code>{s.environment}</code></Row></Card>
        {isAdmin && <>
          <Card title="Users"><ErrorBox message={act.error} /><Table head={["Email", "Role", "Active", ""]}>{users.data?.map((u) => <tr key={u.id}><td className="td">{u.email}</td><td className="td"><Badge tone="none">{u.role}</Badge></td><td className="td">{u.is_active ? "yes" : "no"}</td>
            <td className="td"><button className="btn" onClick={() => act.run(async () => { await api(`/users/${u.id}`, { method: "PATCH", body: { is_active: !u.is_active } }); users.reload(); })}>{u.is_active ? "Disable" : "Enable"}</button></td></tr>)}</Table>
            <div className="mt-3 grid gap-2 md:grid-cols-4"><input className="input md:col-span-2" placeholder="email" value={nu.email} onChange={(e) => setNu({ ...nu, email: e.target.value })} aria-label="New user email" /><input className="input" type="password" placeholder="password (12+)" value={nu.password} onChange={(e) => setNu({ ...nu, password: e.target.value })} aria-label="New user password" />
              <select className="input" value={nu.role} onChange={(e) => setNu({ ...nu, role: e.target.value })} aria-label="Role">{["viewer", "analyst", "approver", "admin"].map((r) => <option key={r}>{r}</option>)}</select></div>
            <button className="btn btn-primary mt-2" disabled={act.busy || !nu.email || nu.password.length < 12} onClick={() => act.run(async () => { await api("/users", { body: nu }); setNu({ email: "", password: "", role: "viewer" }); users.reload(); })}>Add user</button></Card>
          <Card title="Collector ingest keys">{newKey && <div className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-100">Copy this key now; it is shown only once:<code className="mt-1 block break-all">{newKey}</code></div>}
            <Table head={["Name", "Prefix", "Last used", ""]}>{keys.data?.filter((k) => !k.revoked).map((k) => <tr key={k.id}><td className="td">{k.name}</td><td className="td font-mono text-xs">{k.prefix}…</td><td className="td text-slate-400">{fmtTime(k.last_used_at)}</td>
              <td className="td"><button className="btn btn-danger" onClick={() => confirm("Revoke this key? Collectors using it will stop.") && act.run(async () => { await api(`/api-keys/${k.id}`, { method: "DELETE" }); keys.reload(); })}>Revoke</button></td></tr>)}</Table>
            <div className="mt-3 flex gap-2"><input className="input" placeholder="key name, e.g. prod-cluster-collector" value={kn} onChange={(e) => setKn(e.target.value)} aria-label="Key name" /><button className="btn btn-primary" disabled={!kn || act.busy} onClick={() => act.run(async () => { const r = await api("/api-keys", { body: { name: kn } }); setNewKey(r.key); setKn(""); keys.reload(); })}>Create</button></div></Card></>}
      </div>
    </>
  );
}
