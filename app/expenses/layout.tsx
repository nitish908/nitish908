import type { Metadata, Viewport } from "next";

export const metadata: Metadata = {
  title: "GPay Tracker — my money in & out",
  description: "Private personal tracker for GPay money in and out. Data stays on this device.",
  manifest: "/expenses.webmanifest",
  appleWebApp: { capable: true, title: "GPay Tracker", statusBarStyle: "default" },
  icons: { apple: "/expenses-icon-192.png" },
};

export const viewport: Viewport = {
  themeColor: "#2563eb",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function ExpensesLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
