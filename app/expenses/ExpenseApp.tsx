"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useCategories, useOpening, useTxns } from "@/lib/expenses/store";
import { monthBalances } from "@/lib/expenses/balance";
import { CATEGORIES, CATEGORY_ICONS, type CustomCategory, type Direction, type Txn } from "@/lib/expenses/types";
import Dashboard from "./Dashboard";
import "./app.css";
import { newId, todayISO, toISO } from "@/lib/expenses/parse";

const inr = (n: number) =>
  "₹" + n.toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: n % 1 ? 2 : 0 });

const monthLabel = (ym: string) =>
  new Date(ym + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });

const dayLabel = (iso: string) => {
  if (iso === todayISO()) return "Today";
  const y = new Date();
  y.setDate(y.getDate() - 1);
  if (iso === toISO(y)) return "Yesterday";
  return new Date(iso + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
};

const shiftMonth = (ym: string, by: number) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};

function useCountUp(target: number) {
  const [v, setV] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const t0 = performance.now(), a = from.current;
    let raf = 0;
    const tick = (t: number) => {
      const k = Math.min(1, (t - t0) / 450);
      const cur = a + (target - a) * (1 - Math.pow(1 - k, 3));
      from.current = cur;
      setV(cur);
      if (k < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return Math.abs(v - target) < 0.5 ? target : v;
}

type Draft = Omit<Txn, "id"> & { id?: string };
const blank = (direction: Direction = "out"): Draft => ({ direction, amount: 0, party: "", category: "Other", note: "", date: todayISO() });

export default function ExpenseApp() {
  const { txns, ready, update } = useTxns();
  const { opening, setOpening } = useOpening();
  const { custom, addCategory } = useCategories();
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<null | "new" | "balance">(null);
  const [openInput, setOpenInput] = useState("");
  const [month, setMonth] = useState(() => todayISO().slice(0, 7));
  const [filter, setFilter] = useState<"all" | Direction>("all");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [view, setView] = useState<"list" | "dash">("list");
  const [toast, setToast] = useState("");
  useEffect(() => {
    if ("serviceWorker" in navigator && !("Capacitor" in window)) {
      navigator.serviceWorker.register("/expenses-sw.js", { scope: "/expenses" }).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  const inMonth = useMemo(() => txns.filter((t) => t.date.startsWith(month)), [txns, month]);
  const totals = useMemo(() => {
    let i = 0, o = 0;
    for (const t of inMonth) {
      if (t.direction === "in") i += t.amount;
      else o += t.amount;
    }
    return { in: i, out: o, net: i - o };
  }, [inMonth]);

  const icon = (c: string) => custom.find((x) => x.name === c)?.icon ?? CATEGORY_ICONS[c] ?? "🏷️";
  const allCats = useMemo(
    () => [...new Set<string>([...CATEGORIES, ...custom.map((c) => c.name), ...txns.map((t) => t.category)])],
    [custom, txns],
  );
  const monthCats = useMemo(() => [...new Set(inMonth.map((t) => t.category))], [inMonth]);
  const bal = useMemo(() => monthBalances(txns, opening, month), [txns, opening, month]);
  const addedSet = opening[month] !== undefined;
  const startMoney = bal.carry + bal.added; // carried over + new money
  const balance = bal.closing;
  const available = startMoney + totals.in;
  const spentPct = available > 0 ? Math.min(100, (totals.out / available) * 100) : totals.out > 0 ? 100 : 0;
  const perDay = useMemo(() => {
    const now = new Date();
    if (month !== todayISO().slice(0, 7) || balance <= 0) return null;
    const [y, m] = month.split("-").map(Number);
    const left = new Date(y, m, 0).getDate() - now.getDate() + 1;
    return { left, each: balance / left };
  }, [month, balance]);

  const shownBalance = useCountUp(balance);
  const cats = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of inMonth) if (t.direction === "out") m.set(t.category, (m.get(t.category) ?? 0) + t.amount);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [inMonth]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = inMonth
      .filter((t) => filter === "all" || t.direction === filter)
      .filter((t) => !catFilter || t.category === catFilter)
      .filter((t) => !q || `${t.party} ${t.note} ${t.category}`.toLowerCase().includes(q))
      .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    const g = new Map<string, Txn[]>();
    for (const t of list) g.set(t.date, [...(g.get(t.date) ?? []), t]);
    return [...g.entries()];
  }, [inMonth, filter, query, catFilter]);

  function save(d: Draft) {
    const clean: Txn = { ...d, id: d.id ?? newId(), amount: Math.round(d.amount * 100) / 100, party: d.party.trim(), note: d.note.trim() };
    update((prev) => (d.id ? prev.map((t) => (t.id === d.id ? clean : t)) : [clean, ...prev]));
    setMonth(clean.date.slice(0, 7));
    setDraft(null);
    setToast(d.id ? "Updated" : "Added");
  }

  function remove(id: string) {
    update((prev) => prev.filter((t) => t.id !== id));
    setDraft(null);
    setToast("Deleted");
  }

  if (!ready) return <div className="p-6 text-sm text-zinc-500">Loading…</div>;
  const maxCat = cats[0]?.[1] ?? 1;

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-md flex-col pb-40">
      <header className="sticky top-0 z-10 flex items-center justify-center bg-white/90 px-4 pb-2 pt-[max(1rem,env(safe-area-inset-top))] backdrop-blur dark:bg-zinc-950/90">
        <div className="flex items-center gap-1">
          <button aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))} className="h-10 w-10 rounded-full text-xl active:bg-zinc-200 dark:active:bg-zinc-800">‹</button>
          <h1 className="min-w-36 text-center text-base font-semibold">{monthLabel(month)}</h1>
          <button aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))} className="h-10 w-10 rounded-full text-xl active:bg-zinc-200 dark:active:bg-zinc-800">›</button>
        </div>
      </header>

      {view === "dash" && <div className="pt-3"><Dashboard txns={txns} month={month} opening={startMoney} icon={icon} /></div>}

      {view === "list" && <>
      <section className="px-4 pt-2">
        {(editMode !== null || !addedSet) && (
          <div className="mb-3 rounded-2xl border border-blue-200 bg-blue-50 p-4 dark:border-blue-900 dark:bg-blue-950/40">
            <p className="text-sm font-semibold">{editMode === "balance" ? "Set current balance" : "New money this month"}</p>
            <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              {editMode === "balance"
                ? "Type the real balance you have right now. The app adjusts “New money” so everything matches."
                : `Your salary or any money you add. ${bal.carry ? `${inr(bal.carry)} left from last month is carried over automatically.` : "Leftover from last month is carried over automatically."}`}
            </p>
            <form className="mt-3 flex gap-2" onSubmit={(e) => {
              e.preventDefault();
              const v = parseFloat(openInput);
              if (!isFinite(v) || v < 0) return;
              setOpening(month, editMode === "balance" ? Math.round(((opening[month] ?? 0) + (v - balance)) * 100) / 100 : v);
              setEditMode(null);
              setToast("Saved");
            }}>
              <input inputMode="decimal" value={openInput} onChange={(e) => setOpenInput(e.target.value.replace(/[^\d.]/g, ""))} placeholder={editMode === "balance" ? "₹ balance now" : "₹ e.g. 40000"} className="min-w-0 flex-1 rounded-xl border border-zinc-200 bg-white px-4 py-2.5 text-base outline-none focus:border-blue-600 dark:border-zinc-700 dark:bg-zinc-900" autoFocus />
              <button type="submit" disabled={!(parseFloat(openInput) >= 0)} className="rounded-xl bg-blue-600 px-4 font-semibold text-white disabled:opacity-40">Save</button>
            </form>
            <div className="mt-2 flex gap-4 text-sm">
              {editMode === null && !addedSet && <button onClick={() => { setOpening(month, 0); }} className="font-medium text-blue-700 underline dark:text-blue-300">No new money this month</button>}
              {editMode !== null && <button onClick={() => setEditMode(null)} className="text-zinc-500">Cancel</button>}
            </div>
          </div>
        )}

        <div className="rounded-3xl bg-linear-to-br from-blue-600 to-indigo-600 p-5 text-white shadow-lg shadow-blue-600/20">
          <div className="flex items-start justify-between">
            <p className="text-xs font-medium text-blue-100">Current balance</p>
            <button onClick={() => { setOpenInput(String(balance)); setEditMode("balance"); }} aria-label="Edit current balance" className="-mr-2 -mt-2 rounded-full px-3 py-1.5 text-xs font-semibold text-white active:bg-white/20">✎ Edit</button>
          </div>
          <div className="flex items-center justify-between">
            <p className="text-4xl font-bold tabular-nums">{shownBalance < 0 ? "−" : ""}{inr(Math.abs(shownBalance))}</p>
            <svg width="64" height="64" viewBox="0 0 64 64" className="shrink-0" role="img" aria-label={`Spent ${spentPct.toFixed(0)} percent`}>
              <circle cx="32" cy="32" r="27" fill="none" stroke="rgba(255,255,255,.25)" strokeWidth="6" />
              <circle cx="32" cy="32" r="27" fill="none" stroke="#fff" strokeWidth="6" strokeLinecap="round" strokeDasharray={`${(spentPct / 100) * 169.6} 169.6`} transform="rotate(-90 32 32)" style={{ transition: "stroke-dasharray .6s ease" }} />
              <text x="32" y="36" textAnchor="middle" fontSize="13" fontWeight="700" fill="#fff">{spentPct.toFixed(0)}%</text>
            </svg>
          </div>
          <p className="mt-2 text-xs text-blue-100">Spent {spentPct.toFixed(0)}% of {inr(available)}{perDay ? ` · about ${inr(Math.round(perDay.each))}/day for ${perDay.left} more day${perDay.left > 1 ? "s" : ""}` : ""}</p>
          <div className="mt-4 grid grid-cols-4 gap-1.5 text-center">
            <div className="rounded-xl bg-white/15 px-1 py-2"><span className="block text-[11px] text-blue-100">Carried</span><span className="block text-[13px] font-semibold tabular-nums">{bal.carry < 0 ? "−" : ""}{inr(Math.abs(bal.carry))}</span></div>
            <button onClick={() => { setOpenInput(addedSet ? String(bal.added) : ""); setEditMode("new"); }} className="rounded-xl bg-white/15 px-1 py-2 active:bg-white/25" aria-label="Edit new money this month">
              <span className="block text-[11px] text-blue-100">New ✎</span><span className="block text-[13px] font-semibold tabular-nums">{bal.added < 0 ? "−" : ""}{inr(Math.abs(bal.added))}</span>
            </button>
            <div className="rounded-xl bg-white/15 px-1 py-2"><span className="block text-[11px] text-blue-100">In</span><span className="block text-[13px] font-semibold tabular-nums">+{inr(totals.in)}</span></div>
            <div className="rounded-xl bg-white/15 px-1 py-2"><span className="block text-[11px] text-blue-100">Out</span><span className="block text-[13px] font-semibold tabular-nums">−{inr(totals.out)}</span></div>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-3">
          <button onClick={() => setDraft(blank("in"))} className="rounded-2xl bg-emerald-600 py-3.5 text-base font-semibold text-white active:scale-95">＋ Money in</button>
          <button onClick={() => setDraft(blank("out"))} className="rounded-2xl bg-rose-600 py-3.5 text-base font-semibold text-white active:scale-95">− Money out</button>
        </div>
      </section>

      {cats.length > 0 && (
        <section className="px-4 pt-5">
          <h2 className="mb-2 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Where it went</h2>
          <ul className="space-y-2">
            {cats.slice(0, 5).map(([c, v]) => (
              <li key={c}>
                <div className="flex justify-between text-sm"><span>{icon(c)} {c}</span><span className="tabular-nums">{inr(v)}</span></div>
                <div className="mt-1 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800"><div className="h-full rounded-full bg-blue-600" style={{ width: `${(v / maxCat) * 100}%` }} /></div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="px-4 pt-6">
        <div className="mb-3 flex gap-2">
          {(["all", "in", "out"] as const).map((f) => (
            <button key={f} onClick={() => setFilter(f)} className={`rounded-full px-4 py-1.5 text-sm font-medium ${filter === f ? "bg-blue-600 text-white" : "bg-zinc-100 text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"}`}>{f === "all" ? "All" : f === "in" ? "In" : "Out"}</button>
          ))}
        </div>
        {monthCats.length > 1 && (
          <div className="chips-scroll -mx-4 mb-3 flex gap-2 overflow-x-auto px-4">
            {[null, ...monthCats].map((c) => (
              <button key={c ?? "all"} onClick={() => setCatFilter(c)} className={`flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition active:scale-95 ${catFilter === c ? "border-blue-600 bg-blue-50 font-semibold text-blue-700 dark:bg-blue-950 dark:text-blue-300" : "border-zinc-200 text-zinc-600 dark:border-zinc-800 dark:text-zinc-400"}`}>{c ? <><span>{icon(c)}</span>{c}</> : "All categories"}</button>
            ))}
          </div>
        )}
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search person, note, category" className="mb-4 w-full rounded-xl border border-zinc-200 bg-transparent px-4 py-2.5 text-base outline-none focus:border-blue-600 dark:border-zinc-800" />

        {groups.length === 0 && (
          <p className="py-10 text-center text-sm text-zinc-500">{txns.length === 0 ? "No transactions yet. Tap + to add your first one." : "Nothing here for this month/filter."}</p>
        )}
        {groups.map(([date, items]) => (
          <div key={date} className="mb-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-500">{dayLabel(date)}</h3>
            <ul className="divide-y divide-zinc-100 rounded-2xl border border-zinc-200 dark:divide-zinc-900 dark:border-zinc-800">
              {items.map((t) => (
                <li key={t.id}>
                  <button onClick={() => setDraft(t)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition active:bg-zinc-100 dark:active:bg-zinc-900">
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-xl dark:bg-zinc-800" aria-hidden>{icon(t.category)}</span>
                      <span className="min-w-0">
                        <span className="block truncate text-base font-medium">{t.party || (t.direction === "in" ? "Received" : "Paid")}</span>
                        <span className="block truncate text-xs text-zinc-500">{t.category}{t.note ? ` · ${t.note}` : ""}</span>
                      </span>
                    </span>
                    <span className={`shrink-0 text-base font-semibold tabular-nums ${t.direction === "in" ? "text-emerald-600" : "text-rose-600"}`}>{t.direction === "in" ? "+" : "−"}{inr(t.amount)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
      </>}


      {toast && <div role="status" className="fade-in fixed bottom-40 left-1/2 z-30 -translate-x-1/2 rounded-full bg-zinc-900 px-4 py-2 text-sm text-white dark:bg-zinc-100 dark:text-zinc-900">{toast}</div>}

      <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-zinc-200 bg-white/95 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/95" style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        <div className="mx-auto grid max-w-md grid-cols-3 items-end" role="tablist">
          {(() => {
            const tab = (k: "list" | "dash", ic: string, l: string) => (
              <button key={k} role="tab" aria-selected={view === k} onClick={() => setView(k)} className={`flex flex-col items-center gap-0.5 py-2 text-xs font-semibold ${view === k ? "text-blue-700 dark:text-blue-300" : "text-zinc-500"}`}>
                <span className={`rounded-full px-5 py-1 text-xl transition ${view === k ? "bg-blue-100 dark:bg-blue-950" : ""}`}>{ic}</span>{l}
              </button>
            );
            return [
              tab("list", "🏠", "Home"),
              <button key="add" aria-label="Add transaction" onClick={() => setDraft(blank())} className="mx-auto -mt-7 mb-2 flex h-14 w-14 items-center justify-center rounded-full bg-blue-600 text-3xl text-white shadow-lg shadow-blue-600/30 ring-4 ring-white transition active:scale-90 dark:ring-zinc-950">+</button>,
              tab("dash", "📊", "Dashboard"),
            ];
          })()}
        </div>
      </nav>

      {draft && <Sheet cats={allCats} icon={icon} onAddCategory={addCategory} draft={draft} onSave={save} onDelete={remove} onClose={() => setDraft(null)} />}
    </div>
  );
}

function Sheet({ cats, icon, onAddCategory, draft, onSave, onDelete, onClose }: { cats: string[]; icon: (c: string) => string; onAddCategory: (c: CustomCategory) => void; draft: Draft; onSave: (d: Draft) => void; onDelete: (id: string) => void; onClose: () => void }) {
  const [d, setD] = useState(draft);
  const [amt, setAmt] = useState(draft.amount ? String(draft.amount) : "");
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newIcon, setNewIcon] = useState("");
  const valid = parseFloat(amt) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(d.date);

  const field = "w-full rounded-xl border border-zinc-200 bg-transparent px-4 py-3 text-base outline-none focus:border-blue-600 dark:border-zinc-800";

  return (
    <div className="fade-in fixed inset-0 z-40 flex items-end bg-black/40" onClick={onClose}>
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); if (valid) onSave({ ...d, amount: parseFloat(amt) }); }}
        className="sheet-up mx-auto max-h-[92dvh] w-full max-w-md space-y-3 overflow-y-auto rounded-t-3xl bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] dark:bg-zinc-950"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">{d.id ? "Edit transaction" : "Add transaction"}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="h-9 w-9 rounded-full text-xl active:bg-zinc-200 dark:active:bg-zinc-800">✕</button>
        </div>

        <div className="grid grid-cols-2 gap-2 rounded-xl bg-zinc-100 p-1 dark:bg-zinc-900">
          {(["out", "in"] as const).map((k) => (
            <button type="button" key={k} onClick={() => setD({ ...d, direction: k })} className={`rounded-lg py-2 text-sm font-semibold ${d.direction === k ? (k === "out" ? "bg-rose-600 text-white" : "bg-emerald-600 text-white") : "text-zinc-600 dark:text-zinc-400"}`}>{k === "out" ? "Paid (out)" : "Received (in)"}</button>
          ))}
        </div>

        <label className="block text-sm font-medium">Amount (₹)
          <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" className={field + " mt-1 text-2xl font-semibold"} autoFocus={!d.id} />
        </label>
        <label className="block text-sm font-medium">{d.direction === "out" ? "Paid to" : "Received from"}
          <input value={d.party} onChange={(e) => setD({ ...d, party: e.target.value })} maxLength={60} placeholder="Person or merchant" className={field + " mt-1"} />
        </label>
        <div>
          <p className="text-sm font-medium">Category</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {cats.map((c) => (
              <button type="button" key={c} onClick={() => setD({ ...d, category: c })} aria-pressed={d.category === c} className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm transition active:scale-95 ${d.category === c ? "border-blue-600 bg-blue-50 font-semibold text-blue-700 dark:bg-blue-950 dark:text-blue-300" : "border-zinc-200 dark:border-zinc-800"}`}><span>{icon(c)}</span>{c}</button>
            ))}
            <button type="button" onClick={() => setAdding(!adding)} className="rounded-full border border-dashed border-zinc-300 px-3 py-1.5 text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">＋ New</button>
          </div>
          {adding && (
            <div className="mt-2 flex gap-2">
              <input value={newIcon} onChange={(e) => setNewIcon(e.target.value)} maxLength={4} placeholder="🙂" aria-label="Emoji" className={field + " !w-16 text-center"} />
              <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={24} placeholder="Category name" className={field} />
              <button type="button" disabled={!newName.trim()} onClick={() => { const name = newName.trim(); onAddCategory({ name, icon: newIcon.trim() || "🏷️" }); setD({ ...d, category: name }); setNewName(""); setNewIcon(""); setAdding(false); }} className="rounded-xl bg-blue-600 px-4 font-semibold text-white disabled:opacity-40">Add</button>
            </div>
          )}
        </div>
        <label className="block text-sm font-medium">Date
          <input type="date" value={d.date} max={todayISO()} onChange={(e) => setD({ ...d, date: e.target.value })} className={field + " mt-1"} />
        </label>
        <label className="block text-sm font-medium">Note
          <input value={d.note} onChange={(e) => setD({ ...d, note: e.target.value })} maxLength={200} placeholder="Optional" className={field + " mt-1"} />
        </label>

        <div className="flex gap-3 pt-1">
          {d.id && (
            <button type="button" onClick={() => { if (confirm("Delete this transaction?")) onDelete(d.id!); }} className="rounded-xl border border-rose-300 px-5 py-3 font-semibold text-rose-600 active:bg-rose-50 dark:border-rose-900 dark:active:bg-rose-950">Delete</button>
          )}
          <button type="submit" disabled={!valid} className="flex-1 rounded-xl bg-blue-600 py-3 font-semibold text-white disabled:opacity-40">Save</button>
        </div>
      </form>
    </div>
  );
}
