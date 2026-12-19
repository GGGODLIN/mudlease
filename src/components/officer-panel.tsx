"use client";

import { boardKey, disputedNeed, secondsLeft, timeOfDay, type BoardKey, type BoardRow, type TeamRole } from "@/client/drill-model";
import type { Copy } from "@/client/i18n";
import type { OfficerState } from "./drill-app";
import { ErrorNotice } from "./error-notice";
import { useLanguage } from "./language";

interface OfficerPanelProps {
  state: OfficerState;
  ready: boolean;
  now: number;
  over: boolean;
  teamOf: Record<string, TeamRole>;
  completedBy: Record<string, TeamRole>;
  onRefresh: () => void;
  onReturn: (taskId: string) => void;
  onAdopt: (householdId: string, sourceId: string) => void;
}

const chips: Record<BoardKey, string> = {
  pending: "bg-stone-200 text-stone-800",
  leased: "bg-amber-100 text-amber-900",
  completed: "bg-emerald-100 text-emerald-900",
  referred: "bg-red-100 text-red-900",
  review: "bg-orange-200 text-orange-950",
};

function holderOf(t: Copy, row: BoardRow, teamOf: Record<string, TeamRole>, completedBy: Record<string, TeamRole>): string {
  if (row.state === "leased") return teamOf[row.teamId] ? t.roles[teamOf[row.teamId]] : t.officer.otherAccount;
  if (row.state === "completed" && completedBy[row.id]) return t.roles[completedBy[row.id]];
  return "—";
}

// The need is either the disputed marker or the text of one statement, so it translates through that statement's IDs.
function needText(t: Copy, row: BoardRow): string {
  if (row.needDescription === null) return "—";
  if (row.needDescription === disputedNeed) return t.officer.unconfirmed;
  const source = row.statements.find((statement) => statement.original_text === row.needDescription);
  return source ? t.scenario.statement(row.householdId, source.source_id, row.needDescription) : row.needDescription;
}

export function OfficerPanel({ state, ready, now, over, teamOf, completedBy, onRefresh, onReturn, onAdopt }: OfficerPanelProps) {
  const { t } = useLanguage();
  const copy = t.officer;
  const busy = Boolean(state.acting);
  return (
    <section id="panel-officer" data-testid="panel-officer" data-ready={ready ? "true" : "false"} aria-label={copy.panel}
      className="flex scroll-mt-28 flex-col gap-3 rounded-2xl border border-emerald-200 bg-white p-4 shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-sm font-bold text-emerald-900">{t.roles.officer}</span>
          <span className="text-sm text-stone-600">{copy.subtitle}</span>
          {state.refreshing && <span role="status" className="text-xs text-stone-500">{copy.updating}</span>}
        </div>
        <button type="button" onClick={onRefresh} disabled={!ready || busy || over}
          className="min-h-11 rounded-full border border-stone-300 px-4 text-sm font-semibold text-stone-800 transition hover:border-stone-500 disabled:opacity-50">
          {copy.refresh}
        </button>
      </header>
      <p className="text-sm leading-relaxed text-stone-600">
        {copy.intro}
      </p>
      {state.acting && <p role="status" className="text-sm text-stone-700">{t.acting[state.acting]}</p>}
      {state.failure && <ErrorNotice failure={state.failure} />}
      {!ready && !over && <p className="text-sm text-stone-500">{copy.notReady}</p>}
      <ul className="flex flex-col gap-3">
        {(state.rows ?? []).map((row) => {
          const key = boardKey(row);
          const disputed = row.needDescription === disputedNeed;
          const house = t.house(row.id);
          return (
            <li key={row.id} data-testid="board-row" data-task={row.id} data-state={key} className="rounded-xl border border-stone-200 p-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-base font-bold text-stone-900">{house}</h3>
                <span data-testid="board-state" className={`rounded-full px-2.5 py-0.5 text-right text-sm font-semibold ${chips[key]}`}>{copy.states[key]}</span>
              </div>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-stone-500">{copy.holder}</dt>
                <dd data-testid="board-holder" className="text-stone-900">{holderOf(t, row, teamOf, completedBy)}</dd>
                {row.state === "leased" && (
                  <>
                    <dt className="text-stone-500">{copy.lease}</dt>
                    <dd data-testid="board-expiry" data-expires-at={row.expiresAt} className="text-stone-900">
                      {copy.expiry(timeOfDay(row.expiresAt), row.expiresAt > now ? secondsLeft(row.expiresAt, now) : null)}
                    </dd>
                  </>
                )}
                <dt className="text-stone-500">{copy.missed}</dt>
                <dd className="text-stone-900">{copy.missedCount(row.missedLeases)}</dd>
                <dt className="text-stone-500">{copy.need}</dt>
                <dd className="flex flex-wrap items-center gap-2 text-stone-900">
                  <span data-testid="need-description">{needText(t, row)}</span>
                  {disputed && <span className="text-xs text-orange-800">{copy.disputedHint}</span>}
                </dd>
              </dl>
              {row.state === "completed" && <p className="mt-2 text-sm text-emerald-900">{copy.report(row.report)}</p>}
              {row.state === "referred" && (
                <p className="mt-2 text-sm text-red-900">{copy.referral(copy.reasons[row.reason] ?? row.reason, row.missedLeases)}</p>
              )}
              {row.state === "pending" && row.needsReview && (
                <div className="mt-2 flex flex-col gap-2 rounded-lg bg-orange-50 p-2.5 text-sm text-orange-950">
                  <p>{copy.reviewNote}</p>
                  <button type="button" onClick={() => onReturn(row.id)} disabled={busy || over}
                    className="min-h-11 self-start rounded-full bg-orange-700 px-4 font-semibold text-white transition hover:bg-orange-600 disabled:opacity-50">
                    {copy.returnToQueue}
                  </button>
                </div>
              )}
              {row.statements.length > 1 && (
                <ul className="mt-3 grid gap-2 sm:grid-cols-2" aria-label={copy.statements(house)}>
                  {row.statements.map((statement) => (
                    <li key={statement.statement_id} data-testid="statement"
                      className={`flex flex-col gap-2 rounded-lg border p-2.5 text-sm ${statement.adopted ? "border-emerald-400 bg-emerald-50" : "border-stone-200 bg-stone-50"}`}>
                      <p className="flex items-center justify-between gap-2 text-xs text-stone-600">
                        <span className="font-semibold text-stone-800">{t.scenario.source(statement.source_id, statement.source_type)}</span>
                        <time data-testid="statement-time" dateTime={statement.observed_at}>{timeOfDay(Date.parse(statement.observed_at))}</time>
                      </p>
                      <blockquote className="text-stone-900">
                        {copy.quote(t.scenario.statement(row.householdId, statement.source_id, statement.original_text))}
                      </blockquote>
                      {statement.adopted ? (
                        <span className="self-start rounded-full bg-emerald-600 px-2 py-0.5 text-xs font-bold text-white">{copy.adopted}</span>
                      ) : (
                        <button type="button" onClick={() => onAdopt(row.householdId, statement.source_id)} disabled={busy || over}
                          className="min-h-11 self-start rounded-full border border-stone-400 bg-white px-4 font-semibold text-stone-800 transition hover:border-stone-600 disabled:opacity-50">
                          {copy.adopt}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
