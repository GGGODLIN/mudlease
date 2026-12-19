import {
  boardState, houseLabel, referralReasons, roleNames, secondsLeft, timeOfDay,
  type BoardRow, type BoardState, type TeamRole,
} from "@/client/drill-model";
import type { OfficerState } from "./drill-app";
import { ErrorNotice } from "./error-notice";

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

const chips: Record<BoardState, string> = {
  待派: "bg-stone-200 text-stone-800",
  租約中: "bg-amber-100 text-amber-900",
  完工: "bg-emerald-100 text-emerald-900",
  待公所接手: "bg-red-100 text-red-900",
  待核對: "bg-orange-200 text-orange-950",
};

function holderOf(row: BoardRow, teamOf: Record<string, TeamRole>, completedBy: Record<string, TeamRole>): string {
  if (row.state === "leased") return teamOf[row.teamId] ? roleNames[teamOf[row.teamId]] : "其他帳號";
  if (row.state === "completed" && completedBy[row.id]) return roleNames[completedBy[row.id]];
  return "—";
}

export function OfficerPanel({ state, ready, now, over, teamOf, completedBy, onRefresh, onReturn, onAdopt }: OfficerPanelProps) {
  const busy = Boolean(state.acting);
  return (
    <section id="panel-officer" data-testid="panel-officer" data-ready={ready ? "true" : "false"} aria-label="幹事面板"
      className="flex scroll-mt-28 flex-col gap-3 rounded-2xl border border-emerald-200 bg-white p-4 shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-sm font-bold text-emerald-900">幹事</span>
          <span className="text-sm text-stone-600">里幹事看板</span>
          {state.refreshing && <span role="status" className="text-xs text-stone-500">更新中…</span>}
        </div>
        <button type="button" onClick={onRefresh} disabled={!ready || busy || over}
          className="min-h-11 rounded-full border border-stone-300 px-4 text-sm font-semibold text-stone-800 transition hover:border-stone-500 disabled:opacity-50">
          重新整理看板
        </button>
      </header>
      <p className="text-sm leading-relaxed text-stone-600">
        每戶目前狀態。重新整理時伺服器會先讀這場的 SQS 轉介佇列對帳，再以幹事身分查資料庫。
      </p>
      {state.acting && <p role="status" className="text-sm text-stone-700">{state.acting}</p>}
      {state.failure && <ErrorNotice failure={state.failure} />}
      {!ready && !over && <p className="text-sm text-stone-500">準備中：正在以幹事的臨時帳號登入並讀取看板…</p>}
      <ul className="flex flex-col gap-3">
        {(state.rows ?? []).map((row) => {
          const label = boardState(row);
          const disputed = row.needDescription === "待確認";
          return (
            <li key={row.id} data-testid="board-row" data-task={row.id} data-state={label} className="rounded-xl border border-stone-200 p-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-base font-bold text-stone-900">{houseLabel(row.id)}</h3>
                <span data-testid="board-state" className={`rounded-full px-2.5 py-0.5 text-sm font-semibold ${chips[label]}`}>{label}</span>
              </div>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-stone-500">持有隊伍</dt>
                <dd data-testid="board-holder" className="text-stone-900">{holderOf(row, teamOf, completedBy)}</dd>
                {row.state === "leased" && (
                  <>
                    <dt className="text-stone-500">租約</dt>
                    <dd data-testid="board-expiry" data-expires-at={row.expiresAt} className="text-stone-900">
                      到期 {timeOfDay(row.expiresAt)}（{row.expiresAt > now ? `剩 ${secondsLeft(row.expiresAt, now)} 秒` : "已到期，等待看板更新"}）
                    </dd>
                  </>
                )}
                <dt className="text-stone-500">失約</dt>
                <dd className="text-stone-900">{row.missedLeases}／3 次</dd>
                <dt className="text-stone-500">需求說明</dt>
                <dd className="flex flex-wrap items-center gap-2 text-stone-900">
                  <span data-testid="need-description">{row.needDescription ?? "—"}</span>
                  {disputed && <span className="text-xs text-orange-800">來源說法互相矛盾，請採用其中一則</span>}
                </dd>
              </dl>
              {row.state === "completed" && <p className="mt-2 text-sm text-emerald-900">完工回報：「{row.report}」</p>}
              {row.state === "referred" && (
                <p className="mt-2 text-sm text-red-900">
                  最近一次未完工原因：{referralReasons[row.reason] ?? row.reason}（連續 {row.missedLeases} 次），請轉交公所。
                </p>
              )}
              {row.state === "pending" && row.needsReview && (
                <div className="mt-2 flex flex-col gap-2 rounded-lg bg-orange-50 p-2.5 text-sm text-orange-950">
                  <p>轉介佇列收到這戶，但資料庫記錄的失約不到 3 次（可能是寫入失敗或重複投遞），先停住等你確認。</p>
                  <button type="button" onClick={() => onReturn(row.id)} disabled={busy || over}
                    className="min-h-11 self-start rounded-full bg-orange-700 px-4 font-semibold text-white transition hover:bg-orange-600 disabled:opacity-50">
                    放回待派
                  </button>
                </div>
              )}
              {row.statements.length > 1 && (
                <ul className="mt-3 grid gap-2 sm:grid-cols-2" aria-label={`${houseLabel(row.id)}的來源說法`}>
                  {row.statements.map((statement) => (
                    <li key={statement.statement_id} data-testid="statement"
                      className={`flex flex-col gap-2 rounded-lg border p-2.5 text-sm ${statement.adopted ? "border-emerald-400 bg-emerald-50" : "border-stone-200 bg-stone-50"}`}>
                      <p className="flex items-center justify-between gap-2 text-xs text-stone-600">
                        <span className="font-semibold text-stone-800">{statement.source_type}</span>
                        <time data-testid="statement-time" dateTime={statement.observed_at}>{timeOfDay(Date.parse(statement.observed_at))}</time>
                      </p>
                      <blockquote className="text-stone-900">「{statement.original_text}」</blockquote>
                      {statement.adopted ? (
                        <span className="self-start rounded-full bg-emerald-600 px-2 py-0.5 text-xs font-bold text-white">已採用</span>
                      ) : (
                        <button type="button" onClick={() => onAdopt(row.householdId, statement.source_id)} disabled={busy || over}
                          className="min-h-11 self-start rounded-full border border-stone-400 bg-white px-4 font-semibold text-stone-800 transition hover:border-stone-600 disabled:opacity-50">
                          採用這則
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
