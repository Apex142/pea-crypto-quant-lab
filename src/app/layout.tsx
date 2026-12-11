import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PEA Alpha & Crypto Trading Lab — IA & Quant",
  description:
    "Protocole PEA V6.2 High-Octane Lifecycle, Grand-Livre SQLite Partie Double, Phase 0 Backtest & Comité IA Codex CLI.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="fr" className="dark">
      <body className="min-h-screen bg-[#090d16] text-slate-100 antialiased">
        {children}
      </body>
    </html>
  );
}
