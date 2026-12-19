import { createDrillHttp, DrillError, type Member } from "../server/drill-http";
import { sqsRequest } from "../server/drill-sqs";
import { POST } from "../app/api/drills/[action]/route";
import { expect, test, vi } from "vitest";
import { MemoryLeaseStore, SimulatedSqs } from "./lease-test-adapters";

const actions = ["claim", "complete", "board", "return", "end"] as const;
type Action = (typeof actions)[number] | "start" | "adopt";
const officer: Member = { accountId: "officer-a", eventId: "drill-a", role: "officer" };
const alpha: Member = { accountId: "team-a", eventId: "drill-a", role: "team_a" };
const beta: Member = { accountId: "team-b", eventId: "drill-a", role: "team_b" };
const otherOfficer: Member = { accountId: "other-officer", eventId: "drill-b", role: "officer" };
const otherTeam: Member = { accountId: "other-team", eventId: "drill-b", role: "team_a" };
const tokenFor = (accountId: string) => `fake.${accountId}.token`;
const contact = { address: "Fictional Test Road 42", phone: "000-123-432" };
const task = { id: "house-1", ...contact };
const report = "House cleared";
const dispatch = "01";
const expectedFull = "目前演練名額已滿，請稍後再試";

type Fixture = Awaited<ReturnType<typeof setup>>;
const bound = vi.hoisted(() => ({ implementations: new WeakMap<Request, (request: Request, action: string) => Promise<Response>>() }));
vi.mock("../server/drill-backend", () => ({
  drillHttp: (request: Request, action: string) => bound.implementations.get(request)!(request, action),
}));

async function setup({ pendingReview = false, activeLease = false, full = false } = {}) {
  let at = 15_000;
  let expires = at + 1_800_000;
  let ended = false;
  const now = () => at;
  const queue = new SimulatedSqs(now);
  const store = new MemoryLeaseStore();
  await store.createDrill({ eventId: officer.eventId, queueGroupId: dispatch, endsAt: expires }, [task]);
  await store.createDrill({ eventId: otherOfficer.eventId, queueGroupId: "02", endsAt: expires }, [task]);
  await queue.send(dispatch, { eventId: officer.eventId, taskId: task.id });
  await queue.send("02", { eventId: otherOfficer.eventId, taskId: task.id });
  if (activeLease) {
    const delivery = await queue.receive(dispatch, "dispatch", 30);
    if (!delivery) throw new Error("Expected seeded delivery");
    await store.insertLease(officer.eventId, task.id, {
      id: 1, teamId: alpha.accountId, messageId: delivery.messageId, receipt: delivery.receipt, expiresAt: now() + 30_000,
    }, now());
  }
  if (pendingReview) {
    await store.setDeadLettered(officer.eventId, task.id, true);
    const delivery = await queue.receive(dispatch, "dispatch", 30);
    if (!delivery) throw new Error("Expected seeded delivery");
    await queue.delete(dispatch, "dispatch", delivery.receipt);
  }
  const queueCalls = (['receive', 'send', 'delete', 'changeVisibility'] as const).map((key) => vi.spyOn(queue, key));
  const writes = (['insertLease', 'updateLeaseReceipt', 'writeCompletion', 'setDeadLettered'] as const)
    .map((key) => vi.spyOn(store, key));
  const logs: string[] = [];
  const bodyWrites = vi.fn();
  const accounts: Member[] = [officer, alpha, beta, otherOfficer, otherTeam];
  const purge = vi.fn(async () => {
    while (true) {
      const delivery = await queue.receive(dispatch, "dispatch", 0);
      if (!delivery) break;
      await queue.delete(dispatch, "dispatch", delivery.receipt);
    }
  });
  const start = vi.fn(async () => {
    if (full) return null;
    bodyWrites("reserve");
    bodyWrites("create-accounts");
    await queue.send("03", { eventId: "new-drill", taskId: task.id });
    return { eventId: "new-drill", endsAt: expires, panels: {
      officer: { email: "officer@example.invalid", password: "officer-fake-secret" },
      team_a: { email: "team-a@example.invalid", password: "a-fake-secret" },
      team_b: { email: "team-b@example.invalid", password: "b-fake-secret" },
    } };
  });
  const cleanup = vi.fn(async (eventId?: string) => {
    if (eventId !== officer.eventId || now() < expires) return false;
    ended = true;
    await purge();
    bodyWrites("clear-drill");
    return true;
  });
  const end = vi.fn(async () => {
    expires = now();
    await cleanup(officer.eventId);
  });
  const contactFor = vi.fn(async (token: string, eventId: string, id: string) => {
    const stored = await store.readTask(eventId, id);
    if (!ended && stored?.leases.some((lease) => tokenFor(lease.teamId) === token && lease.expiresAt > now())
      && !stored.completion) return contact;
    return null;
  });
  const member = vi.fn(async (token: string) => {
    const found = accounts.find((entry) => tokenFor(entry.accountId) === token);
    return found ?? null;
  });
  const board = vi.fn(async (token: string, eventId: string) => {
    if (token !== tokenFor(officer.accountId) || eventId !== officer.eventId) throw new Error("Wrong board JWT");
    return (await store.listTasks(eventId)).map((entry) => ({
      ...entry, householdId: "household-1", contact, statements: [], needDescription: null,
    }));
  });
  const ownsLease = async (token: string, actor: Member, id: string, leaseId: number) => {
    if (tokenFor(actor.accountId) !== token) return false;
    const stored = await store.readTask(actor.eventId, id);
    return !stored?.completion && Boolean(stored?.leases.some((lease) => (
      lease.id === leaseId && lease.teamId === actor.accountId && lease.expiresAt > now()
    )));
  };
  let chosen = "dispatcher";
  const adopt = vi.fn(async (_actor: Member, _householdId: string, sourceId: string) => {
    bodyWrites("adopt");
    chosen = sourceId;
  });
  const deps = {
    queue, store: () => store, now, start, end, cleanup, ownsLease, adopt,
    sweep: async () => ({ cleaned: 0, failures: [] }),
    member, contact: contactFor, board, log: (message: string) => logs.push(message),
  };
  const handler = createDrillHttp(deps);
  async function call(action: Action, accountId?: string, data: object = {}) {
    const request = new Request(`http://localhost/api/drills/${action}`, {
      method: "POST",
      headers: accountId ? { authorization: `Bearer ${tokenFor(accountId)}` } : {},
      body: JSON.stringify({ eventId: officer.eventId, taskId: task.id, leaseId: 1, report, ...data }),
    });
    bound.implementations.set(request, handler);
    const response = await POST(request, { params: Promise.resolve({ action }) });
    return { code: response.status, response, data: await response.json().catch(() => null) };
  }
  return { call, logs, queue, store, queueCalls, writes, start, end, bodyWrites, contactFor, board,
    advance: (ms: number) => { at += ms; }, isEnded: () => ended, chosen: () => chosen, adopt };
}

function expectCallCounts(fixture: Fixture, expected: { sqs: boolean; admin: boolean }) {
  const sqs = fixture.queueCalls.reduce((total, mock) => total + mock.mock.calls.length, 0);
  const admin = [...fixture.writes, fixture.bodyWrites].reduce((total, mock) => total + mock.mock.calls.length, 0);
  expect({ sqs: sqs > 0, admin: admin > 0 }).toEqual(expected);
}

const reject = [
  ...[undefined, "bad", otherOfficer.accountId, otherTeam.accountId].flatMap((account) => actions.map((action) => ({ account, action }))),
  ...(["board", "return", "end", "complete"] as const).map((action) => ({ account: beta.accountId, action })),
  ...(["claim", "complete"] as const).map((action) => ({ account: officer.accountId, action })),
];

for (const { account, action } of reject) {
  test(`denies ${String(account)} ${action} before SQS or a managed write`, async () => {
    const fixture = await setup({ activeLease: action === "complete", pendingReview: action === "return" });
    const snapshots = [fixture.queue.inspect(dispatch), await fixture.store.readTask(officer.eventId, task.id)];
    const result = await fixture.call(action, account);
    expect.soft(result.code).toBe(account === undefined || account === "bad" ? 401 : 403);
    expectCallCounts(fixture, { sqs: false, admin: false });
    expect([fixture.queue.inspect(dispatch), await fixture.store.readTask(officer.eventId, task.id)]).toEqual(snapshots);
  });
}

test("only the same-drill officer can adopt a pre-seeded household statement", async () => {
  const fixture = await setup();
  const choice = { householdId: "house-1", sourceId: "resident" };
  for (const [actor, status] of [[undefined, 401], ["bad", 401], [otherOfficer.accountId, 403],
    [otherTeam.accountId, 403], [alpha.accountId, 403], [beta.accountId, 403]] as const) {
    expect.soft((await fixture.call("adopt", actor, choice)).code).toBe(status);
    expect.soft(fixture.chosen()).toBe("dispatcher");
    expectCallCounts(fixture, { sqs: false, admin: false });
  }
  const accepted = await fixture.call("adopt", officer.accountId, choice);
  expect.soft(accepted.code).toBe(200);
  expect.soft(accepted.data).toMatchObject({ status: "adopted", ...choice, requestId: expect.any(String) });
  expect.soft(fixture.adopt).toHaveBeenCalledExactlyOnceWith(officer, "house-1", "resident");
  expect(fixture.chosen()).toBe("resident");
  expectCallCounts(fixture, { sqs: false, admin: true });
});

test("starts a drill with 3 individual, no-store panel credentials; full pool has no creation side effect", async () => {
  const fixture = await setup();
  const started = await fixture.call("start");
  expect.soft(started.code).toBe(201);
  expect.soft(started.response.headers.get("cache-control")).toBe("private, no-store");
  expect.soft(started.data).toMatchObject({ eventId: "new-drill", endsAt: 1_815_000, panels: {
    officer: { email: "officer@example.invalid", password: "officer-fake-secret" },
    team_a: { email: "team-a@example.invalid", password: "a-fake-secret" },
    team_b: { email: "team-b@example.invalid", password: "b-fake-secret" },
  } });
  expect.soft(fixture.queue.inspect("03")).toMatchObject([{ taskId: task.id, eventId: "new-drill" }]);
  expectCallCounts(fixture, { sqs: true, admin: true });
  const busy = await setup({ full: true });
  const refused = await busy.call("start");
  expect.soft(refused.code).toBe(409);
  expect.soft(refused.data?.error?.message).toBe(expectedFull);
  expectCallCounts(busy, { sqs: false, admin: false });
});

test("two teams receive only one lease, the holder reads contact with its JWT, and expiry allows handoff", async () => {
  const fixture = await setup();
  const claimed = await fixture.call("claim", alpha.accountId);
  expect.soft(claimed.code).toBe(200);
  expect.soft(claimed.data).toMatchObject({ status: "leased", taskId: task.id, teamId: alpha.accountId, expiresAt: 45_000, leaseId: 1, contact });
  expect.soft(fixture.contactFor).toHaveBeenCalledWith(tokenFor(alpha.accountId), officer.eventId, task.id);
  expectCallCounts(fixture, { sqs: true, admin: true });
  expect.soft((await fixture.call("claim", beta.accountId)).data).toMatchObject({ status: "empty" });
  fixture.advance(30_000);
  expect((await fixture.call("claim", beta.accountId)).data).toMatchObject({
    status: "leased", taskId: task.id, teamId: beta.accountId, leaseId: 2, expiresAt: 75_000, contact,
  });
});

test("only the holder can complete and the officer board reads fields with the officer JWT", async () => {
  const fixture = await setup({ activeLease: true });
  const result = await fixture.call("complete", alpha.accountId);
  expect.soft(result.code).toBe(200);
  expect.soft(result.data).toMatchObject({ status: "completed", cleanupPending: false });
  expectCallCounts(fixture, { sqs: true, admin: true });
  const board = await fixture.call("board", officer.accountId);
  expect.soft(board.code).toBe(200);
  expect.soft(fixture.board).toHaveBeenCalledWith(tokenFor(officer.accountId), officer.eventId);
  expect(board.data).toMatchObject({ rows: [{ id: task.id, state: "completed", teamId: alpha.accountId, report, contact }] });
});

test("third expiry after three claims sends the task to DLQ and reconciles the board", async () => {
  const fixture = await setup();
  for (let id = 1; id <= 3; id++) {
    expect.soft((await fixture.call("claim", alpha.accountId)).data).toMatchObject({ status: "leased", leaseId: id });
    fixture.advance(30_000);
  }
  expect.soft((await fixture.call("claim", beta.accountId)).data).toMatchObject({ status: "empty" });
  expect.soft(fixture.queue.inspect(dispatch)).toMatchObject([{ kind: "dead-letter", taskId: task.id }]);
  expect((await fixture.call("board", officer.accountId)).data).toMatchObject({ rows: [{
    id: task.id, missedLeases: 3, state: "referred", reason: "lease-expired", contact,
  }] });
});

test("three failed database inserts are reconciled as pending review and the officer returns the task", async () => {
  const fixture = await setup();
  for (let n = 0; n < 3; n++) {
    fixture.store.failNextInsert = true;
    const result = await fixture.call("claim", alpha.accountId);
    expect.soft(result.code).toBe(502);
    expect.soft(result.data).toMatchObject({ error: { code: "DATABASE_WRITE_FAILED" }, requestId: expect.any(String) });
  }
  expect.soft((await fixture.call("claim", alpha.accountId)).data).toMatchObject({ status: "empty" });
  expect.soft((await fixture.call("board", officer.accountId)).data).toMatchObject({ rows: [{
    id: task.id, state: "pending", needsReview: true, missedLeases: 0, contact,
  }] });
  expect.soft((await fixture.call("return", officer.accountId)).data).toMatchObject({ status: "returned", taskId: task.id });
  expect.soft(fixture.queue.inspect(dispatch)).toMatchObject([{ taskId: task.id, receiveCount: 0 }]);
  expect((await fixture.call("claim", beta.accountId)).data).toMatchObject({ status: "leased", taskId: task.id, leaseId: 1 });
});

test("end returns conflict rather than success when the operation lock is still held", async () => {
  const fixture = await setup();
  expect(fixture.queue.inspect(dispatch)).toMatchObject([{ eventId: officer.eventId, taskId: task.id }]);
  fixture.end.mockRejectedValueOnce(new DrillError(409, "DRILL_BUSY"));
  const blocked = await fixture.call("end", officer.accountId);
  expect.soft(blocked.code).toBe(409);
  expect.soft(blocked.data).toMatchObject({ error: { code: "DRILL_BUSY" }, requestId: expect.any(String) });
  expect.soft(fixture.queue.inspect(dispatch)).toMatchObject([{ eventId: officer.eventId, taskId: task.id }]);
  expectCallCounts(fixture, { sqs: false, admin: false });
  expect((await fixture.call("end", officer.accountId)).data).toMatchObject({ status: "ended" });
  expectCallCounts(fixture, { sqs: true, admin: true });
});

for (const trigger of ["manual", "30-minute expiry"]) {
  test(`cleans up an event after ${trigger} without touching another group`, async () => {
    const fixture = await setup();
    if (trigger === "manual") {
      expect.soft((await fixture.call("end", officer.accountId)).data).toMatchObject({ status: "ended" });
      expect.soft(fixture.end).toHaveBeenCalledWith(officer.eventId);
    } else {
      fixture.advance(1_800_000);
      expect.soft((await fixture.call("claim", alpha.accountId)).code).toBe(410);
    }
    expect.soft(fixture.isEnded()).toBe(true);
    expect.soft(fixture.queue.inspect(dispatch)).toEqual([]);
    expect(fixture.queue.inspect("02")).toMatchObject([{ eventId: otherOfficer.eventId, taskId: task.id }]);
    expectCallCounts(fixture, { sqs: true, admin: true });
  });
}

for (const kind of ["TimeoutError", "RequestThrottled", "ServiceUnavailable"]) {
  test(`SQS reports a ${kind} as an HTTP error with a request ID`, async () => {
    const fixture = await setup();
    vi.mocked(fixture.queue.receive).mockImplementationOnce(() => sqsRequest(async () => {
      throw Object.assign(new Error(contact.address), { name: kind });
    }));
    const result = await fixture.call("claim", alpha.accountId);
    expect.soft(result.code).toBe(502);
    expect(result.data).toMatchObject({ error: { code: "SQS_REQUEST_FAILED" }, requestId: expect.any(String) });
  });
}

test.each(["start", ...actions] as const)("%s logs one structured line without address or phone", async (action) => {
  const fixture = await setup({ activeLease: action === "complete", pendingReview: action === "return" });
  const actor = action === "start" ? undefined : ["claim", "complete"].includes(action) ? alpha.accountId : officer.accountId;
  const result = await fixture.call(action, actor);
  expect.soft(result.code).toBe(action === "start" ? 201 : 200);
  const oracle = await (await setup()).call("claim", alpha.accountId);
  const positive = JSON.stringify(oracle.data);
  for (const value of Object.values(contact)) {
    expect.soft(positive).toContain(value);
    expect.soft(fixture.logs.join("\n")).not.toContain(value);
  }
  expect(fixture.logs.map((line) => JSON.parse(line))).toEqual([{
    eventId: action === "start" ? "new-drill" : officer.eventId,
    taskId: ["claim", "complete", "return"].includes(action) ? task.id : null,
    requestId: result.data?.requestId, step: action, result: "ok", errorCode: null,
  }]);
});
