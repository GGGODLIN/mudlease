"use client";

import { createContext, use, useEffect, useState, type ReactNode } from "react";
import { copy, htmlLang, type Copy, type Lang } from "@/client/i18n";

interface LanguageValue { lang: Lang; t: Copy; toggle: () => void }

const LanguageContext = createContext<LanguageValue>({ lang: "en", t: copy.en, toggle: () => {} });

// The choice lives only in this state: never stored, never sent, never read from the browser's language.
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>("en");
  useEffect(() => {
    document.documentElement.lang = htmlLang[lang];
    document.title = copy[lang].meta.title;
  }, [lang]);
  const value: LanguageValue = { lang, t: copy[lang], toggle: () => setLang((current) => current === "en" ? "zh" : "en") };
  return <LanguageContext value={value}>{children}</LanguageContext>;
}

export function useLanguage(): LanguageValue {
  return use(LanguageContext);
}

function LanguageToggle() {
  const { lang, t, toggle } = useLanguage();
  return (
    <button type="button" data-testid="language-toggle" lang={htmlLang[lang === "en" ? "zh" : "en"]} onClick={toggle}
      className="min-h-10 shrink-0 rounded-full border border-stone-300 bg-white px-4 text-sm font-semibold text-stone-800 transition hover:border-stone-500 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-amber-500">
      {t.switchTo}
    </button>
  );
}

export function SiteHeader() {
  const { t } = useLanguage();
  return (
    <header className="border-b border-stone-200 bg-white">
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
        <p className="min-w-0 flex-1 text-base font-bold tracking-tight">
          MudLease <span className="font-normal text-stone-500">{t.brand}</span>
        </p>
        {/* On phones the badges take their own row under the brand and the toggle. */}
        <div className="order-last flex w-full flex-wrap gap-2 text-xs font-semibold sm:order-none sm:w-auto sm:text-sm">
          <span className="rounded-full border border-amber-400 bg-amber-50 px-2.5 py-1 text-amber-900">{t.badges.drill}</span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500 bg-emerald-50 px-2.5 py-1 text-emerald-900">
            <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />{t.badges.live}
          </span>
        </div>
        <LanguageToggle />
      </div>
    </header>
  );
}

export function SiteFooter() {
  const { t } = useLanguage();
  return <footer className="border-t border-stone-200 px-4 py-4 text-center text-xs text-stone-500">{t.footer}</footer>;
}
