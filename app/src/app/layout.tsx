import type { Metadata } from "next";
import { Space_Grotesk, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-space-grotesk",
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-inter",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-jetbrains-mono",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(
    (process.env.NEXT_PUBLIC_APP_URL || "https://pixelwarden.onrender.com").replace(/\/+$/, "")
  ),
  title: "PixelWarden — Automated Ecommerce Pixel & Tracking QA",
  description:
    "Catch duplicate Meta Pixel events, missing CAPI event_ids, dropped GA4 add_to_cart & begin_checkout hits, and Consent Mode v2 blackouts across Shopify, WooCommerce, Magento, BigCommerce, and headless stores before ad spend burns.",
  verification: {
    google: "RmmMD5Sna62PU4NhAZVIXSK4FkYQhsEi4ts_SZ5qcrk",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${spaceGrotesk.variable} ${inter.variable} ${jetbrainsMono.variable}`}
    >
      <body className="min-h-screen bg-white text-[#0A0A0A] font-sans antialiased">
        {children}
      </body>
    </html>
  );
}
