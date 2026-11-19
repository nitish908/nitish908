"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOpening, useTxns } from "@/lib/expenses/store";
import { monthBalances } from "@/lib/expenses/balance";
import { CATEGORIES, type Direction, type Txn } from "@/lib/expenses/types";
import Dashboard from "./Dashboard";
import { guessCategory, newId, parseMessage, todayISO, toISO } from "@/lib/expenses/parse";
import { askSmsPermission, openAppSettings, smsPermission, smsSupported, syncFromSms, takeSharedText } from "@/lib/expenses/sms";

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

type Draft = Omit<Txn, "id"> & { id?: string };
const blank = (direction: Direction = "out"): Draft => ({ direction, amount: 0, party: "", category: "Other", note: "", date: todayISO() });

export default function ExpenseApp() {
  const { txns, ready, update } = useTxns();
  const { opening, setOpening } = useOpening();
  const [editMode, setEditMode] = useState<null | "new" | "balance">(null);
  const [openInput, setOpenInput] = useState("");
  const [month, setMonth] = useState(() => todayISO().slice(0, 7));
  const [filter, setFilter] = useState<"all" | Direction>("all");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [menu, setMenu] = useState(false);
  const [view, setView] = useState<"list" | "dash">("list");
  const [toast, setToast] = useState("");
  const [sms, setSms] = useState<"na" | "prompt" | "denied" | "on">("na");
  const txnsRef = useRef<Txn[]>([]);
  const busy = useRef(false);
  useEffect(() => { txnsRef.current = txns; }, [txns]);

  const scan = useCallback(async (opts?: { rescanDays?: number; quiet?: boolean }) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const added = await syncFromSms(txnsRef.current, opts?.rescanDays);
      if (added.length) {
        update((prev) => [...added, ...prev]);
        setToast(`Added ${added.length} from messages`);
      } else if (!opts?.quiet) setToast("No new payment messages");
    } catch {
      setToast("Couldn't read messages");
    } finally {
      busy.current = false;
    }
  }, [update]);

  // Text shared in from another app (long-press an SMS -> Share -> GPay Tracker).
  const openShared = useCallback((text: string) => {
    const p = parseMessage(text);
    if (!p) { setToast("Couldn't find a payment in that message"); setDraft({ ...blank() }); return; }
    setDraft({ ...blank(), direction: p.direction, amount: p.amount, party: p.party, category: guessCategory(p.party, p.direction, text), note: "" });
  }, []);

  // Native app only: check SMS permission, scan on open and whenever the app comes back to the front
  // (that also picks up the permission right after you grant it in Settings).
  useEffect(() => {
    if (!ready || !smsSupported()) return;
    let off = false;
    const refresh = async () => {
      const p = await smsPermission().catch(() => "denied" as const);
      if (off) return;
      if (p === "granted") { setSms("on"); await scan({ quiet: true }); }
      else setSms(p === "denied" ? "denied" : "prompt");
      const shared = await takeSharedText().catch(() => "");
      if (!off && shared) openShared(shared);
    };
    void refresh();
    const onVis = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("gpaysharedtext", onVis);
    return () => { off = true; document.removeEventListener("visibilitychange", onVis); window.removeEventListener("gpaysharedtext", onVis); };
  }, [ready, scan, openShared]);

  async function enableSms() {
    const ok = await askSmsPermission().catch(() => false);
    setSms(ok ? "on" : "denied");
    if (ok) await scan();
  }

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

  const cats = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of inMonth) if (t.direction === "out") m.set(t.category, (m.get(t.category) ?? 0) + t.amount);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [inMonth]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = inMonth
      .filter((t) => filter === "all" || t.direction === filter)
      .filter((t) => !q || `${t.party} ${t.note} ${t.category}`.toLowerCase().includes(q))
      .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    const g = new Map<string, Txn[]>();
    for (const t of list) g.set(t.date, [...(g.get(t.date) ?? []), t]);
    return [...g.entries()];
  }, [inMonth, filter, query]);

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
    <div className="mx-auto flex min-h-dvh w-full max-w-md flex-col pb-28">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-white/90 px-4 pb-2 pt-[max(1rem,env(safe-area-inset-top))] backdrop-blur dark:bg-zinc-950/90">
        <div className="flex items-center gap-1">
          <button aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))} className="h-10 w-10 rounded-full text-xl active:bg-zinc-200 dark:active:bg-zinc-800">‹</button>
          <h1 className="min-w-36 text-center text-base font-semibold">{monthLabel(month)}</h1>
          <button aria-label="Next month" onClick={() => setMonth(shiftMonth(month, 1))} className="h-10 w-10 rounded-full text-xl active:bg-zinc-200 dark:active:bg-zinc-800">›</button>
        </div>
        <div className="relative">
          <button aria-label="Menu" onClick={() => setMenu(!menu)} className="h-10 w-10 rounded-full text-xl active:bg-zinc-200 dark:active:bg-zinc-800">⋯</button>
          {menu && (
            <div className="absolute right-0 top-11 w-56 overflow-hidden rounded-xl border border-zinc-200 bg-white text-sm shadow-lg dark:border-zinc-800 dark:bg-zinc-900">
              {sms === "on" ? (
                <>
                  <button onClick={() => { setMenu(false); void scan(); }} className="block w-full px-4 py-3 text-left active:bg-zinc-100 dark:active:bg-zinc-800">Check messages now</button>
                  <button onClick={() => { setMenu(false); void scan({ rescanDays: 180 }); }} className="block w-full px-4 py-3 text-left active:bg-zinc-100 dark:active:bg-zinc-800">Re-read last 6 months</button>
                </>
              ) : (
                <p className="px-4 py-3 text-zinc-500">{smsSupported() ? "Allow SMS access to auto-add payments." : "Auto-reading works in the Android app."}</p>
              )}
            </div>
          )}
        </div>
      </header>

      <div className="mx-4 mt-1 grid grid-cols-2 gap-1 rounded-xl bg-zinc-100 p-1 dark:bg-zinc-900" role="tablist">
        {([["list", "Transactions"], ["dash", "Dashboard"]] as const).map(([k, l]) => (
          <button key={k} role="tab" aria-selected={view === k} onClick={() => setView(k)} className={`rounded-lg py-2 text-sm font-semibold ${view === k ? "bg-white shadow-sm dark:bg-zinc-800" : "text-zinc-600 dark:text-zinc-400"}`}>{l}</button>
        ))}
      </div>

      {sms === "prompt" || sms === "denied" ? (
        <div className="mx-4 mt-3 rounded-2xl border border-blue-200 bg-blue-50 p-4 text-sm dark:border-blue-900 dark:bg-blue-950/40">
          <p className="font-semibold">Add payments automatically</p>
          <p className="mt-1 text-zinc-600 dark:text-zinc-400">Let the app read your bank&apos;s UPI SMS (debit / credit alerts). Messages stay on this phone.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {sms === "prompt" && <button onClick={enableSms} className="rounded-xl bg-blue-600 px-4 py-2 font-semibold text-white active:scale-95">Allow SMS access</button>}
            <button onClick={() => void openAppSettings()} className={`rounded-xl px-4 py-2 font-semibold active:scale-95 ${sms === "denied" ? "bg-blue-600 text-white" : "border border-blue-300 text-blue-700 dark:border-blue-800 dark:text-blue-300"}`}>Open app settings</button>
          </div>
          {sms === "denied" && (
            <ol className="mt-3 list-decimal space-y-1 pl-5 text-xs text-zinc-600 dark:text-zinc-400">
              <li>In app settings, tap <b>Permissions → SMS</b> and try <b>Allow</b>. If it says &quot;Restricted setting&quot;, tap OK.</li>
              <li>Go back, tap the <b>⋮</b> (top right) → <b>Allow restricted settings</b> and confirm.</li>
              <li>Now <b>Permissions → SMS → Allow</b>, then come back here.</li>
            </ol>
          )}
          <p className="mt-3 text-xs text-zinc-500">No luck? You can still add a payment in two taps: open the bank SMS, long-press it, <b>Share</b> → <b>GPay Tracker</b>.</p>
        </div>
      ) : null}

      {view === "dash" && <div className="pt-3"><Dashboard txns={txns} month={month} opening={startMoney} /></div>}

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

        <div className="rounded-3xl bg-blue-600 p-5 text-white">
          <div className="flex items-start justify-between">
            <p className="text-xs font-medium text-blue-100">Current balance</p>
            <button onClick={() => { setOpenInput(String(balance)); setEditMode("balance"); }} aria-label="Edit current balance" className="-mr-2 -mt-2 rounded-full px-3 py-1.5 text-xs font-semibold text-white active:bg-white/20">✎ Edit</button>
          </div>
          <p className="text-4xl font-bold tabular-nums">{balance < 0 ? "−" : ""}{inr(Math.abs(balance))}</p>
          <div className="mt-3 h-1.5 rounded-full bg-blue-400/50"><div className="h-full rounded-full bg-white" style={{ width: `${spentPct}%` }} /></div>
          <p className="mt-1.5 text-xs text-blue-100">Spent {spentPct.toFixed(0)}% of {inr(available)}{perDay ? ` · about ${inr(Math.round(perDay.each))}/day for ${perDay.left} more day${perDay.left > 1 ? "s" : ""}` : ""}</p>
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
                <div className="flex justify-between text-sm"><span>{c}</span><span className="tabular-nums">{inr(v)}</span></div>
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
                  <button onClick={() => setDraft(t)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-zinc-100 dark:active:bg-zinc-900">
                    <span className="min-w-0">
                      <span className="block truncate text-base font-medium">{t.party || (t.direction === "in" ? "Received" : "Paid")}</span>
                      <span className="block truncate text-xs text-zinc-500">{t.category}{t.note ? ` · ${t.note}` : ""}</span>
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

      <button aria-label="Add transaction" onClick={() => setDraft(blank())} className="fixed bottom-[max(1.5rem,env(safe-area-inset-bottom))] right-5 z-20 h-14 w-14 rounded-full bg-blue-600 text-3xl text-white shadow-lg active:scale-95">+</button>

      {toast && <div role="status" className="fixed bottom-24 left-1/2 z-30 -translate-x-1/2 rounded-full bg-zinc-900 px-4 py-2 text-sm text-white dark:bg-zinc-100 dark:text-zinc-900">{toast}</div>}

      {draft && <Sheet draft={draft} onSave={save} onDelete={remove} onClose={() => setDraft(null)} />}
    </div>
  );
}

function Sheet({ draft, onSave, onDelete, onClose }: { draft: Draft; onSave: (d: Draft) => void; onDelete: (id: string) => void; onClose: () => void }) {
  const [d, setD] = useState(draft);
  const [amt, setAmt] = useState(draft.amount ? String(draft.amount) : "");
  const [paste, setPaste] = useState("");
  const [hint, setHint] = useState("");
  const valid = parseFloat(amt) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(d.date);

  function applyPaste(text: string) {
    setPaste(text);
    if (!text.trim()) return setHint("");
    const p = parseMessage(text);
    if (!p) return setHint("Couldn't find an amount and paid/received in that text.");
    setAmt(String(p.amount));
    setD((x) => ({ ...x, direction: p.direction, party: p.party || x.party }));
    setHint(`Filled: ${p.direction === "in" ? "received" : "paid"} ${inr(p.amount)}${p.party ? ` · ${p.party}` : ""}`);
  }

  const field = "w-full rounded-xl border border-zinc-200 bg-transparent px-4 py-3 text-base outline-none focus:border-blue-600 dark:border-zinc-800";

  return (
    <div className="fixed inset-0 z-40 flex items-end bg-black/40" onClick={onClose}>
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); if (valid) onSave({ ...d, amount: parseFloat(amt) }); }}
        className="mx-auto max-h-[92dvh] w-full max-w-md space-y-3 overflow-y-auto rounded-t-3xl bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] dark:bg-zinc-950"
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

        {!d.id && (
          <div>
            <textarea value={paste} onChange={(e) => applyPaste(e.target.value)} rows={2} placeholder="Paste a GPay / bank SMS to auto-fill (optional)" className={field + " resize-none text-sm"} />
            {hint && <p className="mt-1 text-xs text-zinc-500">{hint}</p>}
          </div>
        )}

        <label className="block text-sm font-medium">Amount (₹)
          <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" className={field + " mt-1 text-2xl font-semibold"} autoFocus={!d.id} />
        </label>
        <label className="block text-sm font-medium">{d.direction === "out" ? "Paid to" : "Received from"}
          <input value={d.party} onChange={(e) => setD({ ...d, party: e.target.value })} maxLength={60} placeholder="Person or merchant" className={field + " mt-1"} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm font-medium">Category
            <select value={d.category} onChange={(e) => setD({ ...d, category: e.target.value })} className={field + " mt-1"}>
              {[...new Set([...CATEGORIES, d.category])].map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
          <label className="block text-sm font-medium">Date
            <input type="date" value={d.date} max={todayISO()} onChange={(e) => setD({ ...d, date: e.target.value })} className={field + " mt-1"} />
          </label>
        </div>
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
