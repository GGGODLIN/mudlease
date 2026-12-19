import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createLeaseCoordinator } from "./lease-coordinator";
import type { Lease } from "./lease-ports";
import { MemoryLeaseStore, SimulatedSqs } from "./lease-test-adapters";

const db = new PGlite({ extensions: { btree_gist } });
const migrations = new URL("../../migrations/", import.meta.url);
let boundedLocks: boolean;

beforeAll(async () => {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema extensions;
    create function auth.uid() returns text language sql stable as $$ select ''::text $$;`);
  for (const name of (await readdir(migrations)).filter((entry) => entry.endsWith(".sql")).sort()) {
    await db.exec(await readFile(new URL(name, migrations), "utf8"));
  }
  boundedLocks = (await db.query<{ present: boolean }>(`select
    to_regprocedure('public.mudlease_reserve(text,integer,text,integer)') is not null as present`)).rows[0].present;
}, 20_000);

function lockBudget() { return boundedLocks ? ", 120" : ""; }

afterAll(() => db.close());

async function rollback(run: () => Promise<void>) {
  await db.exec("begin");
  try { await run(); } finally { await db.exec("rollback"); }
}

async function rpc(sql: string, ...args: unknown[]) {
  // Missing behavior gets the same empty result the HTTP client would see from an unavailable endpoint.
  await db.exec("savepoint before_rpc");
  try {
    return (await db.query(sql, args)).rows;
  } catch (error) {
    if ((error as { code?: string }).code !== "42883") throw error;
    await db.exec("rollback to savepoint before_rpc");
    return [];
  } finally {
    await db.exec("release savepoint before_rpc");
  }
}

test("same group cannot be borrowed twice; group 20 is usable and request 21 reserves nothing", () => rollback(async () => {
  await db.exec("set local role service_role");
  const reserve = (eventId: string, size: number) => rpc(
    `select public.mudlease_reserve($1, $2, $3${lockBudget()}) as slot`, eventId, size, `lock-${eventId}`,
  );
  expect(await reserve("event-01", 1)).toEqual([{ slot: "01" }]);
  expect(await reserve("rejected-single", 1)).toEqual([{ slot: null }]);
  const assigned = ["01"];
  for (let i = 2; i <= 20; i++) {
    const id = String(i).padStart(2, "0");
    const result = await reserve(`event-${id}`, 20);
    expect(result).toEqual([{ slot: id }]);
    assigned.push(id);
  }
  expect(await reserve("rejected-twenty", 20)).toEqual([{ slot: null }]);
  expect((await db.query("select event_id, queue_group_id from public.drills order by queue_group_id")).rows).toEqual(
    assigned.map((id) => ({ event_id: `event-${id}`, queue_group_id: id })),
  );
}));

test("reserve stores the drill deadline 30 minutes into the future", () => rollback(async () => {
  await db.exec("set local role service_role");
  const before = (await db.query<{ value: Date }>("select clock_timestamp() as value")).rows[0].value.getTime();
  expect(await rpc(`select public.mudlease_reserve('alpha', 1, 'start'${lockBudget()}) as slot`)).toEqual([{ slot: "01" }]);
  const { ends_at, checked_at } = (await db.query<{ ends_at: Date; checked_at: Date }>(
    "select ends_at, clock_timestamp() as checked_at from public.drills where event_id = 'alpha'",
  )).rows[0];
  expect(ends_at.getTime()).toBeGreaterThanOrEqual(before + 1_800_000);
  expect(ends_at.getTime()).toBeLessThanOrEqual(checked_at.getTime() + 1_800_000);
}));

test("cleanup claims an expired holder but not a live one, and only then cools down the freed slot", () => rollback(async () => {
  await db.exec("set local role service_role");
  const reserve = (eventId: string) => rpc(`select public.mudlease_reserve($1, 1, $1${lockBudget()}) as slot`, eventId);
  const acquire = (operation: string) => rpc(`select public.mudlease_acquire('alpha', $1, true${lockBudget()}) as result`, operation);
  const release = (operation: string) => rpc(
    "select public.mudlease_release_slot('alpha', $1, clock_timestamp()) as released", operation,
  );
  expect(await reserve("alpha")).toEqual([{ slot: "01" }]);
  await rpc("select public.mudlease_mark_end('alpha')");
  expect(await acquire("sweep")).toEqual([{ result: "busy" }]);
  expect(await reserve("before-takeover")).toEqual([{ slot: null }]);
  // Use a row projection so the old schema reaches the behavior assertion without a missing-column error.
  const clock = (await db.query<{ expires: string | null }>(`select to_jsonb(d)->>'operation_expires_at' as expires
    from public.drills d where event_id = 'alpha'`)).rows[0];
  if (clock.expires) await db.exec("update public.drills set operation_expires_at = clock_timestamp() - interval '1 second' where event_id = 'alpha'");
  expect(await acquire("sweep")).toEqual([{ result: "locked" }]);
  expect(await release("alpha")).toEqual([{ released: false }]);
  expect(await release("sweep")).toEqual([{ released: true }]);
  expect(await reserve("during-cooldown")).toEqual([{ slot: null }]);
  expect((await db.query(`select queue_group_id, reusable_at > clock_timestamp() + interval '59 seconds' as cooling
    from public.mudlease_queue_cooldowns`)).rows).toEqual([{ queue_group_id: "01", cooling: true }]);
  await db.exec("update public.mudlease_queue_cooldowns set reusable_at = clock_timestamp() - interval '1 second'");
  expect(await reserve("after-cooldown")).toEqual([{ slot: "01" }]);
}));

test("the database rejects lease inserts after the end marker, before drill rows are cleared", () => rollback(async () => {
  await db.exec(`insert into public.drills (event_id, queue_group_id, ends_at) values ('alpha', '01', now() + interval '2 hours');
    insert into public.drill_members (event_id, account_id, member_role) values ('alpha', 'team-alpha', 'team_a');
    insert into public.households values ('alpha', 'house-1'), ('alpha', 'house-2');
    insert into public.tasks (event_id, task_id, household_id) values ('alpha', 'live', 'house-1'), ('alpha', 'after-end', 'house-2');
    set local role service_role;`);
  const addLease = (taskId: string) => db.query(`insert into public.leases
    (event_id, task_id, lease_id, holder_account_id, message_id, receipt_handle, starts_at, expires_at)
    values ('alpha', $1, 1, 'team-alpha', 'message-1', 'receipt', now(), now() + interval '30 seconds')
    returning task_id, holder_account_id`, [taskId]);
  expect((await addLease("live")).rows).toEqual([{ task_id: "live", holder_account_id: "team-alpha" }]);
  await rpc("select public.mudlease_mark_end($1)", "alpha");
  await db.exec("savepoint attempt");
  await expect(addLease("after-end")).rejects.toMatchObject({ code: "23514" });
  await db.exec("rollback to savepoint attempt");
  expect((await db.query("select task_id, holder_account_id from public.leases")).rows).toEqual([
    { task_id: "live", holder_account_id: "team-alpha" },
  ]);
}));

const claimSteps = ["check", "receive", "write"] as const;
const endSteps = ["mark", "purge", "release"] as const;
type Step = (typeof claimSteps)[number] | (typeof endSteps)[number];

function interleave(left: readonly Step[], right: readonly Step[]): Step[][] {
  if (!left.length) return [[...right]];
  if (!right.length) return [[...left]];
  return [...interleave(left.slice(1), right).map((path) => [left[0], ...path]),
    ...interleave(left, right.slice(1)).map((path) => [right[0], ...path])];
}

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { open, promise };
}

const schedules = interleave(claimSteps, endSteps);

test("first-version interleavings cover 20 different schedules", () => {
  expect(schedules.length).toBe(20);
  expect(new Set(schedules.map((path) => path.join(" "))).size).toBe(20);
});

test.each(schedules.map((path) => [path.join(" → "), path] as const))("I2 %s", (_label, path) => rollback(async () => {
  await db.exec(`insert into public.drills (event_id, queue_group_id, ends_at) values ('alpha', '01', now() + interval '2 hours');
    insert into public.drill_members (event_id, account_id, member_role) values ('alpha', 'team-alpha', 'team_a');
    insert into public.households values ('alpha', 'house-1');
    insert into public.tasks (event_id, task_id, household_id) values ('alpha', 'open', 'house-1');
    set local role service_role;`);
  const now = Date.now;
  const group = "01";
  const clocks = Object.fromEntries(claimSteps.map((step) => [step, { reached: latch(), resume: latch() }])) as
    Record<(typeof claimSteps)[number], { reached: ReturnType<typeof latch>; resume: ReturnType<typeof latch> }>;
  const events: string[] = [];
  let freed = false;
  let purged = false;
  const queueCallsAfterRelease: string[] = [];
  const acquire = async (operation: string, cleanup: boolean) => (await db.query<{ result: string }>(
    `select public.mudlease_acquire('alpha', $1, $2${lockBudget()}) as result`, [operation, cleanup],
  )).rows[0].result;
  const pause = async (step: (typeof claimSteps)[number]) => {
    clocks[step].reached.open();
    await clocks[step].resume.promise;
  };
  class InstrumentedQueue extends SimulatedSqs {
    override async receive(...args: Parameters<SimulatedSqs["receive"]>) {
      await pause("receive");
      events.push("receive");
      if (freed) queueCallsAfterRelease.push("receive");
      return super.receive(...args);
    }
    override async changeVisibility(...args: Parameters<SimulatedSqs["changeVisibility"]>) {
      if (freed) queueCallsAfterRelease.push("visibility");
      return super.changeVisibility(...args);
    }
    override async delete(...args: Parameters<SimulatedSqs["delete"]>) {
      if (freed) queueCallsAfterRelease.push("delete");
      return super.delete(...args);
    }
    override async send(...args: Parameters<SimulatedSqs["send"]>) {
      if (freed) queueCallsAfterRelease.push("send");
      return super.send(...args);
    }
  }
  class PgBackedStore extends MemoryLeaseStore {
    private cached?: Awaited<ReturnType<MemoryLeaseStore["readDrill"]>>;
    override async withEventLock<T>(_id: string, run: () => Promise<T>) {
      await pause("check");
      if (await acquire("claim", false) === "locked") {
        this.cached = await super.readDrill("alpha");
      }
      try { return await run(); } finally {
        await db.exec(`update public.drills set operation_id = null${boundedLocks ? ", operation_expires_at = null" : ""}
          where event_id = 'alpha' and operation_id = 'claim'`);
      }
    }
    override async readDrill() { return this.cached ?? null; }
    override async insertLease(eventId: string, taskId: string, lease: Lease) {
      await pause("write");
      await db.exec("savepoint lease_write");
      try {
        await db.query(`insert into public.leases
          (event_id, task_id, lease_id, holder_account_id, message_id, receipt_handle, starts_at, expires_at)
          values ($1, $2, $3, $4, $5, $6, clock_timestamp(), to_timestamp($7::double precision / 1000))`,
        [eventId, taskId, lease.id, lease.teamId, lease.messageId, lease.receipt, lease.expiresAt]);
        events.push("lease committed");
      } catch (error) {
        await db.exec("rollback to savepoint lease_write");
        if ((error as { code?: string }).code !== "23514") throw error;
        events.push("lease denied");
        throw error;
      } finally { await db.exec("release savepoint lease_write"); }
    }
  }
  const store = new PgBackedStore();
  const queue = new InstrumentedQueue(now);
  await store.createDrill({ eventId: "alpha", queueGroupId: group, endsAt: now() + 1_800_000 }, [
    { id: "open", address: "Test address", phone: "000-000" },
  ]);
  await queue.send(group, { eventId: "alpha", taskId: "open" });
  const done = createLeaseCoordinator({ queue, store, now }).claimNext("alpha", "team-alpha");
  const purge = async () => {
    if (purged || await acquire("end", true) !== "locked") return;
    purged = true;
    events.push("purge");
    await db.query("delete from public.households where event_id = 'alpha'");
    await db.query("delete from public.drill_members where event_id = 'alpha'");
  };
  const release = async () => {
    if (!purged || freed) return;
    freed = (await db.query<{ released: boolean }>(
      "select public.mudlease_release_slot('alpha','end',clock_timestamp()) as released",
    )).rows[0].released;
    events.push("release");
  };
  for (const step of path) {
    if (step === "mark") {
      await db.exec("select public.mudlease_mark_end('alpha')");
      events.push("mark");
    } else if (step === "purge") await purge();
    else if (step === "release") await release();
    else {
      const current = clocks[step];
      await Promise.race([current.reached.promise, done]);
      current.resume.open();
      const next = claimSteps[claimSteps.indexOf(step) + 1];
      await (next ? Promise.race([clocks[next].reached.promise, done]) : done);
    }
  }
  const claim = await done;
  await purge();
  await release();
  const claimMayWin = path.indexOf("write") < path.indexOf("mark");
  expect.soft(events.includes("lease committed")).toBe(claimMayWin);
  expect.soft(claim.status === "leased").toBe(claimMayWin);
  expect.soft(freed).toBe(true);
  expect.soft(events.indexOf("purge")).toBeLessThan(events.indexOf("release"));
  expect.soft(queueCallsAfterRelease).toEqual([]);
  expect.soft((await db.query("select task_id, holder_account_id from public.leases where event_id = 'alpha'")).rows).toEqual([]);
  expect.soft(await acquire("late-claim", false)).toBe("gone");
  expect((await db.query(`select public.mudlease_reserve('new-drill',1,'new-start'${lockBudget()}) as slot`)).rows).toEqual([{ slot: null }]);
}));
