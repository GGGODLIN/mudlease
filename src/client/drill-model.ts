export const teamRoles = ["team_a", "team_b"] as const;
export type TeamRole = (typeof teamRoles)[number];
export type Role = "officer" | TeamRole;

export const roleNames: Record<Role, string> = { officer: "幹事", team_a: "甲隊", team_b: "乙隊" };

export interface Contact { address: string; phone: string }
export interface Lease { taskId: string; leaseId: number; expiresAt: number; receivedAt: number }
export interface LeaseRow { lease_id: number; holder_account_id: string; expires_at: string; completion_report: string | null }
export type Outcome = "returned" | "taken" | "referred" | "unknown";

export interface Statement {
  statement_id: number;
  source_id: string;
  source_type: string;
  original_text: string;
  observed_at: string;
  adopted: boolean;
}

interface RowBase {
  id: string;
  householdId: string;
  missedLeases: number;
  contact: Contact | null;
  statements: Statement[];
  needDescription: string | null;
}
export type BoardRow = RowBase & (
  | { state: "completed"; report: string }
  | { state: "referred"; reason: string }
  | { state: "leased"; teamId: string; expiresAt: number }
  | { state: "pending"; needsReview: boolean }
);

const ordinals = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
export function houseLabel(id: string): string {
  const index = Number(/^house-(\d+)$/.exec(id)?.[1]);
  return Number.isInteger(index) && index >= 1 && index <= ordinals.length ? `第${ordinals[index - 1]}戶` : id;
}

export function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1_000));
}

export function clockText(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1_000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

const timeFormat = new Intl.DateTimeFormat("zh-TW", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
export function timeOfDay(ms: number): string {
  return timeFormat.format(ms);
}

// The Date header only has one-second resolution, so ignore offsets that could be rounding noise.
export function clockOffset(dateHeader: string | null, sentAt: number, receivedAt: number): number | null {
  const serverTime = dateHeader ? Date.parse(dateHeader) : Number.NaN;
  if (!Number.isFinite(serverTime)) return null;
  const offset = serverTime + 500 - (sentAt + receivedAt) / 2;
  return Math.abs(offset) < 2_000 ? 0 : Math.round(offset);
}

export function leaseStillValid(rows: readonly LeaseRow[], lease: Lease, now: number): boolean {
  const mine = rows.find((row) => row.lease_id === lease.leaseId);
  return Boolean(mine && mine.completion_report === null && Date.parse(mine.expires_at) > now)
    && !rows.some((row) => row.completion_report !== null);
}

export function handoffOutcome(rows: readonly LeaseRow[], lease: Lease, accountId: string, now: number): Outcome {
  if (rows.some((row) => row.lease_id > lease.leaseId && row.holder_account_id !== accountId)) return "taken";
  const missed = rows.filter((row) => row.completion_report === null && Date.parse(row.expires_at) <= now).length;
  return missed >= 3 ? "referred" : "returned";
}

export const outcomeText: Record<Outcome, string> = {
  returned: "租約已到期：這戶已回到待派。",
  taken: "租約已到期：這戶已由別隊接手。",
  referred: "租約已到期：這戶連續 3 次未完工，已轉交公所接手。",
  unknown: "租約已到期。",
};

export type BoardState = "待派" | "租約中" | "完工" | "待公所接手" | "待核對";
export function boardState(row: BoardRow): BoardState {
  if (row.state === "completed") return "完工";
  if (row.state === "referred") return "待公所接手";
  if (row.state === "leased") return "租約中";
  return row.needsReview ? "待核對" : "待派";
}

export const referralReasons: Record<string, string> = { "lease-expired": "租約到期未完工" };

export type TeamPhase =
  | { kind: "idle" }
  | { kind: "empty"; deferred: { taskId: string; expiresAt: number } | null }
  | { kind: "leased"; lease: Lease; contact: Contact | null }
  | { kind: "lost"; lease: Lease; outcome: Outcome | null }
  | { kind: "completed"; lease: Lease; report: string };

export interface GuideTeam { phase: TeamPhase; leased: readonly string[]; completed: readonly string[] }
export interface GuideStep { index: number; total: number; target: Role | null; title: string; detail: string }

const total = 5;
// The judges' path: team A loses its house to expiry, then team B picks up the very same house.
export function nextStep(a: GuideTeam, b: GuideTeam, now: number): GuideStep {
  const first = a.leased[0];
  if (!first) {
    return { index: 1, total, target: "team_a", title: "甲隊按「領下一戶」", detail: "拿到一戶的地址電話和 30 秒租約；倒數由伺服器的到期時間決定。" };
  }
  if (a.completed.includes(first)) {
    return { index: total, total, target: null, title: "甲隊在倒數內完工了，這戶就此結案",
      detail: "想看租約到期交接，按「重新開始演練」再走一次，這次讓甲隊的倒數歸零。" };
  }
  const bHoldsFirst = (b.phase.kind === "leased" || b.phase.kind === "completed") && b.phase.lease.taskId === first;
  if (bHoldsFirst) {
    return { index: total, total, target: null, title: "完成：甲隊失去地址，乙隊領到同一戶",
      detail: "地址電話跟著有效租約走。乙隊可以按完工結案，幹事看板同步顯示每戶狀態。" };
  }
  const aHolding = a.phase.kind === "leased" && a.phase.lease.taskId === first && a.phase.lease.expiresAt > now;
  if (b.phase.kind === "leased") {
    return { index: 3, total, target: "team_b", title: "乙隊寫一句回報，按「完工」", detail: "另一戶結案後，佇列裡只剩甲隊那一戶。" };
  }
  if (aHolding && b.leased.length === 0) {
    return { index: 2, total, target: "team_b", title: "乙隊按「領下一戶」", detail: "甲隊那戶在租約中，SQS 不會把它交給別隊，乙隊會拿到另一戶。" };
  }
  if (aHolding && a.phase.kind === "leased") {
    const seconds = secondsLeft(a.phase.lease.expiresAt, now);
    return { index: 4, total, target: "team_a", title: `等甲隊倒數歸零（剩 ${seconds} 秒）`,
      detail: "不用按任何按鈕。到期那一刻，甲隊畫面的地址電話會自動收起，資料庫也不再讓甲隊讀到。" };
  }
  return { index: 5, total, target: "team_b", title: "乙隊按「領下一戶」", detail: "接手甲隊剛失去的那一戶：地址電話會出現在乙隊，而不是甲隊。" };
}
