"use client";

import type { Failure } from "@/client/drill-api";
import { errorMessage } from "@/client/i18n";
import { useLanguage } from "./language";

export function ErrorNotice({ failure, title }: { failure: Failure; title?: string }) {
  const { t } = useLanguage();
  return (
    <div role="alert" data-testid="panel-error" className="rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-sm text-red-900">
      <p className="font-semibold">{title ?? t.error.title}{t.colon}{errorMessage(t, failure)}</p>
      <p data-testid="failure-meta" className="mt-1 break-all font-mono text-xs text-red-800">{t.error.meta(failure)}</p>
    </div>
  );
}
