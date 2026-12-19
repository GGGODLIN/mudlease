"use client";

import { useLanguage } from "./language";

export function Hero() {
  const { t } = useLanguage();
  const { intro } = t;
  return (
    <section className="grid gap-8 lg:grid-cols-[1.15fr_1fr] lg:items-center">
      <div>
        <p className="text-sm font-semibold tracking-wide text-amber-700">{intro.eyebrow}</p>
        <h1 className="mt-2 text-4xl font-bold leading-tight tracking-tight text-stone-900 sm:text-5xl">
          {intro.headline[0]}<br />{intro.headline[1]}
        </h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-stone-700">{intro.pitch}</p>
      </div>
      <ol className="flex flex-col gap-3 rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
        <li className="text-sm font-semibold text-stone-500">{intro.previewTitle}</li>
        {intro.preview.map((item, index) => (
          <li key={index} className="flex gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-500 text-sm font-bold text-white">{index + 1}</span>
            <p className="text-stone-800"><span className="font-semibold">{item.title}</span>{t.colon}{item.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function Mechanics() {
  const { t } = useLanguage();
  return (
    <section className="grid gap-3 sm:grid-cols-3" aria-label={t.intro.mechanicsLabel}>
      {t.intro.mechanics.map((item, index) => (
        <div key={index} className="rounded-2xl border border-stone-200 bg-white p-4">
          <h2 className="font-semibold text-stone-900">{item.title}</h2>
          <p className="mt-1 text-sm leading-relaxed text-stone-600">{item.body}</p>
        </div>
      ))}
    </section>
  );
}
