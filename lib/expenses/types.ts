export type Direction = "in" | "out";

export interface Txn {
  id: string;
  direction: Direction;
  /** Amount in rupees, always positive. */
  amount: number;
  /** Person or merchant on the other side. */
  party: string;
  category: string;
  note: string;
  /** Local date, YYYY-MM-DD. */
  date: string;
}

export const CATEGORIES = [
  "Food",
  "Groceries",
  "Transport",
  "Shopping",
  "Bills",
  "Rent",
  "Entertainment",
  "Health",
  "Friends & Family",
  "Salary",
  "Other",
] as const;

export const CATEGORY_ICONS: Record<string, string> = {
  Food: "🍔",
  Groceries: "🛒",
  Transport: "🚌",
  Shopping: "🛍️",
  Bills: "🧾",
  Rent: "🏠",
  Entertainment: "🎬",
  Health: "💊",
  "Friends & Family": "👨‍👩‍👧",
  Salary: "💰",
  Other: "🏷️",
};

export interface CustomCategory {
  name: string;
  icon: string;
}
