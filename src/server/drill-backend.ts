import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { createLeaseCoordinator, leaseSeconds } from "../core/lease-coordinator";
import type { Drill, LeaseStore, StoredTask, TaskSeed } from "../core/lease-ports";
import { checkOperationBudget, externalCall, operationLockSeconds, withCleanupBudget, withOperationBudget } from "./drill-budget";
import { createDrillHttp, DrillError, roles, type Contact, type Member, type Panel, type Role } from "./drill-http";
import { createQueuePool, queueSize } from "./drill-sqs";

const now = () => Date.now();
const queue = createQueuePool(now);
const credentials = fromNodeProviderChain();
const provider = () => externalCall(() => credentials());
const configured = (value: string | undefined) => {
  if (!value) throw new DrillError(503, "BACKEND_UNAVAILABLE");
  return value;
};
const url = () => configured(process.env.AMPLIFY_BACKEND_URL);
const noStore: typeof fetch = (input, init) => externalCall((deadline) => {
  const original = init?.signal ?? (input instanceof Request ? input.signal : null);
  const signal = original ? AbortSignal.any([deadline, original]) : deadline;
  return fetch(input, { ...init, signal, cache: "no-store" });
});
const settings = { global: { fetch: noStore }, db: { retry: false } };
const db = () => createClient(url(), { awsCredentialsProvider: provider, ...settings });
const users = () => createServerAdmin({ baseUrl: `${url()}/auth`, awsCredentialsProvider: provider, fetch: noStore });
function scoped(token: string) {
  return createClient(url(), configured(process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY), {
    ...settings, webTokenProvider: () => token,
  });
}

type DbResult = { status: number; error: unknown; data: unknown };
function data<T>(response: DbResult): T {
  checkOperationBudget();
  if (response.error) throw new DrillError(502, "DATABASE_REQUEST_FAILED");
  return response.data as T;
}
function jwtData<T>(response: DbResult): T {
  if (response.error && response.status === 401) throw new DrillError(401, "UNAUTHORIZED");
  if (response.error && response.status === 403) throw new DrillError(403, "FORBIDDEN");
  return data<T>(response);
}

const at = (ms: number) => new Date(ms).toISOString();
const taskColumns = "task_id,household_id,dead_lettered";
const leaseColumns = "task_id,lease_id,holder_account_id,starts_at,expires_at,completion_report";
type TaskRow = { task_id: string; household_id: string; dead_lettered: boolean };
type LeaseRow = {
  task_id: string; lease_id: number; holder_account_id: string; expires_at: string;
  completion_report: string | null; message_id?: string; receipt_handle?: string; cleanup_receipt?: string | null;
};
type DrillRow = { event_id: string; queue_group_id: string; ends_at: string; phase: "starting" | "active" | "closing" };

function storedTask(task: TaskRow, timeSeries: readonly LeaseRow[]): StoredTask {
  const leases = timeSeries.filter((lease) => lease.task_id === task.task_id).sort((a, b) => a.lease_id - b.lease_id);
  const finished = leases.find((lease) => lease.completion_report !== null);
  return {
    id: task.task_id, deadLettered: task.dead_lettered,
    leases: leases.map((lease) => ({
      id: lease.lease_id, teamId: lease.holder_account_id, expiresAt: Date.parse(lease.expires_at),
      messageId: lease.message_id ?? "", receipt: lease.receipt_handle ?? "",
    })),
    completion: finished ? { leaseId: finished.lease_id, teamId: finished.holder_account_id,
      report: finished.completion_report!, cleanupReceipt: finished.cleanup_receipt ?? null } : null,
  };
}

async function readDrill(eventId: string) {
  return data<DrillRow | null>(await db().from("drills").select("event_id,queue_group_id,ends_at,phase")
    .eq("event_id", eventId).maybeSingle());
}

async function unlock(eventId: string, operation: string) {
  try {
    await withCleanupBudget(async () => {
      data(await db().from("drills").update({ operation_id: null, operation_expires_at: null })
        .eq("event_id", eventId).eq("operation_id", operation));
    });
  } catch (error) {
    console.log(JSON.stringify({ eventId, taskId: null, requestId: null, step: "unlock", result: "error",
      errorCode: error instanceof DrillError ? error.code : "DRILL_UNLOCK_FAILED" }));
  }
}

async function acquire(eventId: string, operation: string, cleanup: boolean, wait = true) {
  const until = performance.now() + 10_000;
  do {
    checkOperationBudget();
    const result = data<string>(await db().rpc("mudlease_acquire", {
      p_event: eventId, p_operation: operation, p_cleanup: cleanup, p_lock_seconds: operationLockSeconds,
    }));
    if (result !== "busy" || !wait) return result;
    await delay(100);
  } while (performance.now() < until);
  throw new DrillError(409, "DRILL_BUSY");
}

const scenario = [
  { id: "house-1", address: "演練地址：虛構里第一戶 / Drill address: 1 Fictional Village Road", phone: "000-000-0001" },
  { id: "house-2", address: "演練地址：虛構里第二戶 / Drill address: 2 Fictional Village Road", phone: "000-000-0002" },
] satisfies TaskSeed[];

async function publish(drill: Drill, tasks: readonly TaskSeed[], operation: string) {
  const event_id = drill.eventId;
  const admin = db();
  data(await admin.from("households").insert(tasks.map(({ id }) => ({ event_id, household_id: id }))));
  data(await admin.from("tasks").insert(tasks.map(({ id }) => ({ event_id, task_id: id, household_id: id }))));
  data(await admin.from("task_contacts").insert(tasks.map(({ id, address, phone }) => ({ event_id, task_id: id, address, phone }))));
  data(await admin.from("household_statements").insert([
    { event_id, household_id: "house-1", source_id: "resident", source_type: "住戶", original_text: "門口仍有積泥，需要清理。",
      observed_at: at(now() - 60_000), needs_clearing: true },
    { event_id, household_id: "house-1", source_id: "dispatcher", source_type: "通報者", original_text: "上一班回報門口已清完。",
      observed_at: at(now()), needs_clearing: false },
    { event_id, household_id: "house-2", source_id: "resident", source_type: "住戶", original_text: "一樓有積泥。",
      observed_at: at(now()), needs_clearing: true },
  ]));
  const row = data(await admin.from("drills").update({ phase: "active" }).eq("event_id", event_id)
    .eq("operation_id", operation).eq("phase", "starting").gt("ends_at", at(now())).select("event_id").maybeSingle());
  if (!row) throw new DrillError(410, "DRILL_ENDED");
}

function store(reserved?: { eventId: string; operation: string }): LeaseStore {
  const admin = db();
  async function list(eventId: string, taskId?: string) {
    const tasks = admin.from("tasks").select(taskColumns).eq("event_id", eventId);
    const leases = admin.from("leases").select(`${leaseColumns},message_id,receipt_handle,cleanup_receipt`).eq("event_id", eventId);
    const taskRows = data<TaskRow[]>(await (taskId ? tasks.eq("task_id", taskId) : tasks));
    const leaseRows = data<LeaseRow[]>(await (taskId ? leases.eq("task_id", taskId) : leases));
    return taskRows.map((task) => storedTask(task, leaseRows));
  }
  return {
    async withEventLock(eventId, action) {
      if (reserved?.eventId === eventId) return action();
      const operation = randomUUID();
      if (await acquire(eventId, operation, false) !== "locked") throw new DrillError(410, "DRILL_ENDED");
      try { return await action(); } finally { await unlock(eventId, operation); }
    },
    async createDrill(drill, tasks) {
      if (reserved?.eventId !== drill.eventId) throw new DrillError(502, "RESERVATION_REQUIRED");
      await publish(drill, tasks, reserved.operation);
    },
    async readDrill(eventId) {
      const row = await readDrill(eventId);
      return row?.phase === "active" ? { eventId, queueGroupId: row.queue_group_id, endsAt: Date.parse(row.ends_at) } : null;
    },
    async readTask(eventId, taskId) { return (await list(eventId, taskId))[0] ?? null; },
    listTasks: list,
    async insertLease(eventId, taskId, lease) {
      if (process.env.AMPLIFY_ENVIRONMENT_NAME === "preview" && process.env.MUDLEASE_PREVIEW_FAULT === "lease-insert") {
        throw new DrillError(502, "DATABASE_WRITE_FAILED");
      }
      data(await admin.from("leases").insert({
        event_id: eventId, task_id: taskId, lease_id: lease.id, holder_account_id: lease.teamId,
        message_id: lease.messageId, receipt_handle: lease.receipt,
        starts_at: at(lease.expiresAt - leaseSeconds * 1_000), expires_at: at(lease.expiresAt),
      }));
    },
    async updateLeaseReceipt(eventId, taskId, leaseId, receipt) {
      data(await admin.from("leases").update({ receipt_handle: receipt })
        .eq("event_id", eventId).eq("task_id", taskId).eq("lease_id", leaseId));
    },
    async writeCompletion(eventId, taskId, completion) {
      const update = admin.from("leases").update(completion.cleanupReceipt === null
        ? { cleanup_receipt: null }
        : { completion_report: completion.report, cleanup_receipt: completion.cleanupReceipt })
        .eq("event_id", eventId).eq("task_id", taskId).eq("lease_id", completion.leaseId);
      const response = await update.select("lease_id").maybeSingle();
      if (response.error?.code === "23514") throw new DrillError(403, "FORBIDDEN");
      if (!data(response)) throw new DrillError(403, "FORBIDDEN");
    },
    async setDeadLettered(eventId, taskId, dead_lettered) {
      data(await admin.from("tasks").update({ dead_lettered }).eq("event_id", eventId).eq("task_id", taskId));
    },
  };
}

const emailFor = (eventId: string, role: Role) => `mudlease-${eventId}-${role}@example.invalid`;

async function clear(eventId: string, wait = true) {
  const operation = randomUUID();
  const result = await acquire(eventId, operation, true, wait);
  if (result === "busy") throw new DrillError(409, "DRILL_BUSY");
  if (result !== "locked") return result === "gone";
  try {
    const row = await readDrill(eventId);
    if (!row) throw new DrillError(502, "DRILL_CLEANUP_FAILED");
    await queue.purge(row.queue_group_id);
    // Delete FK dependents before the Auth admin endpoint deletes accounts.
    const admin = db();
    data(await admin.from("households").delete().eq("event_id", eventId));
    data(await admin.from("drill_members").delete().eq("event_id", eventId));
    const auth = users();
    for (const role of roles) {
      const email = emailFor(eventId, role);
      // Deterministic addresses also recover a user created before a response was lost.
      const { data: page, error } = await auth.listUsers({ search: { field: "email", value: email }, limit: 10 });
      if (error || !page) throw new DrillError(502, "AUTH_ADMIN_FAILED");
      const user = page.users.find((candidate) => candidate.email === email);
      if (!user) continue;
      const removed = await auth.deleteUser({ userId: user.id });
      if (removed.error ? removed.error.status !== 404 : !removed.data?.success) {
        throw new DrillError(502, "AUTH_ADMIN_FAILED");
      }
    }
    const released = data<boolean>(await admin.rpc("mudlease_release_slot", {
      p_event: eventId, p_operation: operation, p_reusable_at: at(now() + 60_000),
    }));
    if (!released) throw new DrillError(502, "DRILL_CLEANUP_FAILED");
    return true;
  } finally { await unlock(eventId, operation); }
}

async function cleanup(eventId: string) {
  const row = await readDrill(eventId);
  if (row && row.phase !== "closing" && Date.parse(row.ends_at) > now()) return false;
  return clear(eventId);
}

async function markEnd(eventId: string) {
  data(await db().rpc("mudlease_mark_end", { p_event: eventId }));
}

async function clearStale(limit: number) {
  const candidates = data<{ event_id: string }[]>(await db().from("drills").select("event_id")
    .or(`phase.eq.closing,ends_at.lte.${at(now())}`).order("ends_at").limit(limit));
  const outcomes = await Promise.all(candidates.map(async ({ event_id: eventId }) => {
    try {
      const cleaned = await withOperationBudget(() => clear(eventId, false), 10_000);
      return { cleaned, failure: null };
    } catch (error) {
      return { cleaned: false, failure: { eventId,
        errorCode: error instanceof DrillError ? error.code : "DRILL_CLEANUP_FAILED",
      } };
    }
  }));
  return {
    cleaned: outcomes.filter((item) => item.cleaned).length,
    failures: outcomes.flatMap((item) => item.failure ? [item.failure] : []),
  };
}

async function start(logFailure: (failure: { eventId: string; errorCode: string }) => void) {
  const admin = db();
  // Leave most of the request budget for the new drill, even if opportunistic cleanup stalls.
  const { failures } = await clearStale(1);
  failures.forEach(logFailure);
  const size = queueSize();
  const eventId = randomUUID();
  const operation = randomUUID();
  const queueGroupId = data<string | null>(await admin.rpc("mudlease_reserve", {
    p_event: eventId, p_size: size, p_operation: operation, p_lock_seconds: operationLockSeconds,
  }));
  if (!queueGroupId) return null;
  try {
    try {
      const reservation = await readDrill(eventId);
      if (!reservation || reservation.phase !== "starting") throw new DrillError(410, "DRILL_ENDED");
      const auth = users();
      const panels = {} as Record<Role, Panel>;
      for (const role of roles) {
        const panel = { email: emailFor(eventId, role), password: randomUUID() };
        const created = await auth.createUser({ ...panel, name: role });
        if (created.error || !created.data?.user?.id) throw new DrillError(502, "AUTH_ADMIN_FAILED");
        data(await admin.from("drill_members").insert({ event_id: eventId, account_id: created.data.user.id, member_role: role }));
        panels[role] = panel;
      }
      await createLeaseCoordinator({ queue, store: store({ eventId, operation }), now })
        .startDrill({ eventId, queueGroupId, endsAt: Date.parse(reservation.ends_at), tasks: scenario });
      const row = await readDrill(eventId);
      if (row?.phase !== "active") throw new DrillError(410, "DRILL_ENDED");
      return { eventId, endsAt: Date.parse(row.ends_at), panels };
    } finally { await unlock(eventId, operation); }
  } catch (error) {
    try {
      await markEnd(eventId);
      await clear(eventId, false);
    } catch (cleanupError) {
      logFailure({ eventId, errorCode: cleanupError instanceof DrillError ? cleanupError.code : "DRILL_CLEANUP_FAILED" });
    }
    throw error;
  }
}

async function adopt(actor: Member, householdId: string, sourceId: string) {
  const result = data<string>(await db().rpc("mudlease_adopt", {
    p_event: actor.eventId, p_account: actor.accountId, p_household: householdId, p_source: sourceId,
  }));
  if (result === "forbidden") throw new DrillError(403, "FORBIDDEN");
  if (result === "missing") throw new DrillError(404, "STATEMENT_NOT_FOUND");
  if (result !== "adopted") throw new DrillError(502, "DATABASE_WRITE_FAILED");
}

async function member(token: string): Promise<Member> {
  const response = await scoped(token).from("drill_members").select("event_id,account_id,member_role").maybeSingle();
  const row = jwtData<{ event_id: string; account_id: string; member_role: Role } | null>(response);
  if (!row || !roles.includes(row.member_role)) throw new DrillError(403, "FORBIDDEN");
  return { accountId: row.account_id, eventId: row.event_id, role: row.member_role };
}

async function ownsLease(token: string, actor: Member, taskId: string, leaseId: number) {
  const time = at(now());
  const result = await scoped(token).from("leases").select("lease_id")
    .eq("event_id", actor.eventId).eq("task_id", taskId).eq("lease_id", leaseId).eq("holder_account_id", actor.accountId)
    .is("completion_report", null).lte("starts_at", time).gt("expires_at", time).maybeSingle();
  return Boolean(jwtData(result));
}

async function contact(token: string, eventId: string, taskId: string) {
  return jwtData<Contact | null>(await scoped(token).from("task_contacts").select("address,phone")
    .eq("event_id", eventId).eq("task_id", taskId).maybeSingle());
}

async function board(token: string, eventId: string) {
  const reader = scoped(token);
  const [tasks, leases, contacts, needs, statements] = await Promise.all([
    reader.from("tasks").select(taskColumns).eq("event_id", eventId).order("task_id"),
    reader.from("leases").select(leaseColumns).eq("event_id", eventId),
    reader.from("task_contacts").select("task_id,address,phone").eq("event_id", eventId),
    reader.from("household_needs").select("household_id,need_description").eq("event_id", eventId),
    reader.from("household_statements").select("household_id,statement_id,source_id,source_type,original_text,observed_at,adopted")
      .eq("event_id", eventId).eq("superseded", false).order("observed_at"),
  ]);
  const series = jwtData<LeaseRow[]>(leases);
  const contactRows = jwtData<(Contact & { task_id: string })[]>(contacts);
  const needRows = jwtData<{ household_id: string; need_description: string | null }[]>(needs);
  const sourceRows = jwtData<({ household_id: string } & Record<string, unknown>)[]>(statements);
  return jwtData<TaskRow[]>(tasks).map((task) => {
    const entry = contactRows.find((row) => row.task_id === task.task_id);
    return { ...storedTask(task, series), householdId: task.household_id,
      contact: entry ? { address: entry.address, phone: entry.phone } : null,
      needDescription: needRows.find((row) => row.household_id === task.household_id)?.need_description ?? null,
      statements: sourceRows.filter((row) => row.household_id === task.household_id),
    };
  });
}

const handler = createDrillHttp({ queue, store, now, start, cleanup, member, ownsLease, contact, board, adopt,
  end: async (eventId) => { await markEnd(eventId); await clear(eventId); },
  // The pool itself only has 20 groups; include all eligible groups without starving later ones.
  sweep: () => clearStale(20),
  log: (message) => console.log(message),
});

export function drillHttp(request: Request, action: string) {
  return withOperationBudget(() => handler(request, action));
}
