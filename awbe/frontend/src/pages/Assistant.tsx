import { FormEvent, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Card, Claims, ErrorBox, PageHeader } from "../components/ui";
import { useAction, useApi } from "../hooks/useApi";
import { api, session } from "../services/api";

const PROMPTS = ["Which workloads have unexplained network connections?", "What changed in the last 24 hours?", "Why is shop-api executing /bin/sh?",
  "Which permissions does shop-api actually need?", "Generate a least-privilege policy for shop-api", "What would happen if I applied the policy?"];

export default function Assistant() {
  const wls = useApi<any[]>("/workloads");
  const [wid, setWid] = useState(""); const [q, setQ] = useState("");
  const [log, setLog] = useState<{ q: string; a: any }[]>([]);
  const act = useAction(); const end = useRef<HTMLDivElement>(null);
  const ask = async (question: string) => { const a = await act.run(() => api("/assistant/ask", { body: { question, workload_id: wid || undefined } })); if (a) { setLog((l) => [...l, { q: question, a }]); setQ(""); setTimeout(() => end.current?.scrollIntoView({ behavior: "smooth" }), 50); } };
  const submit = (e: FormEvent) => { e.preventDefault(); if (q.trim().length > 2) void ask(q); };
  return (
    <>
      <PageHeader title="AI security assistant" sub="Answers are retrieved from platform evidence first. Facts and hypotheses are labelled separately, and the assistant can only suggest actions: it cannot change policies or run commands." />
      <div className="grid gap-4 lg:grid-cols-4">
        <Card title="Context" className="lg:col-span-1 h-fit">
          <label className="text-sm text-slate-300">Workload<select className="input mt-1" value={wid} onChange={(e) => setWid(e.target.value)}><option value="">Any / detect from question</option>{wls.data?.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
          <div className="mt-4 space-y-2">{PROMPTS.map((p) => <button key={p} className="btn w-full !justify-start text-left" disabled={act.busy} onClick={() => ask(p)}>{p}</button>)}</div></Card>
        <div className="space-y-4 lg:col-span-3">
          {log.length === 0 && <Card><p className="text-sm text-slate-400">Ask a question or pick a suggestion.</p></Card>}
          {log.map((m, i) => <div key={i} className="space-y-2"><div className="ml-auto max-w-xl rounded-xl bg-ink-700 px-4 py-2 text-sm">{m.q}</div>
            <Card title={<span className="flex items-center gap-2">Answer {m.a.workload && <Badge tone="none">{m.a.workload.name}</Badge>}<Badge tone={m.a.source === "ollama" ? "explained" : "none"}>{m.a.source === "ollama" ? `model ${m.a.model}` : "retrieval only (no model)"}</Badge></span>}>
              {m.a.narrative && <p className="mb-3 rounded-lg border border-amber-400/30 bg-amber-400/5 p-3 text-sm text-amber-100"><b>Model narrative (unverified): </b>{m.a.narrative}</p>}
              <Claims claims={[...m.a.facts, ...m.a.hypotheses]} />
              {m.a.suggested_actions.map((s: any, j: number) => <div key={j} className="mt-3 rounded-lg border border-ink-600 p-3 text-sm"><p className="text-slate-300">Suggested action: {s.label}</p><p className="text-xs text-slate-500">{s.note}</p>{session.can("analyst") && <Link className="btn btn-primary mt-2" to={`/generator?workload=${s.workload_id}`}>Open policy generator</Link>}</div>)}
              {m.a.note && <p className="mt-2 text-xs text-slate-500">Model status: {m.a.note}</p>}</Card></div>)}
          <div ref={end} />
          <form onSubmit={submit} className="sticky bottom-4 flex gap-2 rounded-xl border border-ink-700 bg-ink-900 p-2"><input className="input" placeholder="Ask about a workload, process, connection or policy…" value={q} onChange={(e) => setQ(e.target.value)} maxLength={1000} aria-label="Question" />
            <button className="btn btn-primary" disabled={act.busy || q.trim().length < 3}>{act.busy ? "Thinking…" : "Ask"}</button></form><ErrorBox message={act.error} />
        </div></div>
    </>
  );
}
