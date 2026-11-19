import { Capacitor, registerPlugin } from "@capacitor/core";
import { guessCategory, newId, parseBankSms, toISO } from "./parse";
import type { Txn } from "./types";

interface RawSms { id: string; address: string; body: string; date: number }
type Perm = { sms: "granted" | "denied" | "prompt" | "prompt-with-rationale" };

const Native = registerPlugin<{
  read(o: { since: number; limit: number }): Promise<{ messages: RawSms[] }>;
  checkPermissions(): Promise<Perm>;
  requestPermissions(): Promise<Perm>;
  openSettings(): Promise<void>;
  getSharedText(): Promise<{ text: string }>;
}>("SmsReader");

const META = "gpay-tracker:sms:v1";
const DAY = 86_400_000;

/** True only inside the installed Android app (not the browser). */
export const smsSupported = () => {
  try { return Capacitor.isNativePlatform(); } catch { return false; }
};

export async function smsPermission(): Promise<"granted" | "denied" | "prompt"> {
  const r = await Native.checkPermissions();
  return r.sms === "granted" ? "granted" : r.sms === "denied" ? "denied" : "prompt";
}

export async function askSmsPermission(): Promise<boolean> {
  return (await Native.requestPermissions()).sms === "granted";
}

interface Meta { last: number; seen: string[] }
const loadMeta = (): Meta => {
  try { return JSON.parse(localStorage.getItem(META) ?? "") as Meta; } catch { return { last: 0, seen: [] }; }
};
const saveMeta = (m: Meta) => {
  try { localStorage.setItem(META, JSON.stringify({ last: m.last, seen: m.seen.slice(-6000) })); } catch { /* ignore */ }
};

/**
 * Reads new inbox messages and returns the transactions they describe.
 * `existing` is used to avoid duplicates (same SMS, or the same payment
 * announced by two SMS within 10 minutes). `rescanDays` ignores the
 * "already processed" memory and re-reads that far back.
 */
export async function syncFromSms(existing: Txn[], rescanDays?: number): Promise<Txn[]> {
  const meta = loadMeta();
  const now = Date.now();
  const since = rescanDays ? now - rescanDays * DAY : meta.last ? meta.last - DAY : now - 90 * DAY;
  const seen = new Set(rescanDays ? [] : meta.seen);
  for (const t of existing) if (t.sms) seen.add(t.sms);

  const { messages } = await Native.read({ since, limit: 4000 });
  const sorted = [...messages].sort((a, b) => a.date - b.date);

  const pool = existing.filter((t) => t.ts);
  const added: Txn[] = [];
  let last = meta.last;
  for (const m of sorted) {
    last = Math.max(last, m.date);
    const key = String(m.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const p = parseBankSms(m.body ?? "");
    if (!p) continue;
    const dup = [...pool, ...added].some(
      (t) => t.direction === p.direction && t.amount === p.amount && Math.abs((t.ts ?? 0) - m.date) < 10 * 60_000,
    );
    if (dup) continue;
    added.push({
      id: newId(),
      direction: p.direction,
      amount: p.amount,
      party: p.party,
      category: guessCategory(p.party, p.direction, m.body),
      note: "",
      date: toISO(new Date(m.date)),
      sms: key,
      ts: m.date,
    });
  }
  saveMeta({ last, seen: [...seen] });
  return added;
}

export const openAppSettings = () => Native.openSettings();
export async function takeSharedText(): Promise<string> {
  return (await Native.getSharedText()).text;
}
