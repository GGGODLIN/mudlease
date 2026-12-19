export const teamRoles = ["team_a", "team_b"] as const;
export type TeamRole = (typeof teamRoles)[number];
export type Role = "officer" | TeamRole;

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
  | { state: "completed"; teamId: string; report: string }
  | { state: "referred"; reason: string }
  | { state: "leased"; teamId: string; expiresAt: number }
  | { state: "pending"; needsReview: boolean }
);

// The household_needs view returns this literal when sources disagree; it is data, not page copy.
export const disputedNeed = "待確認";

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

export type BoardKey = "pending" | "leased" | "completed" | "referred" | "review";
export function boardKey(row: BoardRow): BoardKey {
  if (row.state === "pending") return row.needsReview ? "review" : "pending";
  return row.state;
}

export type TeamPhase =
  | { kind: "idle" }
  | { kind: "empty"; deferred: { taskId: string; expiresAt: number } | null }
  | { kind: "leased"; lease: Lease; contact: Contact | null }
  | { kind: "lost"; lease: Lease; outcome: Outcome | null }
  | { kind: "completed"; lease: Lease; report: string };

export interface GuideTeam { phase: TeamPhase; leased: readonly string[]; completed: readonly string[] }
export type GuideKind = "claimFirst" | "finishedEarly" | "handedOver" | "completeOther" | "claimOther" | "waitExpiry" | "claimLost";
export interface GuideStep { index: number; total: number; target: Role | null; kind: GuideKind; seconds: number }

const total = 5;
// The judges' path: team A loses its house to expiry, then team B picks up the very same house.
export function nextStep(a: GuideTeam, b: GuideTeam, now: number): GuideStep {
  const step = (index: number, target: Role | null, kind: GuideKind, seconds = 0): GuideStep => ({ index, total, target, kind, seconds });
  const first = a.leased[0];
  if (!first) return step(1, "team_a", "claimFirst");
  if (a.completed.includes(first)) return step(total, null, "finishedEarly");
  const bHoldsFirst = (b.phase.kind === "leased" || b.phase.kind === "completed") && b.phase.lease.taskId === first;
  if (bHoldsFirst) return step(total, null, "handedOver");
  const aHolding = a.phase.kind === "leased" && a.phase.lease.taskId === first && a.phase.lease.expiresAt > now;
  if (b.phase.kind === "leased") return step(3, "team_b", "completeOther");
  if (aHolding && b.leased.length === 0) return step(2, "team_b", "claimOther");
  if (aHolding && a.phase.kind === "leased") return step(4, "team_a", "waitExpiry", secondsLeft(a.phase.lease.expiresAt, now));
  return step(5, "team_b", "claimLost");
}
