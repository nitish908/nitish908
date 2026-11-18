import type { Direction, Txn } from "./types";

export const newId = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const todayISO = () => toISO(new Date());

export function toISO(d: Date) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

export interface ParsedMessage {
  direction: Direction;
  amount: number;
  party: string;
}

const AMOUNT = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i;

/**
 * Best-effort parse of a pasted GPay / UPI / bank-SMS message, e.g.
 *   "Paid ₹250 to Swiggy"            "You paid ₹1,200.50 to Ravi"
 *   "Received ₹500 from Amit"        "Rs 300 debited ... to VPA x@okaxis"
 *   "Rs.1000 credited ... from VPA y@ybl"
 * Returns null when no amount/direction can be found.
 */
export function parseMessage(text: string): ParsedMessage | null {
  const t = text.replace(/\s+/g, " ").trim();
  const am = AMOUNT.exec(t);
  if (!am) return null;
  const amount = parseFloat(am[1].replace(/,/g, ""));
  if (!isFinite(amount) || amount <= 0) return null;

  const out = /\b(paid|sent|debited|debit|spent|payment of)\b/i.test(t);
  const inn = /\b(received|credited|credit|got|refund)\b/i.test(t);
  let direction: Direction | null = null;
  if (out && !inn) direction = "out";
  else if (inn && !out) direction = "in";
  else if (out && inn) {
    direction = t.search(/\b(received|credited)\b/i) < t.search(/\b(paid|sent|debited)\b/i) ? "in" : "out";
  }
  if (!direction) return null;

  const rx = direction === "out" ? /\bto\s+(?:VPA\s+)?([^.,;]+?)(?:\s+(?:on|via|using|ref|upi|from|\d{1,2}[-/])|[.,;]|$)/i
    : /\bfrom\s+(?:VPA\s+)?([^.,;]+?)(?:\s+(?:on|via|using|ref|upi|to|\d{1,2}[-/])|[.,;]|$)/i;
  const pm = rx.exec(t.slice(am.index + am[0].length)) ?? rx.exec(t);
  const party = (pm?.[1] ?? "").trim().slice(0, 60);
  return { direction, amount, party };
}

const csvCell = (s: string) =>
  /^[=+\-@\t\r]/.test(s) || /[",\n]/.test(s)
    ? `"${(/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`
    : s;

export function toCSV(txns: Txn[]): string {
  const head = "date,direction,amount,party,category,note";
  const rows = [...txns]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((t) =>
      [t.date, t.direction, String(t.amount), csvCell(t.party), csvCell(t.category), csvCell(t.note)].join(","),
    );
  return [head, ...rows].join("\n");
}

function splitCSVLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** Parses the CSV produced by toCSV (header: date,direction,amount,party,category,note). */
export function fromCSV(text: string): Txn[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = splitCSVLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idx = (n: string) => head.indexOf(n);
  const [d, di, a, p, c, n] = ["date", "direction", "amount", "party", "category", "note"].map(idx);
  if (d < 0 || di < 0 || a < 0) throw new Error("CSV needs date, direction and amount columns");
  const res: Txn[] = [];
  for (const line of lines.slice(1)) {
    const f = splitCSVLine(line);
    const amount = Math.abs(parseFloat(f[a]));
    const dir = f[di]?.trim().toLowerCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f[d]?.trim() ?? "") || !isFinite(amount) || amount <= 0) continue;
    if (dir !== "in" && dir !== "out") continue;
    res.push({
      id: newId(),
      date: f[d].trim(),
      direction: dir,
      amount,
      party: (p >= 0 ? f[p] : "")?.trim().slice(0, 60) ?? "",
      category: (c >= 0 ? f[c] : "")?.trim() || "Other",
      note: (n >= 0 ? f[n] : "")?.trim().slice(0, 200) ?? "",
    });
  }
  return res;
}
