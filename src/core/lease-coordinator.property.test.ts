import { mkdirSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import { expect, test } from "vitest";
import { createLeaseCoordinator } from "./lease-coordinator";
import type { BoardRow } from "./lease-coordinator";
import replayFixture from "./lease-counterexample.json";
import { MemoryLeaseStore, SimulatedSqs } from "./lease-test-adapters";
import { initialState, LeaseModel } from "./lease-test-model";
import type { Action, ActionResult, InitialState } from "./lease-test-model";

interface RunInput {
  initialState: InitialState;
  actions: Action[];
}

interface Frame {
  action: Action;
  outcome: ActionResult;
  liveCounts: Map<string, number>;
  rows: BoardRow[];
  dispatch: Set<string>;
  model: LeaseModel;
}

function leasedTask({ outcome }: Frame) {
  return outcome && !Array.isArray(outcome) && typeof outcome === "object" && outcome.status === "leased"
    ? outcome.taskId : null;
}

const invariants = {
  "P1(a)": ({ liveCounts }: Frame) => Array.from(liveCounts.values()).every((count) => count <= 1),
  "P1(b)": ({ rows, model }: Frame) => rows.length === model.tasks.length && model.tasks.every((task) => {
    const matching = rows.filter((row) => row.id === task.seed.id);
    return matching.length === 1 && ["pending", "leased", "completed", "referred"].includes(matching[0].state);
  }),
  "P1(c)": (frame: Frame) => !frame.model.tasks.some((task) => task.closedBy !== null && task.seed.id === leasedTask(frame)),
  "P3(a)": ({ rows, model }: Frame) => model.tasks.every((task) => (
    rows.find((row) => row.id === task.seed.id)?.missedLeases === model.misses(task)
  )),
  "P3(b)": (frame: Frame) => frame.model.tasks.every((task) => {
    const referred = frame.model.misses(task) >= 3;
    return (frame.rows.find((row) => row.id === task.seed.id)?.state === "referred") === referred
      && (!referred || leasedTask(frame) !== task.seed.id);
  }),
  "P3(c)": ({ rows, model }: Frame) => model.hadEarlyRedriveCause || !rows.some((row) => row.state === "pending" && row.needsReview),
  "P3(d)": ({ action, rows, dispatch }: Frame) => action.kind !== "board" || rows.every((row) => (
    row.state !== "pending" || row.needsReview || dispatch.has(row.id)
  )),
};

type Invariant = keyof typeof invariants;

function violations(frame: Frame) {
  return Object.keys(invariants).filter((name) => !invariants[name as Invariant](frame));
}

async function replay(input: RunInput, inspect: (frame: Frame) => boolean, coverage?: Set<string>): Promise<boolean> {
  const model = new LeaseModel(input.initialState);
  const { drill } = input.initialState;
  const { eventId, queueGroupId } = drill;
  let time = input.initialState.now;
  const now = () => time;
  const queue = new SimulatedSqs(now);
  const store = new MemoryLeaseStore();
  const coordinator = createLeaseCoordinator({ queue, store, now });
  const endsAt = input.initialState.now + input.initialState.drillMs;
  if ((await coordinator.startDrill({ ...drill, endsAt })).endsAt !== model.endsAt) return false;

  for (const action of input.actions) {
    let outcome: ActionResult;
    switch (action.kind) {
      case "advance":
        time += action.ms;
        break;
      case "duplicate":
        outcome = queue.injectDuplicate(queueGroupId, drill.tasks[action.task].id);
        break;
      case "claim":
      case "failed-insert":
        store.failNextInsert = action.kind === "failed-insert";
        outcome = await coordinator.claimNext(eventId, action.team);
        store.failNextInsert = false;
        break;
      case "complete":
      case "failed-delete":
        queue.failNextDelete = action.kind === "failed-delete";
        outcome = await coordinator.complete(model.finishInput(action));
        queue.failNextDelete = false;
        break;
      case "board":
        outcome = await coordinator.readBoard(eventId);
        break;
      case "restore":
        outcome = await coordinator.returnToDispatch(eventId, drill.tasks[action.task].id);
        break;
    }
    const expected = model.step(action);
    const tasks = await store.listTasks(eventId);
    const messages = queue.inspect(queueGroupId);
    // The board probe reconciles a copy so it does not add a board event to the generated sequence.
    const rows = Array.isArray(outcome) ? outcome : await createLeaseCoordinator({
      queue: queue.fork(), store: store.fork(), now,
    }).readBoard(eventId);
    const liveCounts = new Map(tasks.map((task) => [task.id, task.completion ? 0 : task.leases.filter((lease) => lease.expiresAt > time).length]));
    const dispatch = new Set(messages.filter((message) => message.kind === "dispatch").map((message) => message.taskId));
    if (!inspect({ action, outcome, liveCounts, rows, dispatch, model })) return false;
    if (!isDeepStrictEqual(outcome, expected) || !isDeepStrictEqual(rows, model.projectedBoard())) return false;
    const ledger = tasks.map((task) => ({
      id: task.id, closedBy: task.completion?.leaseId ?? null, review: task.deadLettered,
      cleanupPending: task.completion?.cleanupReceipt != null,
      leases: task.leases.map(({ id, teamId, expiresAt }) => ({ id, teamId, expiresAt })),
    }));
    const expectedLedger = model.tasks.map(({ seed, closedBy, review, cleanupPending, leases }) => ({
      id: seed.id, closedBy, review, cleanupPending, leases,
    }));
    if (!isDeepStrictEqual(ledger, expectedLedger)) return false;
    const inbox = messages.map(({ taskId, kind, receiveCount, visibleAt }) => ({ taskId, kind, receiveCount, visibleAt }));
    const expectedInbox = model.tasks.flatMap(({ seed, letter }) => letter ? [{ seed, letter }] : [])
      .sort((a, b) => a.letter.order - b.letter.order)
      .map(({ seed, letter }) => ({ taskId: seed.id, kind: letter.lane, receiveCount: letter.attempts, visibleAt: letter.nextAt }));
    if (!isDeepStrictEqual(inbox, expectedInbox)) return false;

    coverage?.add(`${drill.tasks.length} tasks`);
    coverage?.add(action.kind);
    if (outcome === true) coverage?.add(`${action.kind} applied`);
    if (outcome && !Array.isArray(outcome) && typeof outcome === "object") {
      coverage?.add(outcome.status);
      if (outcome.status === "completed" && outcome.cleanupPending) coverage?.add("delete failed after completion");
    }
    if (rows.some((row) => row.state === "referred")) coverage?.add("referred");
    if (rows.some((row) => row.state === "pending" && row.needsReview)) coverage?.add("needs review");
  }
  return true;
}

const teamArb = fc.constantFrom("A", "B");
function actionsFor(taskCount: number) {
  const task = fc.integer({ min: 0, max: taskCount - 1 });
  return fc.array(fc.oneof(
    fc.record({ kind: fc.constantFrom("claim" as const, "failed-insert" as const), team: teamArb }),
    fc.record({ kind: fc.constantFrom("complete" as const, "failed-delete" as const), task, team: teamArb, previous: fc.boolean() }),
    fc.record({ kind: fc.constantFrom("duplicate" as const, "restore" as const), task }),
    fc.record({ kind: fc.constant("advance" as const), ms: fc.oneof(
      fc.constantFrom(0, 29_000, 29_500, 29_999, 30_000, 30_001, 60_000, 1_800_000),
      fc.integer({ min: 0, max: 60_000 }),
    ) }),
    fc.constant({ kind: "board" } as const),
  ), { maxLength: 30, size: "large" });
}

const take = { kind: "claim", team: "A" } as const;
const expire = { kind: "advance", ms: 30_000 } as const;
const board = { kind: "board" } as const;
const fail = { kind: "failed-insert", team: "A" } as const;
const finish = { kind: "complete", task: 0, team: "A", previous: false } as const;
const referral = [take, expire, take, expire, take, expire];
const review = [fail, fail, fail, take, board, { kind: "restore", task: 0 }, take] satisfies Action[];
const seed = 20_261_219;

function saveFailure(input: RunInput, counterexamplePath: string, failedInvariants: string[]) {
  mkdirSync("test-results", { recursive: true });
  writeFileSync("test-results/mudlease-lease-counterexample.json", JSON.stringify({
    initialState: input.initialState, shrunkActions: input.actions, seed, counterexamplePath,
    expected: "Seam A matches the independent model at each step", failedInvariants,
  }, null, 2) + "\n");
}

test("P1/P3 compare each generated step with the independent model", async () => {
  const coverage = new Set<string>();
  const numRuns = 1_000;
  const inputArb = fc.integer({ min: 1, max: 3 }).chain((count) => (
    actionsFor(count).map((actions): RunInput => ({ initialState: initialState(count), actions }))
  ));
  const details = await fc.check(fc.asyncProperty(inputArb, (input) => (
    replay(input, (frame) => violations(frame).length === 0, coverage)
  )), { seed, numRuns, examples: [
    [{ initialState: initialState(1), actions: review }],
    [{ initialState: initialState(1), actions: [...referral, take, board] }],
    [{ initialState: initialState(1), actions: [take, { kind: "duplicate", task: 0 }, take,
      { ...finish, kind: "failed-delete" }, expire, take, board] }],
  ] });
  if (details.failed) {
    if (details.counterexample) {
      const [input] = details.counterexample;
      let failedInvariants: string[] = [];
      try {
        await replay(input, (frame) => {
          failedInvariants = violations(frame);
          return failedInvariants.length === 0;
        });
      } finally {
        saveFailure(input, details.counterexamplePath, failedInvariants);
      }
    }
    throw new Error(fc.defaultReportMessage(details));
  }
  console.info(JSON.stringify({ seed: details.seed, numRuns, passed: details.numRuns, coverage: [...coverage].sort() }));
  for (const witness of ["1 tasks", "2 tasks", "3 tasks", "claim", "advance", "board", "complete", "duplicate applied",
    "storage-error", "delete failed after completion", "referred", "needs review", "restore applied", "ended", "rejected"]) {
    expect(coverage.has(witness), witness).toBe(true);
  }
}, 15_000);

const calibrations: Record<Invariant, { actions: Action[]; corrupt: (frame: Frame) => Frame }> = {
  "P1(a)": { actions: [take], corrupt: (frame) => ({ ...frame, liveCounts: new Map([["house-1", 2]]) }) },
  "P1(b)": { actions: [take], corrupt: (frame) => ({ ...frame, rows: [frame.rows[0], frame.rows[0]] }) },
  "P1(c)": { actions: [take, finish, take], corrupt: (frame) => ({ ...frame,
    outcome: { status: "leased", taskId: "house-1", leaseId: 2, expiresAt: 30_000, teamId: "A" },
  }) },
  "P3(a)": { actions: [take, expire], corrupt: (frame) => ({ ...frame, rows: [{ ...frame.rows[0], missedLeases: 0 }] }) },
  "P3(b)": { actions: referral, corrupt: (frame) => ({ ...frame,
    rows: [{ id: "house-1", missedLeases: 3, state: "pending", needsReview: false }],
  }) },
  "P3(c)": { actions: [board], corrupt: (frame) => ({ ...frame,
    rows: [{ id: "house-1", missedLeases: 0, state: "pending", needsReview: true }],
  }) },
  "P3(d)": { actions: [board], corrupt: (frame) => ({ ...frame, dispatch: new Set() }) },
};

test.each(Object.keys(calibrations) as Invariant[])("%s detects only its own test-local mutation", async (name) => {
  const { actions, corrupt } = calibrations[name];
  const input = { initialState: initialState(1), actions };
  let observed: string[] = [];
  let step = 0;
  expect(await replay(input, (frame) => {
    if (++step !== actions.length) return violations(frame).length === 0;
    expect(violations(frame)).toEqual([]);
    observed = violations(corrupt(frame));
    return observed.length === 0;
  })).toBe(false);
  expect(observed).toEqual([name]);
  console.info(JSON.stringify({ mutation: name, result: "RED", violated: observed }));
});

test("shrinks a known-bad P3(d) trace and replays the saved fixture", async () => {
  const initial = initialState(1);
  const fixture: RunInput = {
    initialState: replayFixture.initialState as InitialState,
    actions: replayFixture.shrunkActions as Action[],
  };
  expect(fixture.initialState).toEqual(initial);
  expect(fixture.actions).toEqual([board]);
  const details = await fc.check(fc.asyncProperty(fc.array(fc.constant(board), { minLength: 1, maxLength: 30, size: "max" }),
    (actions) => replay({ initialState: initial, actions }, (frame) => violations(calibrations["P3(d)"].corrupt(frame)).length === 0),
  ), { seed, numRuns: 30 });
  expect(details.failed).toBe(true);
  expect(details.numShrinks).toBeGreaterThan(0);
  expect(details.counterexample).toEqual([replayFixture.shrunkActions]);
  expect(await replay(fixture, (frame) => violations(frame).length === 0)).toBe(true);
  let observed: string[] = [];
  expect(await replay(fixture, (frame) => {
    observed = violations(calibrations["P3(d)"].corrupt(frame));
    return observed.length === 0;
  })).toBe(false);
  expect(observed).toEqual(replayFixture.expectedViolations);
  console.info(JSON.stringify({ seed: details.seed, shrinks: details.numShrinks, replayed: observed }));
});
