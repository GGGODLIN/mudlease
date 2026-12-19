import { randomUUID } from "node:crypto";
import { boardRow, createLeaseCoordinator } from "../core/lease-coordinator";
import type { LeaseStore, StoredTask, WorkQueue } from "../core/lease-ports";

export const roles = ["officer", "team_a", "team_b"] as const;
export type Role = (typeof roles)[number];
export type Panel = { email: string; password: string };
export type Contact = { address: string; phone: string };
export type Member = { accountId: string; eventId: string; role: Role };
export type BoardTask = StoredTask & {
  householdId: string;
  contact: Contact | null;
  statements: readonly unknown[];
  needDescription: string | null;
};

export class DrillError extends Error {
  constructor(readonly status: number, readonly code: string, message = code) {
    super(message);
  }
}

type CleanupFailure = { eventId: string; errorCode: string };

type Dependencies = {
  queue: WorkQueue;
  store: () => LeaseStore;
  now: () => number;
  start: (logFailure: (failure: CleanupFailure) => void) => Promise<{ eventId: string; endsAt: number; panels: Record<Role, Panel> } | null>;
  // Mark ended, then wait for this event's operation lock before purging and returning its queue.
  // If the lock cannot be acquired, fail with 409; do not report success while a holder may still use it.
  end: (eventId: string) => Promise<void>;
  cleanup: (eventId: string) => Promise<boolean>;
  sweep: () => Promise<{ cleaned: number; failures: CleanupFailure[] }>;
  adopt: (member: Member, householdId: string, sourceId: string) => Promise<void>;
  member: (token: string) => Promise<Member | null>;
  ownsLease: (token: string, member: Member, taskId: string, leaseId: number) => Promise<boolean>;
  contact: (token: string, eventId: string, taskId: string) => Promise<Contact | null>;
  board: (token: string, eventId: string) => Promise<readonly BoardTask[]>;
  log: (message: string) => void;
};

const teamActions = new Set(["claim", "complete"]);
const officerActions = new Set(["board", "return", "end", "adopt"]);
const ended = () => new DrillError(410, "DRILL_ENDED");
const forbidden = () => new DrillError(403, "FORBIDDEN");
const invalid = () => new DrillError(400, "INVALID_REQUEST");
const sqsFailure = () => new DrillError(502, "SQS_REQUEST_FAILED");

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
  return body as Record<string, unknown>;
}

export function createDrillHttp(deps: Dependencies) {
  return async (request: Request, action: string) => {
    const requestId = randomUUID();
    let eventId: string | null = null;
    let taskId: string | null = null;
    let result = "ok";
    let errorCode: string | null = null;
    let sweepCounts: { cleaned: number; failed: number } | undefined;
    const cleanupFailures: CleanupFailure[] = [];
    const respond = (payload: object, status = 200) => Response.json({ ...payload, requestId }, {
      status, headers: { "Cache-Control": "private, no-store" },
    });
    try {
      if (action === "sweep") {
        const { cleaned, failures } = await deps.sweep();
        cleanupFailures.push(...failures);
        sweepCounts = { cleaned, failed: failures.length };
        if (failures.length) result = "partial";
        return respond(sweepCounts);
      }
      if (action === "start") {
        const drill = await deps.start((failure) => cleanupFailures.push(failure));
        if (!drill) throw new DrillError(409, "DRILL_POOL_FULL", "目前演練名額已滿，請稍後再試");
        eventId = drill.eventId;
        return respond(drill, 201);
      }
      if (!teamActions.has(action) && !officerActions.has(action)) throw new DrillError(404, "NOT_FOUND");
      const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) throw new DrillError(401, "UNAUTHORIZED");
      const member = await deps.member(token);
      if (!member) throw new DrillError(401, "UNAUTHORIZED");
      const body = await readBody(request);
      if (member.eventId !== body.eventId || (member.role === "officer") !== officerActions.has(action)) throw forbidden();
      eventId = member.eventId;
      if (action === "end") {
        await deps.end(eventId);
        return respond({ status: "ended" });
      }
      if (action === "adopt") {
        const { householdId, sourceId } = body;
        if (typeof householdId !== "string" || !householdId.trim() || typeof sourceId !== "string" || !sourceId.trim()) throw invalid();
        await deps.adopt(member, householdId, sourceId);
        return respond({ status: "adopted", householdId, sourceId });
      }
      if (action === "complete") {
        if (typeof body.taskId !== "string" || !body.taskId || typeof body.leaseId !== "number"
          || !Number.isInteger(body.leaseId) || body.leaseId <= 0 || typeof body.report !== "string"
          || !body.report.trim() || body.report.length > 1_000) throw invalid();
        if (!await deps.ownsLease(token, member, body.taskId, body.leaseId)) throw forbidden();
      }
      if (await deps.cleanup(eventId)) throw ended();
      const coordinator = createLeaseCoordinator({ queue: deps.queue, store: deps.store(), now: deps.now });
      if (action === "claim") {
        const claim = await coordinator.claimNext(eventId, member.accountId);
        if (claim.status === "ended") throw ended();
        if (claim.status === "storage-error") {
          if (await deps.cleanup(eventId)) throw ended();
          throw new DrillError(502, "DATABASE_WRITE_FAILED");
        }
        if (claim.status !== "leased") return respond(claim);
        taskId = claim.taskId;
        const contact = await deps.contact(token, eventId, claim.taskId);
        if (!contact) throw new DrillError(409, "CONTACT_NO_LONGER_AVAILABLE");
        return respond({ ...claim, contact });
      }
      if (action === "complete") {
        const completed = await coordinator.complete({
          eventId, teamId: member.accountId, taskId: body.taskId as string,
          leaseId: body.leaseId as number, report: (body.report as string).trim(),
        });
        if (completed.status === "rejected") throw forbidden();
        taskId = body.taskId as string;
        if (completed.cleanupPending) throw sqsFailure();
        return respond(completed);
      }
      if (action === "return") {
        if (typeof body.taskId !== "string" || !body.taskId) throw invalid();
        if (!await coordinator.returnToDispatch(eventId, body.taskId)) throw new DrillError(409, "NOT_PENDING_REVIEW");
        taskId = body.taskId;
        return respond({ status: "returned", taskId });
      }
      await coordinator.reconcile(eventId);
      const rows = await deps.board(token, eventId);
      const now = deps.now();
      return respond({ rows: rows.map((row) => ({
        ...boardRow(row, now), householdId: row.householdId, contact: row.contact,
        statements: row.statements, needDescription: row.needDescription,
      })) });
    } catch (error) {
      const failure = error instanceof DrillError ? error : new DrillError(502, "BACKEND_REQUEST_FAILED");
      result = "error";
      errorCode = failure.code;
      return respond({ error: { code: errorCode, message: failure.message } }, failure.status);
    } finally {
      const step = action === "start" || action === "sweep" || teamActions.has(action) || officerActions.has(action) ? action : "unknown";
      deps.log(JSON.stringify({ eventId, taskId, requestId, step, result, errorCode, ...sweepCounts,
        ...(cleanupFailures.length ? { cleanupFailures } : {}),
      }));
    }
  };
}
