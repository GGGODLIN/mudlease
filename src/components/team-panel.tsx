"use client";

import { useState } from "react";
import { secondsLeft, type TeamRole } from "@/client/drill-model";
import type { TeamState } from "./drill-app";
import { ErrorNotice } from "./error-notice";
import { useLanguage } from "./language";

interface TeamPanelProps {
  role: TeamRole;
  team: TeamState;
  ready: boolean;
  highlighted: boolean;
  now: number;
  over: boolean;
  onClaim: () => void;
  onComplete: (report: string) => Promise<boolean | null>;
}

const accents: Record<TeamRole, { ring: string; chip: string; bar: string }> = {
  team_a: { ring: "border-sky-200", chip: "bg-sky-100 text-sky-900", bar: "bg-sky-500" },
  team_b: { ring: "border-violet-200", chip: "bg-violet-100 text-violet-900", bar: "bg-violet-500" },
};

export function TeamPanel({ role, team, ready, highlighted, now, over, onClaim, onComplete }: TeamPanelProps) {
  const [report, setReport] = useState("");
  const { t } = useLanguage();
  const copy = t.team;
  const roleName = t.roles[role];
  const { phase, busy } = team;
  const accent = accents[role];
  const expired = phase.kind === "leased" && phase.lease.expiresAt <= now;
  const holding = phase.kind === "leased" && !expired && !over ? phase : null;
  const contact = holding?.contact ?? null;

  let status: string;
  if (over) status = copy.over;
  else if (!ready) status = copy.notReady;
  else if (busy) status = t.busy[busy];
  else if (expired) status = copy.checking;
  else if (phase.kind === "leased") status = contact ? copy.leased : copy.leasedHidden;
  else if (phase.kind === "lost") status = phase.outcome ? copy.lost(phase.outcome) : copy.checking;
  else if (phase.kind === "completed") status = copy.completed(t.house(phase.lease.taskId), phase.report);
  else if (phase.kind === "empty") {
    status = phase.deferred
      ? copy.emptyDeferred(t.house(phase.deferred.taskId), secondsLeft(phase.deferred.expiresAt, now))
      : copy.empty;
  } else status = copy.idle;

  const total = holding ? Math.max(1, holding.lease.expiresAt - holding.lease.receivedAt) : 1;
  const remaining = holding ? secondsLeft(holding.lease.expiresAt, now) : 0;
  const fraction = holding ? Math.min(1, Math.max(0, (holding.lease.expiresAt - now) / total)) : 0;

  return (
    <section id={`panel-${role}`} data-testid={`panel-${role}`} data-ready={ready ? "true" : "false"} aria-label={copy.panel(roleName)}
      className={`flex scroll-mt-28 flex-col gap-3 rounded-2xl border bg-white p-4 shadow-sm transition ${highlighted ? "border-amber-400 ring-4 ring-amber-300/70" : accent.ring}`}>
      {/* English labels are longer: the badge drops to its own line instead of squeezing the team name. */}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-sm font-bold ${accent.chip}`}>{roleName}</span>
          <span className="text-sm text-stone-600">{copy.subtitle}</span>
        </div>
        {highlighted && <span className="whitespace-nowrap rounded-full bg-amber-500 px-2 py-0.5 text-xs font-bold text-white">{copy.nextHere}</span>}
      </header>

      {holding && (
        <div className="rounded-xl border border-stone-200 bg-stone-50 p-3">
          <div className="flex items-baseline justify-between gap-2">
            <p data-testid="lease-house" className="text-lg font-bold text-stone-900">{t.house(holding.lease.taskId)}</p>
            <p data-testid="lease-countdown" data-expires-at={holding.lease.expiresAt}
              className={`font-mono text-sm font-semibold ${remaining <= 10 ? "text-red-700" : "text-amber-800"}`}>
              {copy.countdown(remaining)}
            </p>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-stone-200" aria-hidden>
            <div className={`h-full rounded-full ${remaining <= 10 ? "bg-red-500" : accent.bar}`} style={{ width: `${fraction * 100}%` }} />
          </div>
          {contact ? (
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-stone-500">{copy.address}</dt>
              <dd data-testid="lease-address" className="font-medium text-stone-900">{t.scenario.address(holding.lease.taskId, contact.address)}</dd>
              <dt className="text-stone-500">{copy.phone}</dt>
              <dd data-testid="lease-phone" className="font-mono text-stone-900">{contact.phone}</dd>
            </dl>
          ) : (
            <p className="mt-3 text-sm text-stone-500">{copy.contactHidden}</p>
          )}
        </div>
      )}

      <p data-testid="team-status" role="status" className="text-sm leading-relaxed text-stone-800">{status}</p>
      {team.failure && <ErrorNotice failure={team.failure} />}

      {holding ? (
        <form className="flex flex-col gap-2" onSubmit={async (event) => {
          event.preventDefault();
          if (!report.trim()) return;
          if (await onComplete(report.trim())) setReport("");
        }}>
          <label className="flex flex-col gap-1 text-sm font-medium text-stone-700">
            {copy.reportLabel}
            <input value={report} onChange={(event) => setReport(event.target.value)} maxLength={200} placeholder={copy.reportPlaceholder}
              className="min-h-11 rounded-lg border border-stone-300 px-3 text-base text-stone-900 focus:border-stone-500 focus:outline-none" />
          </label>
          <button type="submit" disabled={!report.trim() || Boolean(busy)}
            className="min-h-11 rounded-full bg-emerald-700 px-5 font-semibold text-white transition hover:bg-emerald-600 disabled:bg-stone-300 disabled:text-stone-600">
            {copy.complete}
          </button>
        </form>
      ) : (
        <button type="button" data-testid="claim-next" onClick={onClaim} disabled={!ready || over || Boolean(busy)}
          className={`min-h-11 rounded-full px-5 font-semibold transition disabled:bg-stone-300 disabled:text-stone-600 ${highlighted ? "animate-pulse bg-amber-600 text-white hover:bg-amber-500" : "bg-stone-900 text-white hover:bg-stone-700"}`}>
          {copy.claim}
        </button>
      )}
    </section>
  );
}
