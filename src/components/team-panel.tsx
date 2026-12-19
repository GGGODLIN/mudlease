"use client";

import { useState } from "react";
import { houseLabel, outcomeText, roleNames, secondsLeft, type TeamRole } from "@/client/drill-model";
import type { TeamState } from "./drill-app";
import { ErrorNotice } from "./error-notice";

interface TeamPanelProps {
  role: TeamRole;
  team: TeamState;
  ready: boolean;
  highlighted: boolean;
  now: number;
  over: boolean;
  onClaim: () => void;
  onComplete: (report: string) => void;
}

const accents: Record<TeamRole, { ring: string; chip: string; bar: string }> = {
  team_a: { ring: "border-sky-200", chip: "bg-sky-100 text-sky-900", bar: "bg-sky-500" },
  team_b: { ring: "border-violet-200", chip: "bg-violet-100 text-violet-900", bar: "bg-violet-500" },
};

const checking = "租約已到期：地址電話已收起，正在向資料庫確認這戶的去向…";

export function TeamPanel({ role, team, ready, highlighted, now, over, onClaim, onComplete }: TeamPanelProps) {
  const [report, setReport] = useState("");
  const { phase, busy } = team;
  const accent = accents[role];
  const expired = phase.kind === "leased" && phase.lease.expiresAt <= now;
  const holding = phase.kind === "leased" && !expired && !over ? phase : null;
  const contact = holding?.contact ?? null;

  let status: string;
  if (over) status = "演練已結束，地址電話已收起。";
  else if (!ready) status = "準備中：正在以這一隊的臨時帳號登入…";
  else if (busy) status = busy;
  else if (expired) status = checking;
  else if (phase.kind === "leased") status = contact ? "租約中：地址電話只在租約有效時顯示。" : "地址電話已收起。";
  else if (phase.kind === "lost") status = phase.outcome ? `${outcomeText[phase.outcome]}地址電話已收起。` : checking;
  else if (phase.kind === "completed") status = `已完工：${houseLabel(phase.lease.taskId)}。回報「${phase.report}」`;
  else if (phase.kind === "empty") {
    status = phase.deferred
      ? `目前沒有可領的戶：${houseLabel(phase.deferred.taskId)}的前一張租約還有 ${secondsLeft(phase.deferred.expiresAt, now)} 秒才到期。`
      : "目前沒有可領的戶。";
  } else status = "還沒有負責的戶。按「領下一戶」，從這場演練的 SQS 佇列領一戶。";

  const total = holding ? Math.max(1, holding.lease.expiresAt - holding.lease.receivedAt) : 1;
  const remaining = holding ? secondsLeft(holding.lease.expiresAt, now) : 0;
  const fraction = holding ? Math.min(1, Math.max(0, (holding.lease.expiresAt - now) / total)) : 0;

  return (
    <section id={`panel-${role}`} data-testid={`panel-${role}`} data-ready={ready ? "true" : "false"} aria-label={`${roleNames[role]}面板`}
      className={`flex scroll-mt-28 flex-col gap-3 rounded-2xl border bg-white p-4 shadow-sm transition ${highlighted ? "border-amber-400 ring-4 ring-amber-300/70" : accent.ring}`}>
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`rounded-full px-2.5 py-1 text-sm font-bold ${accent.chip}`}>{roleNames[role]}</span>
          <span className="text-sm text-stone-600">志工隊長</span>
        </div>
        {highlighted && <span className="rounded-full bg-amber-500 px-2 py-0.5 text-xs font-bold text-white">下一步在這裡</span>}
      </header>

      {holding && (
        <div className="rounded-xl border border-stone-200 bg-stone-50 p-3">
          <div className="flex items-baseline justify-between gap-2">
            <p data-testid="lease-house" className="text-lg font-bold text-stone-900">{houseLabel(holding.lease.taskId)}</p>
            <p data-testid="lease-countdown" data-expires-at={holding.lease.expiresAt}
              className={`font-mono text-sm font-semibold ${remaining <= 10 ? "text-red-700" : "text-amber-800"}`}>
              租約剩 {remaining} 秒
            </p>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-stone-200" aria-hidden>
            <div className={`h-full rounded-full ${remaining <= 10 ? "bg-red-500" : accent.bar}`} style={{ width: `${fraction * 100}%` }} />
          </div>
          {contact ? (
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-stone-500">地址</dt>
              <dd data-testid="lease-address" className="font-medium text-stone-900">{contact.address}</dd>
              <dt className="text-stone-500">電話</dt>
              <dd data-testid="lease-phone" className="font-mono text-stone-900">{contact.phone}</dd>
            </dl>
          ) : (
            <p className="mt-3 text-sm text-stone-500">地址電話已收起，確認租約仍有效後才會顯示。</p>
          )}
        </div>
      )}

      <p data-testid="team-status" role="status" className="text-sm leading-relaxed text-stone-800">{status}</p>
      {team.failure && <ErrorNotice failure={team.failure} />}

      {holding ? (
        <form className="flex flex-col gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (!report.trim()) return;
          onComplete(report.trim());
          setReport("");
        }}>
          <label className="flex flex-col gap-1 text-sm font-medium text-stone-700">
            一句話回報
            <input value={report} onChange={(event) => setReport(event.target.value)} maxLength={200} placeholder="例如：門口積泥已清完"
              className="min-h-11 rounded-lg border border-stone-300 px-3 text-base text-stone-900 focus:border-stone-500 focus:outline-none" />
          </label>
          <button type="submit" disabled={!report.trim() || Boolean(busy)}
            className="min-h-11 rounded-full bg-emerald-700 px-5 font-semibold text-white transition hover:bg-emerald-600 disabled:bg-stone-300 disabled:text-stone-600">
            完工
          </button>
        </form>
      ) : (
        <button type="button" onClick={onClaim} disabled={!ready || over || Boolean(busy)}
          className={`min-h-11 rounded-full px-5 font-semibold transition disabled:bg-stone-300 disabled:text-stone-600 ${highlighted ? "animate-pulse bg-amber-600 text-white hover:bg-amber-500" : "bg-stone-900 text-white hover:bg-stone-700"}`}>
          領下一戶
        </button>
      )}
    </section>
  );
}
