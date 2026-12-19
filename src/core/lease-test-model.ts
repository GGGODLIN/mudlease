import type { BoardRow, ClaimResult, FinishResult } from "./lease-coordinator";
import type { StartDrill, TaskSeed } from "./lease-ports";

export type Action =
  | { kind: "claim" | "failed-insert"; team: string }
  | { kind: "complete" | "failed-delete"; task: number; team: string; previous: boolean }
  | { kind: "advance"; ms: number }
  | { kind: "duplicate" | "restore"; task: number }
  | { kind: "board" };

export interface InitialState {
  now: number;
  drill: Omit<StartDrill, "endsAt">;
  teams: readonly string[];
  leaseMs: number;
  drillMs: number;
  maxReceives: number;
  initialStore: "empty";
  initialQueues: "empty";
  initialFaults: "off";
}

export function initialState(taskCount: number): InitialState {
  return {
    now: 0, teams: ["A", "B"], leaseMs: 30_000, drillMs: 1_800_000, maxReceives: 3,
    initialStore: "empty", initialQueues: "empty", initialFaults: "off",
    drill: {
      eventId: "drill", queueGroupId: "group",
      tasks: Array.from({ length: taskCount }, (_, index) => ({
        id: `house-${index + 1}`, address: `Example street ${index + 1}`, phone: `000-00${index + 1}`,
      })),
    },
  };
}

interface ModelLease {
  id: number;
  teamId: string;
  expiresAt: number;
}

interface Letter {
  order: number;
  nextAt: number;
  attempts: number;
  forced: boolean;
  lane: "dispatch" | "dead-letter";
}

interface ModelTask {
  seed: TaskSeed;
  leases: ModelLease[];
  closedBy: number | null;
  review: boolean;
  cleanupPending: boolean;
  letter: Letter | null;
}

export type ActionResult = ClaimResult | FinishResult | BoardRow[] | boolean | undefined;
export const report = "Cleared";

export class LeaseModel {
  now: number;
  readonly tasks: ModelTask[];
  readonly endsAt: number;
  hadEarlyRedriveCause = false;
  private nextOrder = 0;

  constructor(private readonly initial: InitialState) {
    this.now = initial.now;
    this.endsAt = initial.now + initial.drillMs;
    this.tasks = initial.drill.tasks.map((seed) => ({
      seed, leases: [], closedBy: null, review: false, cleanupPending: false, letter: this.newLetter(),
    }));
  }

  private newLetter(): Letter {
    return { order: this.nextOrder++, nextAt: this.now, attempts: 0, forced: false, lane: "dispatch" };
  }

  misses(task: ModelTask) {
    return task.leases.reduce((total, lease) => total + Number(lease.expiresAt <= this.now && task.closedBy !== lease.id), 0);
  }

  live(task: ModelTask) {
    if (task.closedBy !== null) return [];
    return task.leases.filter(({ expiresAt }) => this.now < expiresAt);
  }

  private row(task: ModelTask, review = task.review): BoardRow {
    const row = { id: task.seed.id, missedLeases: this.misses(task) };
    const [live] = this.live(task);
    const completed = task.closedBy === null ? undefined : task.leases.find((lease) => lease.id === task.closedBy);
    if (completed) return { ...row, state: "completed", teamId: completed.teamId, report };
    if (row.missedLeases >= 3) return { ...row, state: "referred", reason: "lease-expired" };
    if (live) return { ...row, state: "leased", teamId: live.teamId, expiresAt: live.expiresAt };
    return { ...row, state: "pending", needsReview: review };
  }

  projectedBoard() {
    return this.tasks.map((task) => this.row(task, task.review || task.letter?.lane === "dead-letter"));
  }

  finishInput(action: Extract<Action, { kind: "complete" | "failed-delete" }>) {
    const task = this.tasks[action.task];
    return { eventId: this.initial.drill.eventId, taskId: task.seed.id, teamId: action.team,
      leaseId: Math.max(0, task.leases.length - Number(action.previous)), report };
  }

  step(action: Action): ActionResult {
    switch (action.kind) {
      case "advance":
        this.now += action.ms;
        return;
      case "duplicate": {
        const letter = this.tasks[action.task].letter;
        if (letter?.lane !== "dispatch" || letter.attempts === 0 || letter.nextAt <= this.now) return false;
        letter.forced = true;
        this.hadEarlyRedriveCause = true;
        return true;
      }
      case "failed-insert":
      case "claim":
        return this.claim(action.team, action.kind === "failed-insert");
      case "failed-delete":
      case "complete": {
        const task = this.tasks[action.task];
        const input = this.finishInput(action);
        const owner = this.live(task).some((lease) => lease.teamId === input.teamId && lease.id === input.leaseId);
        if (!owner || this.now >= this.endsAt) return { status: "rejected" };
        task.closedBy = input.leaseId;
        task.cleanupPending = action.kind === "failed-delete";
        if (!task.cleanupPending && task.letter?.lane === "dispatch") task.letter = null;
        return { status: "completed", cleanupPending: task.cleanupPending };
      }
      case "board":
        for (const task of this.tasks) {
          if (task.letter?.lane === "dead-letter") {
            task.review = true;
            task.letter = null;
          }
          if (task.cleanupPending) {
            task.letter = null;
            task.cleanupPending = false;
          }
        }
        return this.projectedBoard();
      case "restore": {
        const task = this.tasks[action.task];
        const row = this.row(task);
        if (this.now >= this.endsAt || row.state !== "pending" || !row.needsReview) return false;
        task.letter = this.newLetter();
        task.review = false;
        return true;
      }
    }
  }

  private claim(teamId: string, failInsert: boolean): ClaimResult {
    if (this.now >= this.endsAt) return { status: "ended" };
    const ready = this.tasks.flatMap((task) => {
      const letter = task.letter;
      return letter?.lane === "dispatch" && (letter.nextAt <= this.now || letter.forced) ? [{ task, letter }] : [];
    }).sort((a, b) => a.letter.order - b.letter.order);

    for (const { task, letter } of ready) {
      letter.forced = false;
      if (letter.attempts === this.initial.maxReceives) {
        letter.lane = "dead-letter";
        letter.nextAt = this.now;
        continue;
      }
      letter.attempts++;
      const [owner] = this.live(task);
      if (owner) {
        letter.nextAt = this.now + Math.ceil((owner.expiresAt - this.now) / 1_000) * 1_000;
        return { status: "empty", deferred: { taskId: task.seed.id, expiresAt: owner.expiresAt } };
      }
      const row = this.row(task);
      if (row.state !== "pending" || row.needsReview) {
        task.letter = null;
        task.cleanupPending = false;
        continue;
      }
      if (failInsert) {
        this.hadEarlyRedriveCause = true;
        letter.nextAt = this.now;
        return { status: "storage-error" };
      }
      const id = task.leases.length + 1;
      letter.nextAt = this.now + this.initial.leaseMs;
      task.leases.push({ id, expiresAt: letter.nextAt, teamId });
      return { status: "leased", taskId: task.seed.id, teamId, expiresAt: letter.nextAt, leaseId: id };
    }
    return { status: "empty" };
  }
}
