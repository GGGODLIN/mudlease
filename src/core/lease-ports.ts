export interface TaskSeed {
  id: string;
  address: string;
  phone: string;
}

export interface StartDrill {
  eventId: string;
  // The caller reserves an exclusive queue group before publishing the drill.
  queueGroupId: string;
  tasks: readonly TaskSeed[];
}

export interface Drill {
  eventId: string;
  queueGroupId: string;
  endsAt: number;
}

export interface WorkMessage {
  eventId: string;
  taskId: string;
}

export type QueueKind = "dispatch" | "dead-letter";

export interface Delivery extends WorkMessage {
  messageId: string;
  receipt: string;
  receivedAt: number;
  approximateReceiveCount: number;
}

export interface WorkQueue {
  send(queueGroupId: string, message: WorkMessage): Promise<void>;
  receive(queueGroupId: string, kind: QueueKind, visibilitySeconds: number): Promise<Delivery | null>;
  changeVisibility(queueGroupId: string, receipt: string, visibilitySeconds: number): Promise<void>;
  delete(queueGroupId: string, kind: QueueKind, receipt: string): Promise<void>;
}

export interface Lease {
  id: number;
  teamId: string;
  messageId: string;
  receipt: string;
  expiresAt: number;
}

export interface Completion {
  leaseId: number;
  report: string;
  cleanupReceipt: string | null;
}

export interface StoredTask extends TaskSeed {
  leases: readonly Lease[];
  completion: Completion | null;
  deadLettered: boolean;
}

export interface LeaseStore {
  // Serialize operations per event. Each write must be durable before its promise resolves.
  withEventLock<T>(eventId: string, action: () => Promise<T>): Promise<T>;
  createDrill(drill: Drill, tasks: readonly TaskSeed[]): Promise<void>;
  readDrill(eventId: string): Promise<Drill | null>;
  readTask(eventId: string, taskId: string): Promise<StoredTask | null>;
  listTasks(eventId: string): Promise<readonly StoredTask[]>;
  // Storage must enforce uniqueness at commit time as well.
  insertLease(eventId: string, taskId: string, lease: Lease, now: number): Promise<void>;
  updateLeaseReceipt(eventId: string, taskId: string, leaseId: number, receipt: string): Promise<void>;
  writeCompletion(eventId: string, taskId: string, completion: Completion): Promise<void>;
  setDeadLettered(eventId: string, taskId: string, value: boolean): Promise<void>;
}
