import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { afterAll, beforeAll, expect, test } from "vitest";

const db = new PGlite({ extensions: { btree_gist } });
const migrationDir = new URL("../../migrations/", import.meta.url);
const migrationFiles = (await readdir(migrationDir)).filter((name) => name.endsWith(".sql")).sort();

beforeAll(async () => {
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema extensions;
    set search_path to public, extensions;
    create schema auth;
    create function auth.uid() returns text language sql stable
      as $$ select nullif(current_setting('request.jwt.claim.sub', true), '') $$;
    grant usage on schema auth to authenticated;
    grant execute on function auth.uid() to authenticated;
  `);
  for (const file of migrationFiles) {
    await db.exec(await readFile(new URL(file, migrationDir), "utf8"));
  }

  // Keep the pre-migration baseline runnable so tests report missing behavior, not a setup error.
  const { rows: [{ present }] } = await db.query<{ present: boolean }>(
    "select to_regclass('public.drills') is not null as present",
  );
  if (!present) return;

  await db.exec(`
    insert into public.drills (event_id, queue_group_id, ends_at) values
      ('alpha', 'group-a', statement_timestamp() + interval '2 hours'),
      ('beta', 'group-b', statement_timestamp() + interval '2 hours');
    insert into public.drill_members (event_id, account_id, member_role) values
      ('alpha', 'officer-a', 'officer'), ('alpha', 'team-a1', 'team_a'), ('alpha', 'team-a2', 'team_b'),
      ('beta', 'officer-b', 'officer'), ('beta', 'team-b1', 'team_a'), ('beta', 'team-b2', 'team_b');
    insert into public.households (event_id, household_id) values
      ('alpha', 'house-1'), ('alpha', 'house-2'), ('alpha', 'house-3'), ('beta', 'house-1');
    insert into public.tasks (event_id, task_id, household_id) values
      ('alpha', 'open', 'house-1'), ('alpha', 'expired', 'house-2'), ('alpha', 'completed', 'house-3'),
      ('beta', 'open', 'house-1');
    insert into public.task_contacts (event_id, task_id, address, phone) values
      ('alpha', 'open', 'Example road 1', '000-101'), ('alpha', 'expired', 'Example road 2', '000-102'),
      ('alpha', 'completed', 'Example road 3', '000-103'), ('beta', 'open', 'Example road 4', '000-104');
    insert into public.leases (
      event_id, task_id, lease_id, holder_account_id, message_id, receipt_handle, starts_at, expires_at,
      completion_report
    ) values
      ('alpha', 'open', 1, 'team-a1', 'message-1', 'receipt-1',
        statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour', null),
      ('alpha', 'expired', 1, 'team-a1', 'message-2', 'receipt-2',
        statement_timestamp() - interval '2 minutes', statement_timestamp() - interval '1 minute', null),
      ('alpha', 'completed', 1, 'team-a2', 'message-3', 'receipt-3',
        statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour', 'Cleared'),
      ('beta', 'open', 1, 'team-b1', 'message-4', 'receipt-4',
        statement_timestamp() - interval '1 minute', statement_timestamp() + interval '1 hour', null);
    insert into public.household_statements (
      event_id, household_id, source_id, source_type, original_text, observed_at, needs_clearing, superseded
    ) values
      ('alpha', 'house-1', 'resident', 'resident', 'Still covered in mud', '2026-01-01T00:00:00Z', true, true),
      ('alpha', 'house-1', 'resident', 'resident', 'Mud still blocks the door', '2026-01-01T01:00:00Z', true, false),
      ('alpha', 'house-1', 'dispatcher', 'dispatch', 'Already cleared', '2026-01-01T02:00:00Z', false, false),
      ('beta', 'house-1', 'resident', 'resident', 'Foreign drill note', '2026-01-01T03:00:00Z', true, false);
    insert into public.mudlease_queue_cooldowns (queue_group_id, reusable_at)
      values ('cooldown-a', '2030-01-01T00:00:00Z');
  `);
}, 20_000);

afterAll(() => db.close());

type BrowserRole = "anon" | "authenticated";

async function withRollback<T>(run: () => Promise<T>) {
  await db.exec("begin");
  try {
    return await run();
  } finally {
    await db.exec("rollback");
  }
}

async function setBrowserRole(role: BrowserRole, accountId: string | null) {
  await db.query("select set_config('request.jwt.claim.sub', $1, true)", [accountId ?? ""]);
  await db.exec(`set local role ${role}`);
}

async function asRole<T>(accountId: string | null, run: () => Promise<T>, role: BrowserRole = "authenticated") {
  return withRollback(async () => {
    await setBrowserRole(role, accountId);
    return run();
  });
}

const expiryReads = {
  drills: ["queue_group_id", { queue_group_id: "group-a" }],
  drill_members: ["member_role", { member_role: "officer" }],
  households: ["household_id", { household_id: "house-1" }],
  tasks: ["task_id", { task_id: "open" }],
  task_contacts: ["address", { address: "Example road 1" }],
  leases: ["task_id, holder_account_id", { task_id: "open", holder_account_id: "team-a1" }],
  household_statements: ["original_text", { original_text: "Mud still blocks the door" }],
  household_needs: ["need_description", { need_description: "待確認" }],
} as const;

for (const [table, [columns, expected]] of Object.entries(expiryReads)) {
  const reader = (accountId: string) => asRole(accountId, async () => (
    await db.query(`select ${columns} from public.${table} where event_id = 'alpha'`)
  ).rows);
  test(`expiry hides ${table} at the deadline without deleting any row`, async () => {
    expect(await reader("officer-a")).toContainEqual(expected);
    const teamExpected = table === "drill_members" ? { member_role: "team_a" } : expected;
    const teamMayRead = ["drills", "drill_members", "tasks", "task_contacts", "leases"].includes(table);
    if (teamMayRead) expect(await reader("team-a1")).toContainEqual(teamExpected);
    await withRollback(async () => {
      // A simple-query batch shares one statement timestamp across the update and both reads.
      const select = `select ${columns} from public.${table} where event_id = 'alpha'`;
      const results = await db.exec(`
        update public.drills set ends_at = statement_timestamp() where event_id = 'alpha';
        set local request.jwt.claim.sub = 'officer-a';
        set local role authenticated;
        ${select};
        set local request.jwt.claim.sub = 'team-a1';
        ${select};
        reset role;
        select ends_at = statement_timestamp() as at_boundary from public.drills where event_id = 'alpha';
        ${select};
      `);
      const officer = results[3];
      const team = results[5];
      const [timestamp, retained] = results.slice(-2);
      expect.soft(officer.rows).toEqual([]);
      expect.soft(team.rows).toEqual([]);
      expect.soft(timestamp.rows).toEqual([{ at_boundary: true }]);
      expect(retained.rows).toContainEqual(expected);
    });
  });
}

test("adopt switches the chosen statement atomically and leaves a current choice on invalid source", () => withRollback(async () => {
  const state = async () => (await db.query(`select source_id, adopted from public.household_statements
    where event_id = 'alpha' and household_id = 'house-1' and not superseded order by source_id`)).rows;
  await db.exec(`update public.household_statements set adopted = true
    where event_id = 'alpha' and source_id = 'dispatcher'`);
  expect(await state()).toEqual([{ source_id: "dispatcher", adopted: true }, { source_id: "resident", adopted: false }]);
  const exists = (await db.query<{ present: boolean }>(`select
    to_regprocedure('public.mudlease_adopt(text,text,text,text)') is not null as present`)).rows[0].present;
  expect(await (async () => {
    if (!exists) return [];
    await db.exec("set local role service_role");
    return (await db.query("select public.mudlease_adopt('alpha','officer-a','house-1','resident') as result")).rows;
  })()).toEqual([{ result: "adopted" }]);
  expect(await state()).toEqual([{ source_id: "dispatcher", adopted: false }, { source_id: "resident", adopted: true }]);
  expect((await db.query("select public.mudlease_adopt('alpha','officer-a','house-1','missing') as result")).rows)
    .toEqual([{ result: "missing" }]);
  expect((await db.query("select public.mudlease_adopt('alpha','team-a1','house-1','dispatcher') as result")).rows)
    .toEqual([{ result: "forbidden" }]);
  expect(await state()).toEqual([{ source_id: "dispatcher", adopted: false }, { source_id: "resident", adopted: true }]);
  await db.exec("reset role");
  await db.exec("update public.drills set ends_at = statement_timestamp() where event_id = 'alpha'");
  await db.exec("set local role service_role");
  expect((await db.query("select public.mudlease_adopt('alpha','officer-a','house-1','dispatcher') as result")).rows)
    .toEqual([{ result: "forbidden" }]);
  expect(await state()).toEqual([{ source_id: "dispatcher", adopted: false }, { source_id: "resident", adopted: true }]);
}));

test.each(["anon", "authenticated"] as const)("%s cannot execute the adopt RPC", async (role) => {
  await expect(asRole("officer-a", () => db.query("select public.mudlease_adopt('alpha','officer-a','house-1','resident')"), role))
    .rejects.toMatchObject({ code: "42501" });
});

const reads = {
  直接讀表: "select c.address, c.phone from public.task_contacts c where c.event_id = $1 and c.task_id = $2",
  任務連查: `select c.address, c.phone from public.tasks t join public.task_contacts c using (event_id, task_id)
    where t.event_id = $1 and t.task_id = $2`,
};
const visibleContact = { address: "Example road 1", phone: "000-101" };

// Story 4 and the RLS decision allow only the drill officer and a team with an active lease.
const oracle = [
  { label: "同場幹事", accountId: "officer-a", task: "open", expected: [visibleContact] },
  { label: "他場幹事", accountId: "officer-b", task: "open", expected: [] },
  { label: "持有有效租約的隊", accountId: "team-a1", task: "open", expected: [visibleContact] },
  { label: "未持有的隊", accountId: "team-a2", task: "open", expected: [] },
  { label: "租約已到期的隊", accountId: "team-a1", task: "expired", expected: [] },
  { label: "已完工的隊", accountId: "team-a2", task: "completed", expected: [] },
  { label: "他場的隊", accountId: "team-b1", task: "open", expected: [] },
  { label: "未登入 anon", accountId: null, task: "open", expected: "42501" },
  { label: "未帶身分的 authenticated", accountId: null, task: "open", expected: [] },
];

const matrix = oracle.flatMap((actor) => Object.entries(reads).map(([path, sql]) => ({ ...actor, path, sql })));

test.each(matrix)("地址矩陣｜$label × $path", async ({ accountId, task, expected, sql }) => {
  const role = expected === "42501" ? "anon" : "authenticated";
  const result = asRole(accountId, () => db.query(sql, ["alpha", task]), role);
  if (expected === "42501") {
    await expect(result).rejects.toMatchObject({ code: expected });
  } else {
    expect((await result).rows).toEqual(expected);
  }
});

test("作為資料擁有者可讀到矩陣中的到期、完工與他場對照資料", async () => {
  const { rows } = await db.query("select event_id, task_id, address, phone from public.task_contacts order by event_id, task_id");
  expect(rows).toEqual([
    { event_id: "alpha", task_id: "completed", address: "Example road 3", phone: "000-103" },
    { event_id: "alpha", task_id: "expired", address: "Example road 2", phone: "000-102" },
    { event_id: "alpha", task_id: "open", ...visibleContact },
    { event_id: "beta", task_id: "open", address: "Example road 4", phone: "000-104" },
  ]);
});

test("資料庫查詢時間等於到期時間時，兩條讀取路徑都撤回聯絡資料", async () => {
  // One simple-query message shares a timestamp across the statements; no real-time wait or fake DB clock.
  try {
    const result = await db.exec(`
      begin;
      update public.leases set expires_at = statement_timestamp() where event_id = 'alpha' and task_id = 'expired';
      set local request.jwt.claim.sub = 'team-a1';
      set local role authenticated;
      select expires_at = statement_timestamp() as at_boundary from public.leases
        where event_id = 'alpha' and task_id = 'expired';
      select address, phone from public.task_contacts where event_id = 'alpha' and task_id = 'expired';
      select c.address, c.phone from public.tasks t join public.task_contacts c using (event_id, task_id)
        where t.event_id = 'alpha' and t.task_id = 'expired';
    `);
    expect(result.slice(-3).map(({ rows }) => rows)).toEqual([[{ at_boundary: true }], [], []]);
  } finally {
    await db.exec("rollback");
  }
});

test.each([
  { label: "持有有效租約的隊", accountId: "team-a1" },
  { label: "同場幹事", accountId: "officer-a" },
])("演練結束後收回聯絡資料｜$label", async ({ accountId }) => {
  await withRollback(async () => {
    await setBrowserRole("authenticated", accountId);
    for (const sql of Object.values(reads)) {
      expect((await db.query(sql, ["alpha", "open"])).rows).toEqual([visibleContact]);
    }

    await db.exec("reset role");
    await db.exec(`update public.drills set ends_at = statement_timestamp() - interval '1 second'
      where event_id = 'alpha'`);
    expect((await db.query(reads.直接讀表, ["alpha", "open"])).rows).toEqual([visibleContact]);
    await setBrowserRole("authenticated", accountId);
    for (const [path, sql] of Object.entries(reads)) {
      expect.soft((await db.query(sql, ["alpha", "open"])).rows, path).toEqual([]);
    }
  });
});

test("幹事看板不加場次條件也只會列出並計入本場任務", async () => {
  const sql = "select event_id, task_id, count(*) over ()::int as total from public.tasks order by event_id, task_id";
  const alpha = await asRole("officer-a", () => db.query(sql));
  expect(alpha.rows).toEqual([
    { event_id: "alpha", task_id: "completed", total: 3 },
    { event_id: "alpha", task_id: "expired", total: 3 },
    { event_id: "alpha", task_id: "open", total: 3 },
  ]);
  const beta = await asRole("officer-b", () => db.query(sql));
  expect(beta.rows).toEqual([{ event_id: "beta", task_id: "open", total: 1 }]);
});

test("建表 migration 同時定義 grant、啟用 RLS、每操作一條具所有權的 policy", async () => {
  const files = await Promise.all(migrationFiles.map((file) => readFile(new URL(file, migrationDir), "utf8")));
  const tables = ["drills", "drill_members", "households", "tasks", "task_contacts", "leases", "household_statements", "mudlease_queue_cooldowns"];
  for (const table of tables) {
    const sql = files.find((file) => new RegExp(`create table public\\.${table}\\s*\\(`, "i").test(file)) ?? "";
    expect.soft(sql.length > 0, `${table}: create table`).toBe(true);
    const browserReadable = table !== "mudlease_queue_cooldowns";
    expect.soft(new RegExp(`grant [^;]+ on public\\.${table}\\s+to authenticated`, "i").test(sql), `${table}: grant`)
      .toBe(browserReadable);
    expect.soft(new RegExp(`alter table public\\.${table}\\s+enable row level security`, "i").test(sql), `${table}: RLS`).toBe(true);
    const { rows } = await db.query(
      `select cmd, roles::text, coalesce(qual, '') like '%auth.uid()%' as ownership
        from pg_policies where schemaname = 'public' and tablename = $1 order by cmd`, [table],
    );
    expect.soft(rows, `${table}: policies`).toEqual(browserReadable
      ? [{ cmd: "SELECT", roles: "{authenticated}", ownership: true }]
      : []);
  }
  for (const [index, sql] of files.entries()) {
    expect.soft(/using\s*\(\s*true\s*\)|security\s+definer|disable\s+row\s+level\s+security/i.test(sql), migrationFiles[index]).toBe(false);
  }
});

test("同戶互斥說法顯示待確認，幹事採用一則後更新需求而不替任務完工", async () => {
  await asRole("officer-a", async () => {
    const statements = await db.query(`
      select household_id, source_type, original_text, observed_at::text, superseded, adopted
      from public.household_statements order by observed_at
    `);
    expect(statements.rows).toEqual([
      { household_id: "house-1", source_type: "resident", original_text: "Still covered in mud", observed_at: "2026-01-01 00:00:00+00", superseded: true, adopted: false },
      { household_id: "house-1", source_type: "resident", original_text: "Mud still blocks the door", observed_at: "2026-01-01 01:00:00+00", superseded: false, adopted: false },
      { household_id: "house-1", source_type: "dispatch", original_text: "Already cleared", observed_at: "2026-01-01 02:00:00+00", superseded: false, adopted: false },
    ]);
    const needs = "select need_description from public.household_needs where household_id = 'house-1'";
    const state = `select t.task_id, t.dead_lettered, l.lease_id, l.completion_report
      from public.tasks t join public.leases l using (event_id, task_id) where t.household_id = 'house-1'`;
    const expectedState = [{ task_id: "open", dead_lettered: false, lease_id: 1, completion_report: null }];
    expect((await db.query(needs)).rows).toEqual([{ need_description: "待確認" }]);
    expect((await db.query(state)).rows).toEqual(expectedState);
    await db.exec("set local role service_role");
    const adopted = await db.query(`update public.household_statements set adopted = true
      where event_id = 'alpha' and household_id = 'house-1' and source_id = 'dispatcher'
      returning original_text, adopted`);
    expect(adopted.rows).toEqual([{ original_text: "Already cleared", adopted: true }]);
    await setBrowserRole("authenticated", "officer-a");
    expect((await db.query(needs)).rows).toEqual([{ need_description: "Already cleared" }]);
    expect((await db.query(state)).rows).toEqual(expectedState);
  });
});

test("同一任務拒絕重疊的租約區間，但同一到期點可交給下一隊", async () => {
  const sql = `insert into public.leases (event_id, task_id, lease_id, holder_account_id, message_id, receipt_handle, starts_at, expires_at)
    select event_id, task_id, 2, 'team-a2', 'next-message', 'next-receipt', expires_at + $1::interval, expires_at + interval '1 minute'
    from public.leases where event_id = 'alpha' and task_id = 'open' and lease_id = 1`;
  await expect(db.query(sql, ["-1 second"])).rejects.toMatchObject({ code: "23P01" });
  await db.exec("begin");
  try {
    const { rows } = await db.query(`${sql} returning lease_id, holder_account_id`, ["0 seconds"]);
    expect(rows).toEqual([{ lease_id: 2, holder_account_id: "team-a2" }]);
  } finally {
    await db.exec("rollback");
  }
});

const writes = [
  {
    label: "刪除演練",
    table: "drills",
    accountId: "officer-b",
    sql: "delete from public.drills where event_id = 'beta'",
    state: "select queue_group_id from public.drills where event_id = 'beta'",
    before: [{ queue_group_id: "group-b" }],
    after: [],
    writer: "service_role",
  },
  {
    label: "刪除演練成員",
    table: "drill_members",
    accountId: "team-b2",
    sql: "delete from public.drill_members where event_id = 'beta' and account_id = 'team-b2'",
    state: "select member_role from public.drill_members where event_id = 'beta' and account_id = 'team-b2'",
    before: [{ member_role: "team_b" }],
    after: [],
    writer: "owner",
  },
  {
    label: "新增戶別",
    table: "households",
    accountId: "officer-a",
    sql: "insert into public.households (event_id, household_id) values ('alpha', 'house-4')",
    state: `select household_id from public.households
      where event_id = 'alpha' and household_id in ('house-1', 'house-4') order by household_id`,
    before: [{ household_id: "house-1" }],
    after: [{ household_id: "house-1" }, { household_id: "house-4" }],
    writer: "service_role",
  },
  {
    label: "標記轉介",
    table: "tasks",
    accountId: "officer-a",
    sql: "update public.tasks set dead_lettered = true where event_id = 'alpha' and task_id = 'open'",
    state: "select dead_lettered from public.tasks where event_id = 'alpha' and task_id = 'open'",
    before: [{ dead_lettered: false }],
    after: [{ dead_lettered: true }],
    writer: "service_role",
  },
  {
    label: "修改聯絡資料",
    table: "task_contacts",
    accountId: "team-a1",
    sql: "update public.task_contacts set phone = '000-199' where event_id = 'alpha' and task_id = 'open'",
    state: "select address, phone from public.task_contacts where event_id = 'alpha' and task_id = 'open'",
    before: [visibleContact],
    after: [{ ...visibleContact, phone: "000-199" }],
    writer: "owner",
  },
  {
    label: "寫入完工回報",
    table: "leases",
    accountId: "team-a1",
    sql: "update public.leases set completion_report = 'Clear' where event_id = 'alpha' and task_id = 'open'",
    state: "select completion_report from public.leases where event_id = 'alpha' and task_id = 'open'",
    before: [{ completion_report: null }],
    after: [{ completion_report: "Clear" }],
    writer: "service_role",
  },
  {
    label: "新增租約",
    table: "leases",
    accountId: "team-a2",
    sql: `insert into public.leases (
      event_id, task_id, lease_id, holder_account_id, message_id, receipt_handle, starts_at, expires_at
    ) values ('alpha', 'expired', 2, 'team-a2', 'next-message', 'next-receipt',
      statement_timestamp(), statement_timestamp() + interval '30 seconds')`,
    state: `select lease_id, holder_account_id from public.leases
      where event_id = 'alpha' and task_id = 'expired' order by lease_id`,
    before: [{ lease_id: 1, holder_account_id: "team-a1" }],
    after: [{ lease_id: 1, holder_account_id: "team-a1" }, { lease_id: 2, holder_account_id: "team-a2" }],
    writer: "service_role",
  },
  {
    label: "採用說法",
    table: "household_statements",
    accountId: "officer-a",
    sql: `update public.household_statements set adopted = true
      where event_id = 'alpha' and household_id = 'house-1' and source_id = 'dispatcher'`,
    state: `select adopted from public.household_statements
      where event_id = 'alpha' and household_id = 'house-1' and source_id = 'dispatcher'`,
    before: [{ adopted: false }],
    after: [{ adopted: true }],
    writer: "service_role",
  },
  {
    label: "新增冷卻記錄",
    table: "mudlease_queue_cooldowns",
    accountId: "officer-a",
    sql: "insert into public.mudlease_queue_cooldowns (queue_group_id, reusable_at) values ('cooldown-b', '2030-01-02T00:00:00Z')",
    state: "select queue_group_id from public.mudlease_queue_cooldowns where queue_group_id = 'cooldown-b'",
    before: [],
    after: [{ queue_group_id: "cooldown-b" }],
    writer: "service_role",
  },
  {
    label: "修改冷卻記錄",
    table: "mudlease_queue_cooldowns",
    accountId: "officer-a",
    sql: "update public.mudlease_queue_cooldowns set reusable_at = '2027-01-01T00:00:00Z' where queue_group_id = 'cooldown-a'",
    state: "select reusable_at::text from public.mudlease_queue_cooldowns where queue_group_id = 'cooldown-a'",
    before: [{ reusable_at: "2030-01-01 00:00:00+00" }],
    after: [{ reusable_at: "2027-01-01 00:00:00+00" }],
    writer: "service_role",
  },
];

const browserRoles = ["anon", "authenticated"] as const;

test.each(writes)("瀏覽器寫入拒絕｜$label", async ({ table, accountId, sql, state, before }) => {
  for (const role of browserRoles) {
    await withRollback(async () => {
      const { rows: privileges } = await db.query(`select
        has_any_column_privilege($1, $2, 'INSERT') as can_insert,
        has_any_column_privilege($1, $2, 'UPDATE') as can_update,
        has_table_privilege($1, $2, 'DELETE') as can_delete`, [role, `public.${table}`]);
      expect.soft(privileges, `${role} ${table} DML grants`).toEqual([
        { can_insert: false, can_update: false, can_delete: false },
      ]);

      expect((await db.query(state)).rows).toEqual(before);
      await setBrowserRole(role, role === "authenticated" ? accountId : null);
      await db.exec("savepoint browser_write");
      const affected = await db.query(`${sql} returning 1 as written`).then(
        ({ rows }) => rows,
        async (error: unknown) => {
          expect(error).toMatchObject({ code: "42501" });
          await db.exec("rollback to savepoint browser_write");
          return [];
        },
      );
      await db.exec("reset role");
      expect.soft(affected, `${role} affected rows`).toEqual([]);
      expect.soft((await db.query(state)).rows, `${role} state before rollback`).toEqual(before);
    });
  }
});

test.each(browserRoles)("瀏覽器不能刪除冷卻記錄｜%s", async (role) => {
  await withRollback(async () => {
    const state = "select queue_group_id from public.mudlease_queue_cooldowns where queue_group_id = 'cooldown-a'";
    expect((await db.query(state)).rows).toEqual([{ queue_group_id: "cooldown-a" }]);
    await setBrowserRole(role, role === "authenticated" ? "officer-a" : null);
    await db.exec("savepoint cooldown_delete");
    await expect(db.query("delete from public.mudlease_queue_cooldowns where queue_group_id = 'cooldown-a'")).rejects
      .toMatchObject({ code: "42501" });
    await db.exec("rollback to savepoint cooldown_delete");
    await db.exec("reset role");
    expect((await db.query(state)).rows).toEqual([{ queue_group_id: "cooldown-a" }]);
  });
});

test.each(writes)("寫入正向對照｜$label（$writer）", async ({ sql, state, before, after, writer }) => {
  await withRollback(async () => {
    expect((await db.query(state)).rows).toEqual(before);
    if (writer === "service_role") await db.exec("set local role service_role");
    expect((await db.query(`${sql} returning 1 as written`)).rows).toEqual([{ written: 1 }]);
    await db.exec("reset role");
    expect((await db.query(state)).rows).toEqual(after);
  });
});
