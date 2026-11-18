import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

export const metadata: Metadata = {
  title: "QuickPDF — Merge, split, watermark & compress PDFs privately",
  description:
    "Free browser-based PDF tools. Merge, split, watermark, and compress PDF files without uploading them anywhere — everything runs locally in your browser.",
};

export default function SiteLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <>
      <Header />
      <main className="flex-1">{children}</main>
      <Footer />
    </>
  );
}
