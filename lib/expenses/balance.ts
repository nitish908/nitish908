import type { Txn } from "./types";

export const shiftMonth = (ym: string, by: number) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};

export interface MonthBalance {
  /** Leftover from the previous month (automatic). */
  carry: number;
  /** New money added this month (salary etc., entered by you). */
  added: number;
  inn: number;
  out: number;
  /** carry + added + in − out */
  closing: number;
}

/**
 * Walks month by month from the earliest data to `upto`, so every month starts
 * with last month's closing balance (carry-over) plus the new money added.
 */
export function monthBalances(txns: Txn[], added: Record<string, number>, upto: string): MonthBalance {
  let first = upto;
  const sums = new Map<string, { in: number; out: number }>();
  for (const t of txns) {
    const k = t.date.slice(0, 7);
    if (k > upto) continue;
    if (k < first) first = k;
    const s = sums.get(k) ?? { in: 0, out: 0 };
    if (t.direction === "in") s.in += t.amount;
    else s.out += t.amount;
    sums.set(k, s);
  }
  for (const k of Object.keys(added)) if (k <= upto && k < first) first = k;

  let carry = 0;
  let cur = first;
  for (;;) {
    const s = sums.get(cur) ?? { in: 0, out: 0 };
    const a = added[cur] ?? 0;
    const closing = Math.round((carry + a + s.in - s.out) * 100) / 100;
    if (cur === upto) return { carry, added: a, inn: s.in, out: s.out, closing };
    carry = closing;
    cur = shiftMonth(cur, 1);
  }
}
