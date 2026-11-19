import type { Direction } from "./types";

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

const CUR = /(?:₹|rs\.?|inr)\s*/i;
const NUM = "([\\d,]+(?:\\.\\d{1,2})?)";
// "debited by 250.0", "Sent Rs.250", "credited with INR 250.00"
const AMT_AFTER_VERB = new RegExp(
  "\\b(?:debited|credited|sent|received|paid|withdrawn|spent)\\s+(?:by|with|for|of)?\\s*(?:(?:₹|rs\\.?|inr)\\s*)?" + NUM,
  "i",
);
// "INR 250.00 debited", "Rs.1000 credited"
const AMT_CURRENCY = new RegExp(CUR.source + NUM, "i");

const DEBIT = /\b(debited|debit|sent|paid|withdrawn|spent|payment of)\b/i;
const CREDIT = /\b(credited|credit|received|deposited|refund(?:ed)?)\b/i;
const NOT_A_TXN =
  /\b(otp|one[- ]time|password|pre-?approved|apply now|offer|loan|emi|due on|statement|e-?mandate|failed|declined|unsuccessful|insufficient|reversed? request|expires?)\b|https?:\/\//i;
const BANKISH = /^(a\/?c|acct|account|your|bank|hdfc|sbi|icici|axis|kotak|pnb|canara|idfc|yes bank|paytm)\b/i;

function cleanParty(raw: string): string {
  let s = raw.trim().replace(/^VPA\s+/i, "").replace(/\s+/g, " ");
  if (s.includes("@")) s = s.split("@")[0]; // swiggy@ybl -> swiggy
  s = s.replace(/[^\w .&'-]/g, "").replace(/[.\- ]+$/, "").trim();
  if (s.length < 2 || BANKISH.test(s) || /^\d+$/.test(s)) return "";
  if (s === s.toUpperCase() || s === s.toLowerCase())
    s = s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  return s.slice(0, 60);
}

function extractParty(t: string, dir: Direction): string {
  // ICICI / Axis style: "UPI/P2M/123456789012/SWIGGY"
  const u = /UPI\/(?:P2[AMP]\/)?\d+\/([^\s/]+)/i.exec(t);
  if (u) {
    const p = cleanParty(u[1]);
    if (p) return p;
  }
  const stop = "(?=\\s+(?:on|ref|refno|upi|via|using|from|dated|if|not|call|link|txn|\\(|\\d{1,2}[-/][\\w]{2,})|[.,;]|$)";
  const rx =
    dir === "out"
      ? new RegExp("\\b(?:trf\\s+to|transfer(?:red)?\\s+to|to)\\s+(?:VPA\\s+)?(.{2,45}?)" + stop, "i")
      : new RegExp("\\bfrom\\s+(?:VPA\\s+)?(.{2,45}?)" + stop, "i");
  const m = rx.exec(t);
  return m ? cleanParty(m[1]) : "";
}

/**
 * Best-effort parse of a UPI / GPay / bank SMS, e.g.
 *   "Sent Rs.250.00 From HDFC Bank A/C *1234 To SWIGGY On 18/11/26"
 *   "Rs.500.00 credited to A/c XX1234 on 18-11-26 from VPA amit@ybl (UPI 123)"
 *   "Dear UPI user A/C X1234 debited by 250.0 on date 18Nov26 trf to RAVI Refno 1"
 *   "INR 250.00 debited from A/c XX1234 ... UPI/P2M/123/SWIGGY"
 * Returns null when it doesn't look like a completed money movement.
 */
export function parseMessage(text: string): ParsedMessage | null {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t || NOT_A_TXN.test(t)) return null;

  const am = AMT_AFTER_VERB.exec(t) ?? AMT_CURRENCY.exec(t);
  if (!am) return null;
  const amount = parseFloat(am[1].replace(/,/g, ""));
  if (!isFinite(amount) || amount <= 0) return null;

  const d = t.search(DEBIT);
  const c = t.search(CREDIT);
  if (d < 0 && c < 0) return null;
  const direction: Direction = c < 0 || (d >= 0 && d < c) ? "out" : "in";
  return { direction, amount, party: extractParty(t, direction) };
}

/** Stricter check for SMS found in the inbox: must look like a UPI/GPay alert. */
export function parseBankSms(body: string): ParsedMessage | null {
  const looksUpi =
    /\bUPI\b|\bVPA\b|gpay|google ?pay|@[a-z]{2,}/i.test(body) ||
    /\bsent\b.+\bfrom\b.+\b(?:a\/?c|account)\b.+\bto\b/i.test(body); // HDFC: "Sent Rs.X From ... A/C ... To NAME"
  if (!looksUpi) return null;
  return parseMessage(body);
}

const RULES: [string, RegExp][] = [
  ["Food", /swiggy|zomato|restaurant|cafe|pizza|domino|kfc|mcdonald|burger|bakery|chai|tea|dhaba|biryani|hotel|food|eats|starbucks|barista/i],
  ["Groceries", /zepto|blinkit|bigbasket|instamart|dmart|grocer|kirana|mart\b|supermarket|vegetable|milk|dairy|fresh/i],
  ["Transport", /uber|\bola\b|rapido|metro|irctc|redbus|petrol|fuel|bpcl|hpcl|iocl|indian ?oil|fastag|parking|cab\b|auto\b|railway|makemytrip|ixigo/i],
  ["Shopping", /amazon|flipkart|myntra|ajio|meesho|nykaa|store|mall|retail|fashion|decathlon/i],
  ["Bills", /airtel|jio|vodafone|\bvi\b|bsnl|electric|bescom|water|gas\b|broadband|recharge|insurance|bill|dth|tata ?(play|sky)|lic\b/i],
  ["Entertainment", /netflix|spotify|hotstar|prime|bookmyshow|pvr|inox|youtube|movie|game|dream11/i],
  ["Health", /pharm|apollo|medplus|hospital|clinic|doctor|\blab\b|1mg|medical|dental/i],
  ["Rent", /\brent\b|landlord/i],
];

export function guessCategory(party: string, direction: Direction, body = ""): string {
  if (direction === "in") return /salary|payroll/i.test(party + " " + body) ? "Salary" : "Other";
  for (const [cat, rx] of RULES) if (rx.test(party)) return cat;
  return "Other";
}
