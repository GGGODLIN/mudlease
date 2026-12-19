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
  `);
}, 20_000);

afterAll(() => db.close());

async function asRole<T>(accountId: string | null, run: () => Promise<T>, role = "authenticated") {
  await db.exec("begin");
  try {
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [accountId ?? ""]);
    await db.exec(role === "anon" ? "set local role anon" : "set local role authenticated");
    return await run();
  } finally {
    await db.exec("rollback");
  }
}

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
  const contracts = [
    ["drills", ["SELECT"]], ["drill_members", ["SELECT"]], ["households", ["SELECT"]],
    ["tasks", ["SELECT", "UPDATE"]], ["task_contacts", ["SELECT"]], ["leases", ["SELECT", "UPDATE"]],
    ["household_statements", ["SELECT", "UPDATE"]],
  ] as const;
  for (const [table, operations] of contracts) {
    const sql = files.find((file) => new RegExp(`create table public\\.${table}\\s*\\(`, "i").test(file)) ?? "";
    expect.soft(sql.length > 0, `${table}: create table`).toBe(true);
    expect.soft(new RegExp(`grant [^;]+ on public\\.${table}\\s+to authenticated`, "i").test(sql), `${table}: grant`).toBe(true);
    expect.soft(new RegExp(`alter table public\\.${table}\\s+enable row level security`, "i").test(sql), `${table}: RLS`).toBe(true);
    const { rows } = await db.query(
      `select cmd, roles::text, coalesce(qual, '') like '%auth.uid()%' as ownership,
        (cmd <> 'UPDATE' or coalesce(with_check, '') like '%auth.uid()%') as update_check
        from pg_policies where schemaname = 'public' and tablename = $1 order by cmd`, [table],
    );
    expect.soft(rows, `${table}: policies`).toEqual(operations.map((cmd) => ({
      cmd, roles: "{authenticated}", ownership: true, update_check: true,
    })));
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
    const adopted = await db.query(`update public.household_statements set adopted = true
      where household_id = 'house-1' and source_id = 'dispatcher' returning original_text, adopted`);
    expect(adopted.rows).toEqual([{ original_text: "Already cleared", adopted: true }]);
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

test("只有有效租約持有隊可以寫完工，寫入後立即讀不到聯絡資料", async () => {
  const complete = () => db.query(`update public.leases set completion_report = 'Clear'
    where event_id = 'alpha' and task_id in ('open', 'expired') returning task_id, completion_report`);
  expect((await asRole("team-a2", complete)).rows).toEqual([]);
  await asRole("team-a1", async () => {
    expect((await complete()).rows).toEqual([{ task_id: "open", completion_report: "Clear" }]);
    expect((await db.query(reads.直接讀表, ["alpha", "open"])).rows).toEqual([]);
  });
});

test("沒有有效租約的隊伍不能自行寫入租約取得聯絡資料", async () => {
  const insert = () => db.exec(`insert into public.leases (
      event_id, task_id, lease_id, holder_account_id, message_id, receipt_handle, starts_at, expires_at
    ) values ('alpha', 'expired', 2, 'team-a2', 'next-message', 'next-receipt',
      statement_timestamp(), statement_timestamp() + interval '30 seconds')`);
  await expect(asRole("team-a2", insert)).rejects.toMatchObject({ code: "42501" });
});
