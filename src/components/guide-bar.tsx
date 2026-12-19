"use client";

import type { GuideStep } from "@/client/drill-model";
import { useLanguage } from "./language";

export function GuideBar({ step }: { step: GuideStep }) {
  const { t } = useLanguage();
  const done = step.target === null;
  const { title, detail } = t.guide.steps[step.kind](step.seconds);
  return (
    <div data-testid="guide-bar" className="sticky top-0 z-20 -mx-3 border-y border-amber-300 bg-amber-50/95 px-3 py-2 shadow-sm backdrop-blur sm:mx-0 sm:rounded-2xl sm:border sm:px-4 sm:py-3">
      <div className="flex items-start gap-3">
        <span className={`mt-0.5 shrink-0 rounded-full px-2.5 py-1 text-xs font-bold text-white ${done ? "bg-emerald-600" : "bg-amber-600"}`}>
          {done ? t.guide.done : t.guide.step(step.index, step.total)}
        </span>
        <div className="min-w-0 flex-1">
          <p data-testid="next-step" className="font-semibold leading-snug text-stone-900">
            {done ? title : t.guide.next(title)}
          </p>
          {/* Phones keep only the action so the sticky bar does not cover the panels. */}
          <p className="mt-0.5 hidden text-sm leading-snug text-stone-700 sm:block">{detail}</p>
        </div>
        {step.target && (
          <a href={`#panel-${step.target}`}
            className="flex min-h-10 shrink-0 items-center rounded-full border border-amber-400 bg-white px-3 text-sm font-semibold text-amber-800 lg:hidden">
            {t.guide.view(t.roles[step.target])}
          </a>
        )}
      </div>
      <ol className="mt-2 flex gap-1.5" aria-label={t.guide.progress}>
        {Array.from({ length: step.total }, (_, index) => (
          <li key={index} className={`h-1.5 flex-1 rounded-full ${index < step.index - (done ? 0 : 1) ? "bg-amber-500" : index === step.index - 1 ? "bg-amber-300" : "bg-amber-100"}`} />
        ))}
      </ol>
    </div>
  );
}
