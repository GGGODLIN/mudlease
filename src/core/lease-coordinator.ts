import type { Drill, Lease, LeaseStore, StartDrill, StoredTask, TaskSeed, WorkQueue } from "./lease-ports";

const drillLengthMs = 2 * 60 * 60 * 1_000;
export const leaseSeconds = 30;
const referralThreshold = 3;

export interface Claim {
  status: "leased";
  taskId: string;
  teamId: string;
  leaseId: number;
  expiresAt: number;
}

export type ClaimResult = Claim
  | { status: "empty"; deferred?: { taskId: string; expiresAt: number } }
  | { status: "ended" | "storage-error" };

export interface FinishLease {
  eventId: string;
  taskId: string;
  teamId: string;
  leaseId: number;
  report: string;
}

export type FinishResult =
  | { status: "completed"; cleanupPending: boolean }
  | { status: "rejected" };

export type BoardRow = Pick<TaskSeed, "id"> & { missedLeases: number } & (
  | { state: "pending"; needsReview: boolean }
  | { state: "leased"; teamId: string; expiresAt: number }
  | { state: "completed"; report: string }
  | { state: "referred"; reason: "lease-expired" }
);

function currentLease(task: StoredTask, now: number): Lease | undefined {
  if (task.completion) return undefined;
  const lease = task.leases.at(-1);
  return lease && lease.expiresAt > now ? lease : undefined;
}

function missedLeases(task: StoredTask, now: number) {
  return task.leases.filter((lease) => lease.expiresAt <= now && lease.id !== task.completion?.leaseId).length;
}

export function boardRow(task: StoredTask, now: number): BoardRow {
  const row = { id: task.id, missedLeases: missedLeases(task, now) };
  if (task.completion) return { ...row, state: "completed", report: task.completion.report };
  if (row.missedLeases >= referralThreshold) return { ...row, state: "referred", reason: "lease-expired" };
  const lease = currentLease(task, now);
  if (lease) return { ...row, state: "leased", teamId: lease.teamId, expiresAt: lease.expiresAt };
  return { ...row, state: "pending", needsReview: task.deadLettered };
}

export function createLeaseCoordinator({ queue, store, now }: { queue: WorkQueue; store: LeaseStore; now: () => number }) {
  async function startDrill({ eventId, queueGroupId, tasks }: StartDrill): Promise<Drill> {
    return store.withEventLock(eventId, async () => {
      const existing = await store.readDrill(eventId);
      if (existing) return existing;
      if (new Set(tasks.map((task) => task.id)).size !== tasks.length) throw new Error("Duplicate task IDs");
      const drill = { eventId, queueGroupId, endsAt: now() + drillLengthMs };
      // Publish the drill only after its initial dispatch messages are available.
      for (const task of tasks) await queue.send(queueGroupId, { eventId, taskId: task.id });
      await store.createDrill(drill, tasks);
      return drill;
    });
  }

  async function claimNext(eventId: string, teamId: string): Promise<ClaimResult> {
    return store.withEventLock(eventId, async () => {
      const drill = await store.readDrill(eventId);
      if (!drill) return { status: "ended" };
      const group = drill.queueGroupId;
      while (now() < drill.endsAt) {
        const delivery = await queue.receive(group, "dispatch", leaseSeconds);
        if (!delivery) return { status: now() < drill.endsAt ? "empty" : "ended" };
        const { taskId, messageId, receipt, receivedAt } = delivery;
        const task = delivery.eventId === eventId ? await store.readTask(eventId, taskId) : null;
        const checkedAt = now();
        if (checkedAt >= drill.endsAt) {
          await queue.changeVisibility(group, receipt, 0);
          return { status: "ended" };
        }
        if (!task || task.completion || missedLeases(task, checkedAt) >= referralThreshold) {
          await queue.delete(group, "dispatch", receipt);
          if (task?.completion?.cleanupReceipt && task.leases.at(-1)?.messageId === messageId) {
            await store.writeCompletion(eventId, taskId, { ...task.completion, cleanupReceipt: null });
          }
          continue;
        }
        const existing = currentLease(task, checkedAt);
        if (existing) {
          // Round up so SQS cannot make the message visible before the lease expires.
          const remainingSeconds = Math.max(0, Math.ceil((existing.expiresAt - now()) / 1_000));
          await queue.changeVisibility(group, receipt, remainingSeconds);
          if (existing.messageId === messageId) await store.updateLeaseReceipt(eventId, taskId, existing.id, receipt);
          return { status: "empty", deferred: { taskId, expiresAt: existing.expiresAt } };
        }
        if (task.deadLettered) {
          await queue.delete(group, "dispatch", receipt);
          continue;
        }
        const expiresAt = receivedAt + leaseSeconds * 1_000;
        if (expiresAt <= checkedAt) {
          await queue.changeVisibility(group, receipt, 0);
          return { status: "empty" };
        }
        const leaseId = (task.leases.at(-1)?.id ?? 0) + 1;
        try {
          await store.insertLease(eventId, taskId, { id: leaseId, teamId, messageId, receipt, expiresAt }, checkedAt);
        } catch {
          await queue.changeVisibility(group, receipt, 0);
          return { status: "storage-error" };
        }
        const claimedAt = now();
        if (claimedAt >= drill.endsAt) return { status: "ended" };
        if (claimedAt >= expiresAt) return { status: "empty" };
        return { status: "leased", taskId, teamId, leaseId, expiresAt };
      }
      return { status: "ended" };
    });
  }

  async function complete({ eventId, taskId, teamId, leaseId, report }: FinishLease): Promise<FinishResult> {
    return store.withEventLock(eventId, async () => {
      const drill = await store.readDrill(eventId);
      if (!drill) return { status: "rejected" };
      const task = await store.readTask(eventId, taskId);
      const completedAt = now();
      const lease = task && currentLease(task, completedAt);
      if (!lease || lease.teamId !== teamId || lease.id !== leaseId || completedAt >= drill.endsAt) {
        return { status: "rejected" };
      }
      const completion = { leaseId, report, cleanupReceipt: lease.receipt };
      await store.writeCompletion(eventId, taskId, completion);
      try {
        await queue.delete(drill.queueGroupId, "dispatch", lease.receipt);
      } catch {
        return { status: "completed", cleanupPending: true };
      }
      await store.writeCompletion(eventId, taskId, { ...completion, cleanupReceipt: null });
      return { status: "completed", cleanupPending: false };
    });
  }

  async function reconcile(eventId: string, strict: boolean): Promise<readonly StoredTask[]> {
    return store.withEventLock(eventId, async () => {
      const drill = await store.readDrill(eventId);
      if (!drill) return [];
      const group = drill.queueGroupId;
      let delivery = await queue.receive(group, "dead-letter", leaseSeconds);
      while (delivery) {
        if (delivery.eventId === eventId && await store.readTask(eventId, delivery.taskId)) {
          await store.setDeadLettered(eventId, delivery.taskId, true);
        }
        await queue.delete(group, "dead-letter", delivery.receipt);
        delivery = await queue.receive(group, "dead-letter", leaseSeconds);
      }
      const tasks = await store.listTasks(eventId);
      for (const task of tasks) {
        if (!task.completion?.cleanupReceipt) continue;
        try {
          await queue.delete(group, "dispatch", task.completion.cleanupReceipt);
        } catch (error) {
          if (strict) throw error;
          continue;
        }
        await store.writeCompletion(eventId, task.id, { ...task.completion, cleanupReceipt: null });
      }
      return tasks;
    });
  }

  async function readBoard(eventId: string): Promise<BoardRow[]> {
    const tasks = await reconcile(eventId, false);
    const readAt = now();
    return tasks.map((task) => boardRow(task, readAt));
  }

  async function returnToDispatch(eventId: string, taskId: string): Promise<boolean> {
    return store.withEventLock(eventId, async () => {
      const drill = await store.readDrill(eventId);
      if (!drill) return false;
      const task = await store.readTask(eventId, taskId);
      const checkedAt = now();
      if (!task || checkedAt >= drill.endsAt) return false;
      const row = boardRow(task, checkedAt);
      if (row.state !== "pending" || !row.needsReview) return false;
      // Leave the review flag in place if sending fails so the action can be retried.
      await queue.send(drill.queueGroupId, { eventId, taskId });
      await store.setDeadLettered(eventId, taskId, false);
      return true;
    });
  }

  return { startDrill, claimNext, complete, readBoard, returnToDispatch,
    reconcile: async (eventId: string) => { await reconcile(eventId, true); },
  };
}
