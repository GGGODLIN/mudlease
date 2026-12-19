import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "MudLease｜清淤任務租約演練",
  description: "颱風過後的清淤派工演練：認領是一張會到期的租約，到期沒完工就自動回到待派，地址電話也跟著從那一隊消失。",
};

export const viewport: Viewport = { themeColor: "#fafaf9" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="zh-Hant-TW" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col bg-stone-50 text-stone-900">
        <header className="border-b border-stone-200 bg-white">
          <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
            <p className="text-base font-bold tracking-tight">
              MudLease <span className="font-normal text-stone-500">清淤任務租約</span>
            </p>
            <div className="flex flex-wrap gap-2 text-xs font-semibold sm:text-sm">
              <span className="rounded-full border border-amber-400 bg-amber-50 px-2.5 py-1 text-amber-900">演練｜虛構資料</span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500 bg-emerald-50 px-2.5 py-1 text-emerald-900">
                <span aria-hidden className="h-2 w-2 rounded-full bg-emerald-500" />LIVE：真實 SQS 與資料庫權限
              </span>
            </div>
          </div>
        </header>
        <main className="flex flex-1 flex-col">{children}</main>
        <footer className="border-t border-stone-200 px-4 py-4 text-center text-xs text-stone-500">
          全部住戶、地址與電話皆為虛構。租約計時用 Amazon SQS，地址電話權限用 AWS Amplify Gen 3 的 Postgres 資料列權限。
        </footer>
      </body>
    </html>
  );
}
