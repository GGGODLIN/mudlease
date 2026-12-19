import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { createClient } from "@aws-amplifygen3/backend-client-js";
import { PurgeQueueCommand, SQSClient } from "@aws-sdk/client-sqs";
import { fromIni } from "@aws-sdk/credential-providers";

const table = "probe_identity";

function record(step, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), step, ...fields }));
}

function ensure(condition, step) {
  if (!condition) {
    record(step, { passed: false });
    process.exitCode = 1;
    return false;
  }
  return true;
}

function configuredUrl(value, allowedHost) {
  const url = new URL(value);
  if (url.protocol !== "https:" || !allowedHost(url.hostname) || url.username || url.password) {
    throw new Error("Unexpected HTTPS endpoint");
  }
  return url.origin;
}

async function purgeQueues(queues, credentials, region) {
  const sqs = new SQSClient({ credentials, region, maxAttempts: 1 });
  try {
    for (const [queue, QueueUrl] of Object.entries(queues)) {
      try {
        await sqs.send(new PurgeQueueCommand({ QueueUrl }));
        record("purge-queue", { queue, passed: true });
      } catch (error) {
        const code = error instanceof Error ? error.name : "UnknownError";
        record("purge-queue", {
          queue,
          passed: false,
          code,
          cooldownSeconds: code === "PurgeQueueInProgress" ? 60 : undefined,
        });
        process.exitCode = 1;
        return false;
      }
    }
  } finally {
    sqs.destroy();
  }
  // A purge can delete messages sent during the following 60 seconds.
  await setTimeout(60_000);
  return true;
}

async function cleanup(step, label, action) {
  try {
    const { data, error, status, success } = await action();
    const passed = (success ?? data?.success) === true && !error;
    record(step, { label, passed, status, code: error?.code });
    if (!passed) process.exitCode = 1;
  } catch (error) {
    record(step, { label, passed: false, code: error instanceof Error ? error.name : "UnknownError" });
    process.exitCode = 1;
  }
}

async function run() {
  const { AWS_PROFILE, AWS_REGION, AWS_AMPLIFY_TELEMETRY,
    AMPLIFY_BACKEND_URL, AMPLIFY_BACKEND_PUBLISHABLE_KEY,
    MUDLEASE_PROBE_QUEUE_URL, MUDLEASE_PROBE_DLQ_URL } = process.env;
  if (!ensure(AWS_PROFILE === "mudlease" && AWS_REGION === "us-east-1" && AWS_AMPLIFY_TELEMETRY === "0"
    && AMPLIFY_BACKEND_URL && AMPLIFY_BACKEND_PUBLISHABLE_KEY
    && MUDLEASE_PROBE_QUEUE_URL && MUDLEASE_PROBE_DLQ_URL
    && MUDLEASE_PROBE_QUEUE_URL !== MUDLEASE_PROBE_DLQ_URL, "configuration")) return;

  const appUrl = configuredUrl(process.argv[2], (host) => host.startsWith("preview-") && host.endsWith(".amplify.app"));
  const backendUrl = configuredUrl(AMPLIFY_BACKEND_URL, (host) => host.endsWith(".backend.amplify.app"));
  const apiUrl = new URL("/probe/api", appUrl);
  const awsCredentialsProvider = fromIni({ profile: AWS_PROFILE });
  const admin = createServerAdmin({ baseUrl: `${backendUrl}/auth`, awsCredentialsProvider, region: AWS_REGION });
  const seeder = createClient(backendUrl, { awsCredentialsProvider });
  const users = [];

  async function fixture(label, seedRow = true) {
    const email = `${randomUUID()}@${["example", "invalid"].join(".")}`;
    const password = randomUUID();
    const user = { label, email, ownerId: undefined, seedAttempted: false };
    users.push(user);
    const created = await admin.createUser({ email, password, name: `Probe ${label}` });
    const ownerId = created.data?.user?.id;
    user.ownerId = ownerId;
    record("admin-create-user", { label, ok: Boolean(ownerId) && !created.error, code: created.error?.code });
    if (!ensure(ownerId && !created.error, `admin-create-${label}`)) return null;

    if (seedRow) {
      user.seedAttempted = true;
      const seed = await seeder.from(table).insert({ owner_id: ownerId, label });
      record("seed", { label, status: seed.status, code: seed.error?.code });
      if (!ensure(seed.success, `seed-${label}`)) return null;
    }
    return { label, email, password };
  }

  async function signIn(fixture) {
    const client = createClient(backendUrl, AMPLIFY_BACKEND_PUBLISHABLE_KEY, {
      auth: { authMode: "token", sessionStore: "memory", crossTabSync: false },
    });
    const signedIn = await client.auth.signIn.email({ email: fixture.email, password: fixture.password });
    const token = signedIn.data?.session?.access_token;
    record("sign-in", { label: fixture.label, ok: Boolean(token), code: signedIn.error?.code });
    return token ? { label: fixture.label, client, token } : null;
  }

  async function request(step, token, method = "GET", action) {
    const url = new URL(apiUrl);
    if (action) url.searchParams.set("step", action);
    const response = await fetch(url, {
      method,
      redirect: "error",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const json = await response.json();
    const body = {
      rows: json.rows?.map((row) => row.label),
      id: json.id,
      messages: json.messages,
      error: json.error,
      code: json.code,
      sqsCalled: json.sqsCalled,
    };
    record(step, { status: response.status, ...body });
    return { status: response.status, ...body };
  }

  try {
    const purged = await purgeQueues({ source: MUDLEASE_PROBE_QUEUE_URL, dlq: MUDLEASE_PROBE_DLQ_URL },
      awsCredentialsProvider, AWS_REGION);
    if (!purged) return;

    const first = await fixture("A");
    if (!first) return;
    const second = await fixture("B");
    if (!second) return;
    const a = await signIn(first);
    const b = await signIn(second);
    if (!ensure(a && b, "two-sessions")) return;

    for (const session of [a, b]) {
      const direct = await session.client.from(table).select("label");
      const rows = direct.data?.map((row) => row.label);
      record("node-memory-client", { label: session.label, status: direct.status, rows, code: direct.error?.code });
      ensure(direct.success && rows?.length === 1 && rows[0] === session.label, `node-memory-${session.label}`);
      const routed = await request(`jwt-${session.label}`, session.token);
      ensure(routed.status === 200 && routed.rows?.length === 1 && routed.rows[0] === session.label, `jwt-${session.label}`);
    }

    for (const [step, token] of [["missing-jwt"], ["bad-jwt", "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJpbnZhbGlkIn0.invalid"]]) {
      const result = await request(step, token);
      ensure(result.status === 401 || result.status === 403
        || (result.status === 200 && result.rows?.length === 0), step);
    }
    if (process.exitCode) return;

    // Out-of-scope queue access is proven with IAM policy simulation instead: SQS answers
    // QueueDoesNotExist for a missing queue before any permission check, so a live call cannot show a denial.

    const unseeded = await fixture("unseeded", false);
    if (!unseeded) return;
    const session = await signIn(unseeded);
    if (!ensure(session, "unseeded-session")) return;
    const empty = await request("unseeded-get", session.token);
    if (!ensure(empty.status === 200 && empty.rows?.length === 0, "unseeded-get")) return;
    const forbidden = await request("unseeded-post", session.token, "POST", "send");
    if (!ensure(forbidden.status === 403 && forbidden.error === "Forbidden"
      && forbidden.sqsCalled === false, "unseeded-post")) return;

    const sent = await request("send", a.token, "POST", "send");
    if (!ensure(sent.status === 200 && sent.id, "send")) return;

    async function receive(step, expectedCount) {
      const response = await request(step, a.token, "POST", "receive");
      const messages = response.messages;
      return ensure(response.status === 200 && (expectedCount === 0 ? messages?.length === 0
        : (messages?.length === 1 && messages[0].id === sent.id && messages[0].receiveCount === expectedCount)), step);
    }

    const firstReceiveStarted = performance.now();
    if (!await receive("receive-1", 1)) return;
    if (!await receive("hidden-before-30s", 0)) return;
    const elapsedMs = Math.round(performance.now() - firstReceiveStarted);
    record("visibility-window-ms", { elapsedMs });
    if (!ensure(elapsedMs < 30_000, "visibility-window-ms")) return;
    await setTimeout(31_000);
    if (!await receive("reappeared-receive-2", 2)) return;
    await setTimeout(31_000);
    if (!await receive("receive-3", 3)) return;
    await setTimeout(31_000);
    if (!await receive("fourth-source-attempt", 0)) return;
    const redriven = await request("read-dlq", a.token, "POST", "dlq");
    ensure(redriven.status === 200 && redriven.messages?.length === 1
      && redriven.messages[0].id === sent.id, "read-dlq");
  } finally {
    for (const { ownerId, label, email, seedAttempted } of users) {
      let userId = ownerId;
      if (!userId) {
        // Account creation can succeed before its response is lost.
        await cleanup("find-user", label, async () => {
          const { data, error } = await admin.listUsers({ search: { field: "email", value: email } });
          if (!error) userId = data?.users.find((user) => user.email === email)?.id;
          return { success: !error, error };
        });
      }
      if (!userId) continue;
      if (seedAttempted) {
        await cleanup("delete-fixture", label, () => seeder.from(table).delete().eq("owner_id", userId));
      }
      await cleanup("revoke-sessions", label, () => admin.revokeUserSessions({ userId }));
      await cleanup("delete-user", label, () => admin.deleteUser({ userId }));
    }
  }
}

try {
  await run();
} catch (error) {
  record("runner-failed", { type: error instanceof Error ? error.name : "UnknownError" });
  process.exitCode = 1;
}
