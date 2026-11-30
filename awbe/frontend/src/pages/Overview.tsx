import { Link } from "react-router-dom";
import { Bars, Badge, Card, ErrorBox, Empty, PageHeader, SeverityBar, Spinner, Stat, Table, fmtNum, fmtTime } from "../components/ui";
import { useApi } from "../hooks/useApi";

export default function Overview() {
  const { data: o, error, loading } = useApi("/dashboard/overview");
  if (loading) return <Spinner />;
  if (error || !o) return <ErrorBox message={error || "no data"} />;
  const synthetic = o.events_synthetic > 0;
  return (
    <>
      <PageHeader title="Overview" sub="Live state of discovered workloads, their behavioural baselines, and the policy pipeline. All figures come from the platform database." />
      {synthetic && <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-sm text-amber-100">
        Demo data: {fmtNum(o.events_synthetic)} of {fmtNum(o.events_total)} events are synthetic fixtures in Tetragon's export format, not captured from a live agent.</div>}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Workloads discovered" value={o.workloads_total} />
        <Stat label="Baselines established" value={<>{o.baselines_established}<span className="text-lg text-slate-500">/{o.workloads_total}</span></>} sub={`${o.baselines_learning} still learning`} tone="good" />
        <Stat label="Unexplained behaviours" value={o.unexplained_behaviours} tone={o.unexplained_behaviours ? "bad" : "good"} sub="unresolved deviations" />
        <Stat label="Pending AI recommendations" value={o.pending_recommendations} tone={o.pending_recommendations ? "warn" : undefined} />
        <Stat label="Policies awaiting approval" value={o.policies_awaiting_approval} sub={`${o.policies_approved} approved/exported`} />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card title="Runtime events per hour (72h)" className="lg:col-span-2">
          {o.events_per_hour.length ? <Bars data={o.events_per_hour.map((h: any) => ({ label: new Date(h.hour).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit" }), value: h.count }))} height={140} /> : <Empty>No events in the last 72 hours.</Empty>}
        </Card>
        <Card title="Unresolved deviations by severity"><SeverityBar counts={o.deviations_by_severity} />
          <Link to="/behaviour" className="mt-4 inline-block text-sm text-accent-400 hover:underline">Open behaviour analysis →</Link></Card>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Recent policy simulations" actions={<Link className="btn" to="/simulation">Simulate</Link>}>
          {o.recent_simulations.length ? <Table head={["Policy", "Replayed", "Blocked", "Legit at risk", "Caught", "Verdict"]}>
            {o.recent_simulations.map((s: any) => <tr key={s.id}><td className="td">{s.policy}</td><td className="td tabular-nums">{fmtNum(s.total)}</td><td className="td tabular-nums">{fmtNum(s.blocked)}</td>
              <td className="td tabular-nums">{s.legit_at_risk}</td><td className="td tabular-nums">{s.caught}</td><td className="td"><Badge>{s.verdict}</Badge></td></tr>)}</Table> : <Empty>No simulations yet. Generate a policy, then simulate it.</Empty>}
        </Card>
        <Card title="Recent workload changes (24h)">
          {o.recent_changes.length ? <ul className="space-y-2">{o.recent_changes.map((c: any, i: number) => (
            <li key={i} className="flex items-start gap-3 text-sm"><Badge tone={c.severity}>{c.type.replace("_", " ")}</Badge>
              <div className="min-w-0"><Link className="font-medium text-slate-100 hover:text-accent-400" to={`/workloads/${c.workload_id}`}>{c.workload}</Link>
                <span className="text-slate-400"> · {c.text}</span><div className="text-xs text-slate-500">{fmtTime(c.ts)}</div></div></li>))}</ul> : <Empty>No changes in the last 24 hours.</Empty>}
        </Card>
      </div>
    </>
  );
}
