import { setTimeout as sleep } from "node:timers/promises";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { fromIni } from "@aws-sdk/credential-providers";
import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from "@aws-sdk/client-sqs";

const stage = process.argv[2];
const approved = process.env;
if (approved.AWS_PROFILE !== "mudlease" || approved.AWS_REGION !== "us-east-1" || approved.AWS_AMPLIFY_TELEMETRY !== "0") {
  throw new Error("Use the approved AWS runtime profile");
}
let manifest = "";
for await (const chunk of process.stdin) manifest += chunk;
let deployment;
try { deployment = JSON.parse(manifest); }
catch { throw new Error("Invalid preview deployment metadata"); }
if (deployment.EnvironmentName !== "preview" || deployment.Status !== "SUCCEEDED") throw new Error("Expected deployed preview");
const vars = Object.fromEntries(deployment.EnvironmentVariables.map(({ Key, Value }) => [Key, Value]));
const alias = deployment.Aliases.find(({ Url }) => /^https:\/\/preview-[a-z0-9-]+\.amplify\.app\/?$/.test(Url));
const host = new URL(alias?.Url ?? deployment.DomainName);
if (host.protocol !== "https:" || host.username || host.password || !host.hostname.endsWith(".amplify.app")
  || !(host.hostname.startsWith("preview-") || host.hostname.startsWith(`${deployment.DeploymentId}--`))) {
  throw new Error("Expected preview host");
}
const backend = new URL(vars.AMPLIFY_BACKEND_URL);
if (backend.protocol !== "https:" || !backend.hostname.endsWith(".backend.amplify.app") || backend.username || backend.password) {
  throw new Error("Expected preview data endpoint");
}
const credentials = fromIni({ profile: approved.AWS_PROFILE });
const sqs = new SQSClient({ credentials, maxAttempts: 1 });
const service = createClient(backend.origin, { awsCredentialsProvider: credentials });
const auth = createServerAdmin({ baseUrl: `${backend.origin}/auth`, awsCredentialsProvider: credentials });
const drills = new Map();
const roles = ["officer", "team_a", "team_b"];
const fictional = {
  "house-1": { address: "演練地址：虛構里第一戶", phone: "000-000-0001" },
  "house-2": { address: "演練地址：虛構里第二戶", phone: "000-000-0002" },
};

function record(step, fields) {
  console.log(JSON.stringify({ at: new Date().toISOString(), step, ...fields }));
}
class FailedCheck extends Error {}
function verify(condition, label) {
  if (!condition) throw new FailedCheck(label);
}
async function request(action, actor, body = {}) {
  const response = await fetch(new URL(`/api/drills/${action}`, host), {
    method: "POST", redirect: "error", headers: {
      "Content-Type": "application/json", ...(actor ? { Authorization: `Bearer ${actor}` } : {}),
    }, body: JSON.stringify(body), signal: AbortSignal.timeout(35_000),
  });
  const result = await response.json().catch(() => null);
  record(action, { http: response.status, requestId: result?.requestId, eventId: body.eventId ?? result?.eventId,
    taskId: result?.taskId ?? body.taskId, leaseId: result?.leaseId, result: result?.status,
    errorCode: result?.error?.code, expiresAt: result?.expiresAt, cleaned: result?.cleaned, failed: result?.failed,
    rows: result?.rows?.map(({ id, state, missedLeases, needsReview, reason, contact }) => ({
      id, state, missedLeases, needsReview, reason,
      contactMatchesFixture: contact?.address === fictional[id]?.address && contact?.phone === fictional[id]?.phone,
    })),
  });
  verify(typeof result?.requestId === "string", "missing tracking ID");
  return { response, result };
}
async function start(allowed = true) {
  const { response, result } = await request("start");
  if (!allowed) {
    verify(response.status === 409 && result.error?.message === "目前演練名額已滿，請稍後再試", "capacity rejection");
    return;
  }
  verify(response.status === 201 && result.eventId, "start failed");
  const drill = { eventId: result.eventId, panels: result.panels, tokens: {}, slot: undefined };
  drills.set(drill.eventId, drill);
  verify(response.headers.get("cache-control")?.includes("no-store") && typeof result.endsAt === "number", "start must be private");
  drill.tokens.officer = await signIn(drill, "officer");
  const row = await service.from("drills").select("queue_group_id,phase").eq("event_id", drill.eventId).single();
  record("read-assigned-slot", { http: row.status, phase: row.data?.phase, queueGroup: row.data?.queue_group_id });
  verify(!row.error && row.data?.phase === "active", "missing active drill slot");
  drill.slot = row.data.queue_group_id;
  return drill;
}
async function signIn(drill, role) {
  const identity = createClient(backend.origin, vars.AMPLIFY_BACKEND_PUBLISHABLE_KEY, {
    auth: { authMode: "token", sessionStore: "memory", crossTabSync: false },
  });
  const data = await identity.auth.signIn.email(drill.panels?.[role] ?? {});
  record("sign-in", { eventId: drill.eventId, role, tokenIssued: Boolean(data.data?.session?.access_token),
    errorCode: data.error?.code, http: data.error?.status ?? "unknown" });
  verify(data.data?.session?.access_token, "temporary account sign-in failed");
  drill.tokens[role] = data.data.session.access_token;
  return drill.tokens[role];
}
async function countDrills() {
  const result = await service.from("drills").select("event_id", { count: "exact", head: true });
  record("active-and-closing-rows", { http: result.status, count: result.count });
  verify(!result.error && typeof result.count === "number", "unable to count drills");
  return result.count;
}
async function countAccounts() {
  const response = await auth.listUsers({ limit: 1, search: { field: "email", value: "mudlease-" } });
  record("drill-account-count", { count: response.data?.total, http: response.error?.status ?? "unknown", errorCode: response.error?.code });
  verify(!response.error && typeof response.data?.total === "number", "unable to count temporary accounts");
  return response.data.total;
}
async function end(drill) {
  if (!drill.tokens.officer) await signIn(drill, "officer");
  const { response, result } = await request("end", drill.tokens.officer, { eventId: drill.eventId });
  verify(response.ok && result.status === "ended", "end failed");
  drills.delete(drill.eventId);
}
async function inspectQueues(drill) {
  let total = 0;
  for (const suffix of ["", "-dlq"]) {
    const QueueName = `mudlease-preview-pool-${drill.slot}${suffix}`;
    const { QueueUrl, $metadata: lookup } = await sqs.send(new GetQueueUrlCommand({ QueueName }));
    verify(QueueUrl, "queue URL not found");
    const { Attributes, $metadata } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl,
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"],
    }));
    record("queue-after-cleanup", { queue: QueueName, lookupHttp: lookup.httpStatusCode,
      http: $metadata.httpStatusCode, counts: Attributes });
    verify(Object.values(Attributes ?? {}).length === 3 && Object.values(Attributes).every((count) => count === "0"), "queue not empty");
    total += Object.values(Attributes).reduce((sum, count) => sum + Number(count), 0);
  }
  return total;
}
function client(token) {
  return createClient(backend.origin, vars.AMPLIFY_BACKEND_PUBLISHABLE_KEY, { webTokenProvider: () => token });
}
async function contactCheck(token, eventId, id, allowed, label) {
  const result = await client(token).from("task_contacts").select("task_id,address,phone").eq("event_id", eventId).eq("task_id", id);
  const contact = result.data?.find((row) => row.task_id === id);
  const matches = contact?.address === fictional[id].address && contact?.phone === fictional[id].phone;
  record(label, { http: result.status, taskId: id, matches, rows: result.data?.length });
  verify(!result.error && (allowed ? matches && result.data.length === 1 : result.data.length === 0), label);
}
async function rlsWrites(drill) {
  const user = client(drill.tokens.officer);
  const fields = {
    drills: ["event_id,ends_at", { queue_group_id: "diagnostic-test" }],
    drill_members: ["event_id,member_role", { member_role: "team_b" }],
    households: ["event_id,household_id", { household_id: "diagnostic-test" }],
    tasks: ["event_id,task_id,dead_lettered", { dead_lettered: true }],
    task_contacts: ["event_id,task_id,address,phone", { phone: "000-000-0099" }],
    leases: ["event_id,task_id,lease_id,completion_report", { completion_report: "diagnostic-test" }],
    household_statements: ["event_id,statement_id,adopted", { adopted: true }],
  };
  for (const [name, [columns, patch]] of Object.entries(fields)) {
    const read = async () => user.from(name).select(columns).eq("event_id", drill.eventId);
    const initial = await read();
    verify(!initial.error && initial.data.length >= 1, `RLS seeded rows: ${name}`);
    for (const verb of ["insert", "update", "delete"]) {
      const builder = user.from(name);
      const result = await (verb === "insert" ? builder.insert({ event_id: drill.eventId, ...patch })
        : verb === "update" ? builder.update(patch).eq("event_id", drill.eventId) : builder.delete().eq("event_id", drill.eventId));
      record("direct-mutation", { table: name, verb, http: result.status, errorCode: result.error?.code });
      verify(result.status === 403 && result.error?.code === "42501", `${name} ${verb} did not reject with 42501`);
    }
    const after = await read();
    const normalize = (rows) => rows.map((row) => JSON.stringify(row)).sort().join("\n");
    const identical = !after.error && normalize(initial.data) === normalize(after.data);
    record("direct-mutation-control", { table: name, unchanged: identical, httpBefore: initial.status, httpAfter: after.status });
    verify(identical, `${name} changed unexpectedly`);
  }
}

async function cooldownWrites(drill) {
  const table = "mudlease_queue_cooldowns";
  const read = () => service.from(table).select("queue_group_id,reusable_at").order("queue_group_id");
  const initial = await read();
  verify(!initial.error && initial.data.length > 0, "cooldown row must be seeded by an ended drill");
  const slot = initial.data[0].queue_group_id;
  const user = client(drill.tokens.officer);
  for (const verb of ["insert", "update", "delete"]) {
    const builder = user.from(table);
    const result = await (verb === "insert" ? builder.insert({ queue_group_id: slot, reusable_at: new Date().toISOString() })
      : verb === "update" ? builder.update({ reusable_at: new Date().toISOString() }).eq("queue_group_id", slot)
        : builder.delete().eq("queue_group_id", slot));
    record("direct-mutation", { table, verb, http: result.status, errorCode: result.error?.code });
    verify(result.status === 403 && result.error?.code === "42501", `cooldown ${verb} did not reject with 42501`);
  }
  const after = await read();
  const unchanged = !after.error && JSON.stringify(initial.data) === JSON.stringify(after.data);
  record("direct-mutation-control", { table, unchanged, httpBefore: initial.status, httpAfter: after.status });
  verify(unchanged, "cooldown row changed after direct writes");
}

async function expiryReads(drill, visible, taskId) {
  const fields = {
    drills: ["queue_group_id", "queue_group_id", drill.slot],
    drill_members: ["member_role", "member_role", "officer"],
    households: ["household_id", "household_id", "house-1"],
    tasks: ["task_id", "task_id", taskId],
    task_contacts: ["task_id,address,phone", "address", fictional[taskId].address],
    leases: ["task_id,lease_id", "task_id", taskId],
    household_statements: ["source_id,adopted", "source_id", "resident"],
    household_needs: ["need_description", "need_description", "待確認"],
  };
  const reader = client(drill.tokens.officer);
  for (const [table, [columns, field, expected]] of Object.entries(fields)) {
    const result = await reader.from(table).select(columns).eq("event_id", drill.eventId);
    const matches = result.data?.some((row) => row[field] === expected);
    record("expiry-rls", { http: result.status, table, visible, matches, rows: result.data?.length });
    verify(!result.error && (visible ? matches : result.data?.length === 0), `expiry read: ${table}`);
  }
}

async function reviewFixes() {
  verify(await countDrills() === 0 && await countAccounts() === 0, "preview is not empty");
  const live = await start();
  const expired = await start();
  const eventId = live.eventId;
  const { data: stored, status: storedHttp, error } = await service.from("drills").select("ends_at").eq("event_id", eventId).single();
  verify(!error && Date.parse(stored.ends_at) - Date.now() > 1_770_000 && Date.parse(stored.ends_at) - Date.now() <= 1_800_000,
    "persisted deadline is not 30 minutes from start");
  record("persisted-deadline", { http: storedHttp, endsAt: stored.ends_at });
  const choice = { householdId: "house-1", sourceId: "resident" };
  for (const [action, body] of [["adopt", choice], ["board", {}]]) {
    const rejected = await request(action, null, { eventId, ...body });
    verify(rejected.response.status === 401 && rejected.result.error?.code === "UNAUTHORIZED", `anonymous ${action}`);
  }
  const adopted = await request("adopt", live.tokens.officer, { eventId, ...choice });
  verify(adopted.response.ok && adopted.result.status === "adopted" && adopted.result.sourceId === choice.sourceId, "adopt action failed");
  const board = await request("board", live.tokens.officer, { eventId });
  const dispute = board.result.rows?.find((row) => row.id === "house-1");
  verify(board.response.ok && dispute?.needDescription === "門口仍有積泥，需要清理。" && dispute.state === "pending", "adoption not reflected on board");
  const liveClaim = await request("claim", await signIn(live, "team_a"), { eventId });
  verify(liveClaim.response.ok && liveClaim.result.status === "leased", "claim failed");
  const otherClaim = await request("claim", await signIn(expired, "team_a"), { eventId: expired.eventId });
  verify(otherClaim.response.ok && otherClaim.result.status === "leased", "expiry fixture claim failed");
  await expiryReads(expired, true, otherClaim.result.taskId);
  const changed = await service.from("drills").update({ ends_at: new Date(Date.now() - 60_000).toISOString() })
    .eq("event_id", expired.eventId).select("event_id,ends_at").single();
  verify(!changed.error && changed.data?.event_id === expired.eventId && Date.parse(changed.data.ends_at) < Date.now(), "could not expire the probe drill");
  expired.needsSweep = true;
  record("expire-probe-drill", { http: changed.status, eventId: expired.eventId, endsAt: changed.data.ends_at });
  const retained = await service.from("tasks").select("task_id").eq("event_id", expired.eventId).eq("task_id", otherClaim.result.taskId).single();
  verify(!retained.error && retained.data?.task_id === otherClaim.result.taskId, "expiry RLS has no retained-row control");
  record("expiry-admin-control", { http: retained.status, taskId: retained.data.task_id });
  await expiryReads(expired, false, otherClaim.result.taskId);
  const sweep = await request("sweep");
  verify(sweep.response.ok && sweep.result.cleaned === 1 && sweep.result.failed === 0, "anonymous sweep did not clear exactly the expired drill");
  drills.delete(expired.eventId);
  const remaining = await service.from("drills").select("event_id");
  verify(!remaining.error && remaining.data.length === 1 && remaining.data[0].event_id === eventId, "sweep altered the live drill");
  record("sweep-live-control", { http: remaining.status, eventId: remaining.data[0].event_id });
  const repeated = await request("sweep");
  verify(repeated.response.ok && repeated.result.cleaned === 0 && repeated.result.failed === 0, "repeated sweep not idempotent");
  await end(live);
  await sleep(62_000);
  let total = 0;
  for (let group = 1; group <= 20; group++) total += await inspectQueues({ slot: String(group).padStart(2, "0") });
  record("pool-after-cleanup", { queues: 40, approximateMessages: total });
}

async function main() {
  if (stage === "review-fixes") return reviewFixes();
  if (stage === "empty") { verify(await countDrills() === 0 && await countAccounts() === 0, "preview is not empty"); return; }
  if (stage === "cap") {
    verify(await countDrills() === 0 && await countAccounts() === 0, "capacity baseline is not empty");
    for (let i = 0; i < 20; i++) await start();
    verify(new Set(Array.from(drills.values(), ({ slot }) => slot)).size === 20, "active drill slots overlap");
    verify(await countDrills() === 20 && await countAccounts() === 60, "capacity setup counts differ");
    await start(false);
    verify(await countDrills() === 20 && await countAccounts() === 60, "capacity request left side effects");
    return;
  }
  const drill = await start();
  const eventId = drill.eventId;
  if (stage === "smoke") {
    for (const role of roles.slice(1)) await signIn(drill, role);
    const board = await request("board", drill.tokens.officer, { eventId });
    verify(board.response.ok && board.result.rows?.some((row) => row.id === "house-1" && row.state === "pending"), "smoke board failed");
    await cooldownWrites(drill);
    const claim = await request("claim", drill.tokens.team_a, { eventId });
    verify(claim.response.ok && claim.result.status === "leased", "smoke claim failed");
    return;
  }
  const alpha = await signIn(drill, "team_a");
  if (stage === "sqs-fault") {
    const { response, result } = await request("claim", alpha, { eventId });
    verify(response.status === 502 && result.error?.code === "SQS_REQUEST_FAILED", "SQS fault not surfaced");
    return;
  }
  if (stage === "db-fault") {
    let rows;
    for (let attempt = 0; attempt < 12; attempt++) {
      const { response, result } = await request("claim", alpha, { eventId });
      verify(response.status === 502 && result.error?.code === "DATABASE_WRITE_FAILED"
        || response.status === 200 && result.status === "empty", "unexpected failed-lease request outcome");
      rows = (await request("board", drill.tokens.officer, { eventId })).result.rows;
      if (rows?.some((row) => row.needsReview)) break;
    }
    const held = rows?.find((row) => row.needsReview);
    verify(held?.id && held.missedLeases === 0 && held.state === "pending", "failure DLQ review not surfaced");
    const returned = await request("return", drill.tokens.officer, { eventId, taskId: held.id });
    verify(returned.response.ok && returned.result.status === "returned", "return failed");
    const refreshed = (await request("board", drill.tokens.officer, { eventId })).result.rows;
    verify(refreshed?.some((row) => row.id === held.id && row.state === "pending" && !row.needsReview), "task not put back pending");
    return;
  }
  verify(stage === "main", "unknown stage");
  const beta = await signIn(drill, "team_b");
  const other = await start();
  for (const [actor, status] of [[undefined, 401], ["aaa.bbb.ccc", 401], [other.tokens.officer, 403]]) {
    const failure = await request("board", actor, { eventId });
    verify(failure.response.status === status, "authorization status mismatch");
  }
  const board = await request("board", drill.tokens.officer, { eventId });
  const disputed = board.result.rows?.find((row) => row.id === "house-1");
  verify(board.response.ok && disputed?.needDescription === "待確認" && disputed.statements?.length === 2, "seeded script missing");
  const claim = async (token) => (await request("claim", token, { eventId })).result;
  const [first, second] = await Promise.all([claim(alpha), claim(beta)]);
  verify(first.status === "leased" && second.status === "leased" && first.taskId !== second.taskId, "concurrent claims are not disjoint");
  await contactCheck(alpha, eventId, first.taskId, true, "live-holder-rls");
  await contactCheck(beta, eventId, first.taskId, false, "non-holder-rls");
  await contactCheck(other.tokens.officer, eventId, first.taskId, false, "other-drill-rls");
  const complete = await request("complete", beta, { eventId, taskId: second.taskId, leaseId: second.leaseId, report: "演練清理完成" });
  verify(complete.response.ok && complete.result.status === "completed", "complete failed");
  await end(other);
  await rlsWrites(drill);
  let latest = first;
  for (let n = 2; n <= 3; n++) {
    await sleep(Math.max(0, latest.expiresAt - Date.now()) + 1_500);
    if (n === 2) await contactCheck(alpha, eventId, first.taskId, false, "expired-holder-rls");
    for (let retries = 0; retries < 6; retries++) {
      latest = await claim(n === 2 ? beta : alpha);
      if (latest.status === "leased") break;
    }
    verify(latest.status === "leased" && latest.taskId === first.taskId && latest.leaseId === n, "next lease did not reappear");
  }
  await sleep(Math.max(0, latest.expiresAt - Date.now()) + 1_500);
  let referred;
  for (let attempt = 0; attempt < 8; attempt++) {
    verify((await claim(beta)).status === "empty", "fourth delivery should route to DLQ");
    referred = (await request("board", drill.tokens.officer, { eventId })).result.rows?.find((row) => row.id === first.taskId);
    if (referred?.state === "referred") break;
  }
  verify(referred?.missedLeases === 3 && referred.reason === "lease-expired", "referral count mismatch");
  const check = await service.from("tasks").select("task_id,dead_lettered").eq("event_id", eventId).eq("task_id", first.taskId).single();
  record("actual-dlq-stamp", { http: check.status, taskId: check.data?.task_id, deadLettered: check.data?.dead_lettered });
  verify(check.data?.dead_lettered === true, "referred task not reconciled from SQS DLQ");
  await end(drill);
  await sleep(62_000);
  await inspectQueues(drill);
}

try {
  record("preview", { deploymentId: deployment.DeploymentId, mode: stage });
  await main();
} catch (error) {
  record("failure", { label: error instanceof FailedCheck ? error.message : "SDK or transport failure",
    http: Number.isInteger(error?.$metadata?.httpStatusCode) ? error.$metadata.httpStatusCode : "unknown" });
  process.exitCode = 1;
} finally {
  for (const drill of drills.values()) {
    try {
      if (drill.needsSweep) {
        const swept = await request("sweep");
        verify(swept.response.ok && swept.result.failed === 0, "sweep retry failed");
      } else await end(drill);
    } catch { record("cleanup-failed", { eventId: drill.eventId }); process.exitCode = 1; }
  }
  try {
    if (stage !== "empty" && (await countDrills() !== 0 || await countAccounts() !== 0)) process.exitCode = 1;
  } catch { process.exitCode = 1; }
  sqs.destroy();
}
