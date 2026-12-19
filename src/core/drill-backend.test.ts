import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { POST } from "../app/api/drills/[action]/route";

const fake = vi.hoisted(() => ({
  from: vi.fn(), rpc: vi.fn(), send: vi.fn(), createUser: vi.fn(), listUsers: vi.fn(), deleteUser: vi.fn(),
}));
vi.mock("@aws-amplifygen3/backend-client-js", () => ({ createClient: () => fake }));
vi.mock("@aws-amplifygen3/auth-js/server", () => ({ createServerAdmin: () => fake }));
vi.mock("@aws-sdk/client-sqs", async (load) => ({
  ...await load<object>(), SQSClient: class { send = fake.send; middlewareStack = { add: vi.fn() }; },
}));

const time = Date.now() - 60_000;
const expiry = (ms: number) => new Date(time + ms).toISOString();
const old = { event_id: "old", queue_group_id: "01", phase: "active", ends_at: expiry(-1) };
const live = { event_id: "live", queue_group_id: "02", phase: "active", ends_at: expiry(1_800_000) };
const gone = { event_id: "closed", queue_group_id: "03", phase: "closing", ends_at: expiry(1_800_000) };
const queueName = (group: string) => `mudlease-fake-pool-${group}`;
const ok = (data: unknown) => ({ data, status: 200, error: null });
const snapshot = (row: typeof old | undefined) => row ? { ...row } : null;

function defer() {
  let open!: () => void;
  const done = new Promise<void>((resolve) => { open = resolve; });
  return { open, done };
}

function setup(rows: (typeof old)[] = [old, live, gone]) {
  const drills = new Map(rows.map((row) => [row.event_id, { ...row }]));
  const messages = new Map(rows.map((row) => [queueName(row.queue_group_id), [row.event_id]]));
  const calls = vi.fn<(command: string, queue: string) => void>();
  const storageRead = vi.fn(async (row: typeof old | null) => row);
  const locks = new Map<string, string>();
  const purgesFail = new Set<string>();
  const unlockFail = { current: false };
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  const authUsers = new Set<string>();
  fake.createUser.mockImplementation(async ({ email }) => {
    authUsers.add(email);
    return { data: { user: { id: email } } };
  });
  fake.listUsers.mockImplementation(async ({ search }) => ({ data: {
    users: authUsers.has(search.value) ? [{ email: search.value, id: search.value }] : [],
  } }));
  fake.deleteUser.mockImplementation(async ({ userId }) => ({ data: { success: authUsers.delete(userId) } }));
  fake.send.mockImplementation(async (command) => {
    const name = command.constructor.name;
    const queue = command.input.QueueName ?? command.input.QueueUrl;
    calls(name, queue);
    if (name === "GetQueueUrlCommand") return { QueueUrl: queue };
    if (name === "PurgeQueueCommand") {
      if (purgesFail.has(queue)) throw new Error("Purge unavailable");
      messages.delete(queue);
      return {};
    }
    if (name === "ReceiveMessageCommand") return { Messages: [] };
    if (name === "SendMessageCommand") {
      messages.set(queue, [...(messages.get(queue) ?? []), JSON.parse(command.input.MessageBody).eventId]);
      return { MessageId: "fake-message" };
    }
    throw new Error(`Unexpected queue command: ${name}`);
  });
  fake.rpc.mockImplementation(async (name, args) => {
    const event = args.p_event;
    const row = drills.get(event);
    if (name === "mudlease_reserve") {
      const slot = ["01", "02", "03", "04"].find((group) => ![...drills.values()].some((d) => d.queue_group_id === group));
      if (!slot) return ok(null);
      drills.set(event, { event_id: event, queue_group_id: slot, phase: "starting", ends_at: expiry(1_800_000) });
      locks.set(event, args.p_operation);
      return ok(slot);
    }
    if (name === "mudlease_acquire") {
      if (!row) return ok("gone");
      if (args.p_cleanup) {
        if (row.phase !== "closing" && Date.parse(row.ends_at) > Date.now()) return ok("active");
        row.phase = "closing";
      } else if (row.phase !== "active" || Date.parse(row.ends_at) <= Date.now()) return ok("gone");
      if (locks.has(event)) return ok("busy");
      locks.set(event, args.p_operation);
      return ok("locked");
    }
    if (name === "mudlease_release_slot") {
      if (locks.get(event) !== args.p_operation) return ok(false);
      locks.delete(event);
      return ok(drills.delete(event));
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });
  fake.from.mockImplementation((table) => {
    let event = "";
    let operation: string | undefined;
    let mutation: { phase?: string; operation_id?: null } | undefined;
    let limit = Infinity;
    const result = async () => {
      if (table !== "drills") return ok(null);
      if (!event) return ok([...drills.values()].filter((row) => row.phase === "closing" || Date.parse(row.ends_at) <= Date.now()).slice(0, limit).map(snapshot));
      const row = drills.get(event);
      if (!mutation) return ok(await storageRead(snapshot(row)));
      if (!row || (operation && locks.get(event) !== operation)) return ok(null);
      if (unlockFail.current && mutation.operation_id === null) throw new Error("Unlock unavailable");
      if (mutation.phase) row.phase = mutation.phase;
      if (mutation.operation_id === null) locks.delete(event);
      return ok(snapshot(row));
    };
    const builder = {
      select: () => builder, lte: () => builder, gt: () => builder, order: () => builder, or: () => builder,
      eq: (name: string, value: string) => {
        if (name === "event_id") event = value;
        if (name === "operation_id") operation = value;
        return builder;
      },
      limit: (value: number) => { limit = value; return builder; },
      update: (value: NonNullable<typeof mutation>) => { mutation = value; return builder; },
      insert: () => builder, delete: () => builder,
      maybeSingle: () => table === "drill_members" && !event ? Promise.resolve(ok({
        event_id: "live", account_id: "team", member_role: "team_a",
      })) : result(),
      then: (resolve: (value: Awaited<ReturnType<typeof result>>) => unknown, reject?: (error: unknown) => unknown) =>
        result().then(resolve, reject),
    };
    return builder;
  });
  return { drills, messages, purgesFail, unlockFail, calls, storageRead, locks, logs };
}

async function post(action: string, actor?: string) {
  const request = new Request(`https://example.invalid/api/drills/${action}`, {
    method: "POST", body: JSON.stringify({ eventId: "live" }),
    headers: actor ? { authorization: `Bearer fake.${actor}.jwt` } : {},
  });
  const response = await POST(request, { params: Promise.resolve({ action }) });
  return { code: response.status, data: await response.json() };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
  vi.stubEnv("AMPLIFY_BACKEND_URL", "https://example.invalid");
  vi.stubEnv("AMPLIFY_BACKEND_PUBLISHABLE_KEY", "fake-publishable-key");
  vi.stubEnv("MUDLEASE_QUEUE_POOL_PREFIX", "mudlease-fake-pool-");
  vi.stubEnv("MUDLEASE_QUEUE_POOL_SIZE", "4");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

test("unauthenticated sweep removes only expired and closed drills, then is idempotent", async () => {
  const fixture = setup();
  expect(fixture.messages.get(queueName("01"))).toEqual([old.event_id]);
  expect(fixture.messages.get(queueName("02"))).toEqual([live.event_id]);
  const first = await post("sweep");
  expect.soft(first).toMatchObject({ code: 200, data: { cleaned: 2, failed: 0, requestId: expect.any(String) } });
  expect.soft([...fixture.drills.values()]).toEqual([live]);
  expect.soft(fixture.messages.get(queueName("01"))).toBeUndefined();
  expect.soft(fixture.messages.get(queueName("02"))).toEqual([live.event_id]);
  expect.soft(fixture.calls).toHaveBeenCalledWith("PurgeQueueCommand", queueName("01"));
  expect.soft(fixture.calls).not.toHaveBeenCalledWith("PurgeQueueCommand", queueName("02"));
  const second = await post("sweep");
  expect.soft(second).toMatchObject({ code: 200, data: { cleaned: 0, failed: 0, requestId: expect.any(String) } });
  expect(fixture.logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([first, second].map(({ data }) => ({
    eventId: null, taskId: null, errorCode: null, result: "ok", step: "sweep", requestId: data.requestId, cleaned: data.cleaned, failed: 0,
  })));
});

test("start does not reuse a stale drill's group if that cleanup failed", async () => {
  const fixture = setup([old]);
  fixture.purgesFail.add(queueName("01"));
  expect(fixture.messages.get(queueName("01"))).toEqual([old.event_id]);
  const started = await post("start");
  expect.soft(started.code).toBe(201);
  expect.soft(fixture.drills.get(started.data.eventId)).toMatchObject({ queue_group_id: "02", phase: "active" });
  expect.soft(fixture.messages.get(queueName("01"))).toEqual([old.event_id]);
  expect.soft(fixture.messages.get(queueName("02"))).toEqual([started.data.eventId, started.data.eventId]);
  expect.soft(fixture.calls).toHaveBeenCalledWith("SendMessageCommand", queueName("02"));
  expect.soft(fixture.calls).not.toHaveBeenCalledWith("SendMessageCommand", queueName("01"));
  expect(fixture.logs.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(expect.objectContaining({
    eventId: started.data.eventId, requestId: started.data.requestId, result: "ok",
    cleanupFailures: [{ eventId: old.event_id, errorCode: "SQS_REQUEST_FAILED" }],
  }));
});

test("a paused holder does not dispatch SQS requests after its lock can be taken over", async () => {
  const fixture = setup([live]);
  expect((await post("claim", "team")).data).toMatchObject({ status: "empty" });
  expect(fixture.calls).toHaveBeenCalledWith("ReceiveMessageCommand", queueName("02"));
  fixture.calls.mockClear();
  const blocked = defer();
  const resume = defer();
  fixture.storageRead.mockImplementation(async (row) => {
    if (row?.event_id === live.event_id && fixture.locks.has(live.event_id)) {
      blocked.open();
      await resume.done;
    }
    return row;
  });
  const oldRequest = post("claim", "team");
  await Promise.race([blocked.done, oldRequest.then(() => { throw new Error("holder did not reach its locked read"); })]);
  vi.setSystemTime(time + 120_001);
  // Model sweep returning the group while the previous worker is still suspended.
  fixture.drills.delete(live.event_id);
  fixture.locks.delete(live.event_id);
  fixture.messages.set(queueName("02"), ["replacement"]);
  resume.open();
  expect.soft(await oldRequest).toMatchObject({ code: 504, data: { error: { code: "DRILL_OPERATION_TIMEOUT" } } });
  expect.soft(fixture.calls).not.toHaveBeenCalledWith("ReceiveMessageCommand", queueName("02"));
  expect(fixture.messages.get(queueName("02"))).toEqual(["replacement"]);
});

test("an exhausted operation budget still clears its lock before returning the original timeout", async () => {
  const fixture = setup([live]);
  const blocked = defer();
  const resume = defer();
  fixture.storageRead.mockImplementation(async (row) => {
    if (fixture.locks.has(live.event_id)) {
      blocked.open();
      await resume.done;
    }
    return row;
  });

  const request = post("claim", "team");
  await blocked.done;
  expect(fixture.locks.has(live.event_id)).toBe(true);
  vi.setSystemTime(time + 45_001);
  resume.open();

  expect(await request).toMatchObject({ code: 504, data: { error: { code: "DRILL_OPERATION_TIMEOUT" } } });
  expect(fixture.locks.has(live.event_id)).toBe(false);
});

test("a failed unlock is logged without replacing the operation error", async () => {
  const fixture = setup([live]);
  fixture.unlockFail.current = true;
  const blocked = defer();
  const resume = defer();
  fixture.storageRead.mockImplementation(async (row) => {
    if (fixture.locks.has(live.event_id)) {
      blocked.open();
      await resume.done;
    }
    return row;
  });

  const request = post("claim", "team");
  await blocked.done;
  vi.setSystemTime(time + 45_001);
  resume.open();

  expect(await request).toMatchObject({ code: 504, data: { error: { code: "DRILL_OPERATION_TIMEOUT" } } });
  expect(fixture.logs.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual({
    eventId: live.event_id, taskId: null, requestId: null, step: "unlock", result: "error", errorCode: "DRILL_UNLOCK_FAILED",
  });
});
