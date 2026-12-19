import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { createServerAdmin } from "@aws-amplifygen3/auth-js/server";
import { createClient } from "@aws-amplifygen3/backend-client-js";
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

async function run() {
  const { AWS_PROFILE, AWS_REGION, AWS_AMPLIFY_TELEMETRY,
    AMPLIFY_BACKEND_URL, AMPLIFY_BACKEND_PUBLISHABLE_KEY } = process.env;
  if (!ensure(AWS_PROFILE === "mudlease" && AWS_REGION === "us-east-1" && AWS_AMPLIFY_TELEMETRY === "0"
    && AMPLIFY_BACKEND_URL && AMPLIFY_BACKEND_PUBLISHABLE_KEY, "configuration")) return;

  const appUrl = configuredUrl(process.argv[2], (host) => host.startsWith("preview-") && host.endsWith(".amplify.app"));
  const backendUrl = configuredUrl(AMPLIFY_BACKEND_URL, (host) => host.endsWith(".backend.amplify.app"));
  const apiUrl = new URL("/probe/api", appUrl);
  const awsCredentialsProvider = fromIni({ profile: AWS_PROFILE });
  const admin = createServerAdmin({ baseUrl: `${backendUrl}/auth`, awsCredentialsProvider, region: AWS_REGION });
  const seeder = createClient(backendUrl, { awsCredentialsProvider });

  async function fixture(label) {
    const email = `${randomUUID()}@${["example", "invalid"].join(".")}`;
    const password = randomUUID();
    const created = await admin.createUser({ email, password, name: `Probe ${label}` });
    const ownerId = created.data?.user?.id;
    record("admin-create-user", { label, ok: Boolean(ownerId) && !created.error, code: created.error?.code });
    if (!ensure(ownerId && !created.error, `admin-create-${label}`)) return null;

    const seed = await seeder.from(table).insert({ owner_id: ownerId, label });
    record("seed", { label, status: seed.status, code: seed.error?.code });
    if (!ensure(seed.success, `seed-${label}`)) return null;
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
    };
    record(step, { status: response.status, ...body });
    return { status: response.status, ...body };
  }

  const first = await fixture("A");
  if (!first) return;
  const second = await fixture("B");
  if (!second) return;
  const [a, b] = await Promise.all([signIn(first), signIn(second)]);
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

  const denied = await request("outside-queue", a.token, "POST", "forbidden");
  ensure(denied.status === 403 && denied.error === "AccessDenied", "outside-queue");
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
}

try {
  await run();
} catch (error) {
  record("runner-failed", { type: error instanceof Error ? error.name : "UnknownError" });
  process.exitCode = 1;
}
