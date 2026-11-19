"use client";

import { useMemo, useState } from "react";
import type { Txn } from "@/lib/expenses/types";
import { todayISO } from "@/lib/expenses/parse";
import "./viz.css";

const inr = (n: number) =>
  "₹" + n.toLocaleString("en-IN", { maximumFractionDigits: 0 });
const short = (n: number) =>
  n >= 1e7 ? `₹${+(n / 1e7).toFixed(1)}Cr` : n >= 1e5 ? `₹${+(n / 1e5).toFixed(1)}L` : n >= 1e3 ? `₹${+(n / 1e3).toFixed(1)}k` : `₹${n}`;

const shiftMonth = (ym: string, by: number) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
const mShort = (ym: string) => new Date(ym + "-01T00:00:00").toLocaleDateString("en-IN", { month: "short" });
const mLong = (ym: string) => new Date(ym + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });

function niceMax(n: number) {
  if (n <= 0) return 100;
  const p = 10 ** Math.floor(Math.log10(n));
  for (const s of [1, 2, 5, 10]) if (s * p >= n) return s * p;
  return 10 * p;
}

/** Bar with a 4px rounded data-end, anchored flat to the baseline. */
function barPath(x: number, y: number, w: number, h: number) {
  if (h <= 0) return "";
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

const W = 340;

function Card({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-zinc-200 p-4 dark:border-zinc-800">
      <h2 className="text-sm font-semibold">{title}</h2>
      {sub && <p className="text-xs text-zinc-500">{sub}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Legend({ items }: { items: { label: string; cls: string }[] }) {
  return (
    <ul className="mb-2 flex gap-4 text-xs text-zinc-600 dark:text-zinc-400">
      {items.map((i) => (
        <li key={i.label} className="flex items-center gap-1.5">
          <span className={`${i.cls} inline-block h-2.5 w-2.5 rounded-sm`} />
          {i.label}
        </li>
      ))}
    </ul>
  );
}

export default function Dashboard({ txns, month, opening, icon }: { txns: Txn[]; month: string; opening?: number; icon?: (c: string) => string }) {
  const [selMonth, setSelMonth] = useState<number | null>(null);
  const [selDay, setSelDay] = useState<number | null>(null);

  const d = useMemo(() => {
    const months = Array.from({ length: 6 }, (_, i) => shiftMonth(month, i - 5));
    const trend = months.map((ym) => {
      let i = 0, o = 0;
      for (const t of txns) {
        if (!t.date.startsWith(ym)) continue;
        if (t.direction === "in") i += t.amount;
        else o += t.amount;
      }
      return { ym, in: i, out: o };
    });
    const cur = trend[5];
    const prev = trend[4];
    const mt = txns.filter((t) => t.date.startsWith(month));
    const outs = mt.filter((t) => t.direction === "out");

    const [y, m] = month.split("-").map(Number);
    const days = new Date(y, m, 0).getDate();
    const daily = Array<number>(days).fill(0);
    for (const t of outs) daily[+t.date.slice(8, 10) - 1] += t.amount;

    const wk = Array<number>(7).fill(0); // Mon..Sun
    for (const t of outs) wk[(new Date(t.date + "T00:00:00").getDay() + 6) % 7] += t.amount;

    const catMap = new Map<string, number>();
    const payMap = new Map<string, { sum: number; n: number }>();
    for (const t of outs) {
      catMap.set(t.category, (catMap.get(t.category) ?? 0) + t.amount);
      const k = t.party || "(no name)";
      const p = payMap.get(k) ?? { sum: 0, n: 0 };
      payMap.set(k, { sum: p.sum + t.amount, n: p.n + 1 });
    }
    const today = todayISO();
    const elapsed = today.startsWith(month) ? +today.slice(8, 10) : days;
    const biggest = outs.reduce<Txn | null>((b, t) => (!b || t.amount > b.amount ? t : b), null);
    return {
      trend, cur, prev, days, daily, wk, biggest,
      cats: [...catMap.entries()].sort((a, b) => b[1] - a[1]),
      payees: [...payMap.entries()].sort((a, b) => b[1].sum - a[1].sum).slice(0, 5),
      avg: cur.out / elapsed,
      count: mt.length,
      save: (opening ?? 0) + cur.in > 0 ? (((opening ?? 0) + cur.in - cur.out) / ((opening ?? 0) + cur.in)) * 100 : null,
      delta: prev.out > 0 ? ((cur.out - prev.out) / prev.out) * 100 : null,
    };
  }, [txns, month, opening]);

  if (!txns.length) return <p className="px-4 py-10 text-center text-sm text-zinc-500">Add some transactions to see your dashboard.</p>;

  // ---- 6-month grouped bars ----
  const PL = 38, PT = 8, PB = 22, H1 = 190;
  const max1 = niceMax(Math.max(...d.trend.flatMap((t) => [t.in, t.out])));
  const ch1 = H1 - PT - PB;
  const slot = (W - PL) / 6;
  const y1 = (v: number) => PT + ch1 - (v / max1) * ch1;
  const sm = selMonth ?? 5;

  // ---- daily bars ----
  const H2 = 140;
  const max2 = niceMax(Math.max(...d.daily, 1));
  const ch2 = H2 - PT - PB;
  const slot2 = (W - PL) / d.days;
  const sd = selDay;

  // ---- weekday ----
  const wkMax = Math.max(...d.wk, 1);
  const peakWk = d.wk.indexOf(Math.max(...d.wk));
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const catMax = d.cats[0]?.[1] ?? 1;
  const outTotal = d.cur.out || 1;

  return (
    <div className="viz-root space-y-4 px-4 pt-2">
      {/* KPI tiles */}
      <div className="grid grid-cols-2 gap-3">
        <Kpi label="Avg spend / day" value={inr(d.avg)} />
        <Kpi label="Spent vs last month" value={d.delta === null ? "—" : `${d.delta > 0 ? "▲" : "▼"} ${Math.abs(d.delta).toFixed(0)}%`} hint={d.delta === null ? "No data last month" : d.delta > 0 ? "More than " + mShort(d.prev.ym) : "Less than " + mShort(d.prev.ym)} />
        <Kpi label="Money left" value={d.save === null ? "—" : `${d.save.toFixed(0)}%`} hint={d.save === null ? "Set your money for the month" : "of your money still unspent"} />
        <Kpi label="Biggest payment" value={d.biggest ? inr(d.biggest.amount) : "—"} hint={d.biggest?.party || undefined} />
      </div>

      <Card title="Money in vs out" sub="Last 6 months — tap a month for details">
        <Legend items={[{ label: "In", cls: "in" }, { label: "Out", cls: "out" }]} />
        <p className="mb-1 min-h-5 text-xs text-zinc-700 dark:text-zinc-300" aria-live="polite">
          <strong>{mLong(d.trend[sm].ym)}</strong> · In {inr(d.trend[sm].in)} · Out {inr(d.trend[sm].out)} · Net {d.trend[sm].in - d.trend[sm].out < 0 ? "−" : "+"}{inr(Math.abs(d.trend[sm].in - d.trend[sm].out))}
        </p>
        <svg viewBox={`0 0 ${W} ${H1}`} className="w-full" role="img" aria-label="Grouped bar chart of money in and out for the last six months">
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line className="grid" x1={PL} x2={W} y1={y1(max1 * f)} y2={y1(max1 * f)} />
              <text className="tick" x={PL - 6} y={y1(max1 * f) + 3} textAnchor="end">{short(max1 * f)}</text>
            </g>
          ))}
          {d.trend.map((t, i) => {
            const bw = 14, gx = PL + i * slot + (slot - (bw * 2 + 2)) / 2;
            return (
              <g key={t.ym}>
                <rect className="hit" data-active={sm === i} x={PL + i * slot} y={PT} width={slot} height={ch1 + PB} rx={6} tabIndex={0} role="button"
                  aria-label={`${mLong(t.ym)}: in ${inr(t.in)}, out ${inr(t.out)}`}
                  onClick={() => setSelMonth(i)} onFocus={() => setSelMonth(i)} onPointerEnter={() => setSelMonth(i)} />
                <path className="in" d={barPath(gx, y1(t.in), bw, y1(0) - y1(t.in))} pointerEvents="none" />
                <path className="out" d={barPath(gx + bw + 2, y1(t.out), bw, y1(0) - y1(t.out))} pointerEvents="none" />
                <text className="tick" x={PL + i * slot + slot / 2} y={H1 - 6} textAnchor="middle" fontWeight={sm === i ? 700 : 400}>{mShort(t.ym)}</text>
              </g>
            );
          })}
        </svg>
        <details className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
          <summary className="cursor-pointer">View as table</summary>
          <table className="mt-2 w-full text-left tabular-nums">
            <thead><tr><th>Month</th><th>In</th><th>Out</th></tr></thead>
            <tbody>{d.trend.map((t) => <tr key={t.ym}><td>{mLong(t.ym)}</td><td>{inr(t.in)}</td><td>{inr(t.out)}</td></tr>)}</tbody>
          </table>
        </details>
      </Card>

      <Card title="Daily spending" sub={`${mLong(month)} — money out per day`}>
        <p className="mb-1 min-h-5 text-xs text-zinc-700 dark:text-zinc-300" aria-live="polite">
          {sd === null ? `Total ${inr(d.cur.out)} · tap a day` : <><strong>Day {sd + 1}</strong> · {inr(d.daily[sd])}</>}
        </p>
        <svg viewBox={`0 0 ${W} ${H2}`} className="w-full" role="img" aria-label="Bar chart of money out for each day of the month">
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line className="grid" x1={PL} x2={W} y1={PT + ch2 - f * ch2} y2={PT + ch2 - f * ch2} />
              <text className="tick" x={PL - 6} y={PT + ch2 - f * ch2 + 3} textAnchor="end">{short(max2 * f)}</text>
            </g>
          ))}
          {d.daily.map((v, i) => {
            const bw = Math.max(3, slot2 - 2), h = (v / max2) * ch2;
            return (
              <g key={i}>
                <rect className="hit" data-active={sd === i} x={PL + i * slot2} y={PT} width={slot2} height={ch2 + PB} tabIndex={0} role="button"
                  aria-label={`Day ${i + 1}: ${inr(v)}`} onClick={() => setSelDay(i)} onFocus={() => setSelDay(i)} onPointerEnter={() => setSelDay(i)} />
                <path className="out" d={barPath(PL + i * slot2 + (slot2 - bw) / 2, PT + ch2 - h, bw, h)} pointerEvents="none" />
                {(i === 0 || (i + 1) % 5 === 0) && <text className="tick" x={PL + i * slot2 + slot2 / 2} y={H2 - 6} textAnchor="middle">{i + 1}</text>}
              </g>
            );
          })}
        </svg>
      </Card>

      <Card title="By category" sub="Share of money out this month">
        {d.cats.length === 0 ? <Empty /> : (
          <ul className="space-y-2.5">
            {d.cats.map(([c, v]) => (
              <li key={c}>
                <div className="flex justify-between text-sm"><span>{icon ? `${icon(c)} ` : ""}{c}</span><span className="tabular-nums">{inr(v)} <span className="text-xs text-zinc-500">· {((v / outTotal) * 100).toFixed(0)}%</span></span></div>
                <div className="mt-1 h-2 rounded-full bg-zinc-100 dark:bg-zinc-900"><div className="out h-full rounded-full" style={{ width: `${(v / catMax) * 100}%` }} /></div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Top payees" sub="Where most of your money went">
        {d.payees.length === 0 ? <Empty /> : (
          <ol className="divide-y divide-zinc-100 dark:divide-zinc-900">
            {d.payees.map(([name, p], i) => (
              <li key={name} className="flex items-center justify-between py-2.5 text-sm">
                <span className="min-w-0 truncate"><span className="mr-2 text-zinc-500">{i + 1}</span>{name} <span className="text-xs text-zinc-500">· {p.n}×</span></span>
                <span className="shrink-0 font-medium tabular-nums">{inr(p.sum)}</span>
              </li>
            ))}
          </ol>
        )}
      </Card>

      <Card title="Spending by weekday" sub={d.cur.out ? `You spend most on ${DAYS[peakWk]}s` : undefined}>
        {d.cur.out === 0 ? <Empty /> : (
          <div className="flex h-28 items-end gap-2">
            {d.wk.map((v, i) => (
              <div key={i} className="flex flex-1 flex-col items-center justify-end gap-1" title={`${DAYS[i]}: ${inr(v)}`}>
                <span className="text-[10px] tabular-nums text-zinc-600 dark:text-zinc-400">{v ? short(v) : ""}</span>
                <div className="out w-full rounded-t" style={{ height: `${Math.max((v / wkMax) * 72, v ? 3 : 0)}px` }} />
                <span className="text-[10px] text-zinc-500">{DAYS[i][0]}</span>
              </div>
            ))}
          </div>
        )}
      </Card>
      <p className="pb-2 text-center text-xs text-zinc-500">{d.count} transactions in {mLong(month)}</p>
    </div>
  );
}

const Empty = () => <p className="py-4 text-center text-sm text-zinc-500">No spending this month.</p>;

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-2xl bg-zinc-100 p-4 dark:bg-zinc-900">
      <p className="text-xs font-medium text-zinc-600 dark:text-zinc-400">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-0.5 truncate text-xs text-zinc-500">{hint}</p>}
    </div>
  );
}
