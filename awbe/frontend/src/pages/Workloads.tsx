import { useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Card, Empty, ErrorBox, PageHeader, Spinner, Table, fmtNum, fmtTime } from "../components/ui";
import { useApi } from "../hooks/useApi";

export default function Workloads() {
  const [q, setQ] = useState("");
  const { data, error, loading } = useApi<any[]>("/workloads", { q: q || undefined });
  return (
    <>
      <PageHeader title="Workload inventory" sub="Workloads discovered from Tetragon runtime events and Kubernetes metadata." />
      <Card actions={<input className="input !w-56" placeholder="Search workloads…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search workloads" />}>
        <ErrorBox message={error} />
        {loading && !data ? <Spinner /> : !data?.length ? <Empty>No workloads yet. Start the collector to ingest Tetragon events (see docs/QUICKSTART.md).</Empty> :
          <Table head={["Workload", "Namespace", "Kind", "Baseline", "Events", "Open deviations", "Last seen"]}>
            {data.map((w) => <tr key={w.id} className="hover:bg-ink-800/60">
              <td className="td"><Link to={`/workloads/${w.id}`} className="font-medium text-accent-400 hover:underline">{w.name}</Link><div className="text-xs text-slate-500">{w.images[0]}</div></td>
              <td className="td">{w.namespace || "—"}</td><td className="td">{w.kind}</td><td className="td"><Badge>{w.baseline_status}</Badge></td>
              <td className="td tabular-nums">{fmtNum(w.event_count)}</td>
              <td className="td">{w.open_deviations ? <span className="flex items-center gap-2"><span className="tabular-nums">{w.open_deviations}</span><Badge tone={w.worst_severity}>{w.worst_severity}</Badge></span> : <span className="text-slate-500">0</span>}</td>
              <td className="td text-slate-400">{fmtTime(w.last_seen)}</td></tr>)}
          </Table>}
      </Card>
    </>
  );
}
