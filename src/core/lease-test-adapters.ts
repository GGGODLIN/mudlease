import type {
  Completion, Delivery, Drill, Lease, LeaseStore, QueueKind, StoredTask, TaskSeed, WorkMessage, WorkQueue,
} from "./lease-ports";

interface Message {
  body: WorkMessage;
  id: string;
  kind: QueueKind;
  visibleAt: number;
  receiveCount: number;
  receipt: string | null;
  duplicate: boolean;
}

export class SimulatedSqs implements WorkQueue {
  private readonly groups = new Map<string, Message[]>();
  private nextMessageId = 0;
  private nextReceipt = 0;
  failNextDelete = false;

  constructor(private readonly now: () => number) {}

  async send(group: string, body: WorkMessage) {
    const messages = this.groups.get(group) ?? [];
    messages.push({
      body: { ...body }, id: String(++this.nextMessageId), kind: "dispatch",
      visibleAt: this.now(), receiveCount: 0, receipt: null, duplicate: false,
    });
    this.groups.set(group, messages);
  }

  injectDuplicate(group: string, taskId: string) {
    const message = this.groups.get(group)?.find((entry) => (
      entry.kind === "dispatch" && entry.body.taskId === taskId && entry.receipt !== null && entry.visibleAt > this.now()
    ));
    if (!message) return false;
    message.duplicate = true;
    return true;
  }

  async receive(group: string, kind: QueueKind, visibilitySeconds: number): Promise<Delivery | null> {
    const now = this.now();
    for (const message of this.groups.get(group) ?? []) {
      if (message.kind !== kind || (message.visibleAt > now && !message.duplicate)) continue;
      message.duplicate = false;
      if (kind === "dispatch" && message.receiveCount >= 3) {
        message.kind = "dead-letter";
        message.receipt = null;
        message.visibleAt = now;
        continue;
      }
      message.receipt = String(++this.nextReceipt);
      message.visibleAt = now + visibilitySeconds * 1_000;
      return {
        ...message.body, messageId: message.id, receipt: message.receipt,
        receivedAt: now, approximateReceiveCount: ++message.receiveCount,
      };
    }
    return null;
  }

  async changeVisibility(group: string, receipt: string, visibilitySeconds: number) {
    const message = this.groups.get(group)?.find((entry) => entry.kind === "dispatch" && entry.receipt === receipt);
    if (!message) throw new Error("Unknown dispatch receipt");
    message.visibleAt = this.now() + visibilitySeconds * 1_000;
  }

  async delete(group: string, kind: QueueKind, receipt: string) {
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error("Injected queue delete failure");
    }
    const messages = this.groups.get(group) ?? [];
    const index = messages.findIndex((entry) => entry.kind === kind && entry.receipt === receipt);
    // A stale receipt can return success without removing the message.
    if (index >= 0) messages.splice(index, 1);
  }

  fork() {
    const copy = new SimulatedSqs(this.now);
    for (const [group, messages] of this.groups) copy.groups.set(group, structuredClone(messages));
    copy.nextMessageId = this.nextMessageId;
    copy.nextReceipt = this.nextReceipt;
    copy.failNextDelete = this.failNextDelete;
    return copy;
  }

  inspect(group: string) {
    return (this.groups.get(group) ?? []).map(({ body, id, kind, visibleAt, receiveCount }) => ({
      ...body, id, kind, visibleAt, receiveCount,
    }));
  }
}

interface MutableTask extends Omit<StoredTask, "leases"> {
  leases: Lease[];
}

export class MemoryLeaseStore implements LeaseStore {
  private readonly events = new Map<string, { drill: Drill; tasks: Map<string, MutableTask> }>();
  private readonly locks = new Map<string, Promise<void>>();
  failNextInsert = false;

  async withEventLock<T>(eventId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(eventId);
    let release!: () => void;
    const lock = new Promise<void>((resolve) => { release = resolve; });
    this.locks.set(eventId, lock);
    await previous;
    try {
      return await action();
    } finally {
      if (this.locks.get(eventId) === lock) this.locks.delete(eventId);
      release();
    }
  }

  async createDrill(drill: Drill, tasks: readonly TaskSeed[]) {
    if (this.events.has(drill.eventId)) throw new Error("Drill already exists");
    this.events.set(drill.eventId, {
      drill: { ...drill },
      tasks: new Map(tasks.map((task) => [task.id, { ...task, leases: [], completion: null, deadLettered: false }])),
    });
  }

  async readDrill(eventId: string) {
    const drill = this.events.get(eventId)?.drill;
    return drill ? { ...drill } : null;
  }

  async readTask(eventId: string, taskId: string) {
    const task = this.events.get(eventId)?.tasks.get(taskId);
    return task ? structuredClone(task) : null;
  }

  async listTasks(eventId: string) {
    return Array.from(this.events.get(eventId)?.tasks.values() ?? [], (task) => structuredClone(task));
  }

  async insertLease(eventId: string, taskId: string, lease: Lease, now: number) {
    if (this.failNextInsert) {
      this.failNextInsert = false;
      throw new Error("Injected lease insert failure");
    }
    const task = this.task(eventId, taskId);
    if (lease.expiresAt <= now || task.completion || task.leases.some((prior) => prior.expiresAt > now)) {
      throw new Error("Lease uniqueness or validity conflict");
    }
    task.leases.push({ ...lease });
  }

  async updateLeaseReceipt(eventId: string, taskId: string, leaseId: number, receipt: string) {
    const lease = this.task(eventId, taskId).leases.find((entry) => entry.id === leaseId);
    if (!lease) throw new Error("Unknown lease");
    lease.receipt = receipt;
  }

  async writeCompletion(eventId: string, taskId: string, completion: Completion) {
    this.task(eventId, taskId).completion = { ...completion };
  }

  async setDeadLettered(eventId: string, taskId: string, value: boolean) {
    this.task(eventId, taskId).deadLettered = value;
  }

  fork() {
    const copy = new MemoryLeaseStore();
    for (const [eventId, event] of this.events) copy.events.set(eventId, structuredClone(event));
    copy.failNextInsert = this.failNextInsert;
    return copy;
  }

  private task(eventId: string, taskId: string) {
    const task = this.events.get(eventId)?.tasks.get(taskId);
    if (!task) throw new Error("Unknown task");
    return task;
  }
}
