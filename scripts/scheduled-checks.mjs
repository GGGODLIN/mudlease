// Scheduled checks against a deployed MudLease site, run by .github/workflows/scheduled-checks.yml.
//   node scripts/scheduled-checks.mjs sweep <site-url>   clear drills past their 30-minute limit
//   node scripts/scheduled-checks.mjs probe <site-url>   start a drill, read its tasks as the officer panel, end it
// A failed step exits 1, which fails the GitHub Actions job; that failed run is the alert.
import { pathToFileURL } from "node:url";

export const UNSET = "PRODUCTION_URL_NOT_SET";
const requestTimeoutMs = 35_000;
const backendUrlPattern = /https:\/\/[a-z0-9-]+\.backend\.amplify\.app/g;
const tokenLiteralPattern = /"(eyJ[\w-]+\.[\w-]+\.[\w-]+)"/g;
const publishableKeyClaim = "https://amplifygen3.aws/claims/apikey_type";

export class CheckFailed extends Error {}

export function siteUrl(raw) {
  const value = raw?.trim() ?? "";
  if (!value || value === UNSET) {
    throw new CheckFailed(`No site URL. Pass the URL printed by \`aws amplifygen3 deploy\`; the workflow reads MUDLEASE_URL, which is still ${UNSET}.`);
  }
  let url;
  try { url = new URL(value); } catch { throw new CheckFailed(`Not a URL: ${value}`); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new CheckFailed(`Expected an https site root such as https://example.amplify.app, got ${value}`);
  }
  return url;
}

function cause(error) {
  return error?.cause?.code ?? error?.name ?? "unknown error";
}

async function send(fetchImpl, url, init, step) {
  try {
    return await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(requestTimeoutMs), ...init });
  } catch (error) {
    throw new CheckFailed(`${step}: request to ${url.origin} failed (${cause(error)})`);
  }
}

async function callDrill(site, { fetch: fetchImpl, log }, action, { token, body = {} } = {}) {
  const response = await send(fetchImpl, new URL(`/api/drills/${action}`, site), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }, action);
  const payload = await response.json().catch(() => null);
  const requestId = typeof payload?.requestId === "string" ? payload.requestId : null;
  const errorCode = typeof payload?.error?.code === "string" ? payload.error.code : null;
  log({ step: action, http: response.status, requestId, errorCode });
  const describe = `HTTP ${response.status}${errorCode ? ` ${errorCode}` : ""}${requestId ? `, request ID ${requestId}` : ""}`;
  return { status: response.status, payload, requestId, describe };
}

function claims(token) {
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")); } catch { return null; }
}

// The browser panels sign in with the backend address and publishable key that the build inlines into the page.
// Reading them from the served scripts checks the same values a judge's browser gets.
async function backendConfig(site, { fetch: fetchImpl, log }) {
  const home = await send(fetchImpl, site, {}, "home page");
  if (home.status !== 200) throw new CheckFailed(`home page: expected HTTP 200 from ${site.origin}, got HTTP ${home.status}`);
  const html = await home.text();
  const scripts = [...new Set([...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((match) => new URL(match[1], site).href))]
    .map((href) => new URL(href)).filter((url) => url.origin === site.origin);
  const urls = new Set();
  const keys = new Set();
  for (const script of scripts) {
    const response = await send(fetchImpl, script, {}, "page script");
    if (response.status !== 200) continue;
    const source = await response.text();
    for (const [url] of source.matchAll(backendUrlPattern)) urls.add(url);
    for (const [, token] of source.matchAll(tokenLiteralPattern)) if (claims(token)?.[publishableKeyClaim]) keys.add(token);
  }
  log({ step: "home", http: home.status, scripts: scripts.length, backendUrls: urls.size, publishableKeys: keys.size });
  if (urls.size !== 1 || keys.size !== 1) {
    throw new CheckFailed(`home page: expected one backend address and one publishable key in the page scripts, found ${urls.size} and ${keys.size}; the drill panels could not sign in either`);
  }
  return { url: [...urls][0], publishableKey: [...keys][0] };
}

export async function sweep(site, deps) {
  const { status, payload, requestId, describe } = await callDrill(site, deps, "sweep");
  if (status !== 200 || !Number.isInteger(payload?.cleaned) || !Number.isInteger(payload?.failed)) {
    throw new CheckFailed(`sweep: expected HTTP 200 with cleaned and failed counts, got ${describe}`);
  }
  if (payload.failed > 0) {
    throw new CheckFailed(`sweep: ${payload.failed} expired drill(s) could not be cleared (request ID ${requestId}); search the runtime log for that ID`);
  }
  return { cleaned: payload.cleaned, failed: payload.failed };
}

export async function probe(site, deps) {
  const backend = await backendConfig(site, deps);
  const started = await callDrill(site, deps, "start");
  const officer = started.payload?.panels?.officer;
  if (started.status !== 201 || typeof started.payload?.eventId !== "string" || !officer) {
    throw new CheckFailed(`start: expected HTTP 201 with a new drill, got ${started.describe}`);
  }
  const { eventId } = started.payload;
  const failures = [];
  let token = null;
  try {
    token = await deps.signIn(backend, officer);
    deps.log({ step: "sign-in", role: "officer", tokenIssued: true });
    const board = await callDrill(site, deps, "board", { token, body: { eventId } });
    const rows = board.payload?.rows;
    if (board.status !== 200 || !Array.isArray(rows) || rows.length === 0) {
      throw new CheckFailed(`board: expected HTTP 200 with the drill's tasks, got ${board.describe}`);
    }
    const readable = rows.filter((row) => typeof row?.id === "string" && typeof row?.contact?.address === "string");
    deps.log({ step: "tasks", rows: rows.map((row) => ({ id: row?.id, state: row?.state })), addressesVisible: readable.length });
    if (readable.length !== rows.length) {
      throw new CheckFailed(`board: the officer read ${rows.length} task(s) but only ${readable.length} address(es); row level security should show every address to the drill's officer`);
    }
  } catch (error) {
    failures.push(error instanceof CheckFailed ? error.message : `sign-in: ${error?.message ?? error}`);
  }
  const leftRunning = `drill ${eventId} stays until its 30-minute limit, then the sweep clears it`;
  if (!token) {
    failures.push(`end: no officer token, so ${leftRunning}`);
  } else {
    try {
      const ended = await callDrill(site, deps, "end", { token, body: { eventId } });
      if (ended.status !== 200 || ended.payload?.status !== "ended") failures.push(`end: expected HTTP 200 ended, got ${ended.describe}; ${leftRunning}`);
    } catch (error) {
      failures.push(`${error.message}; ${leftRunning}`);
    }
  }
  if (failures.length) throw new CheckFailed(failures.join(" | "));
}

async function signInWithSdk(backend, credentials) {
  // Loaded only for the probe, so the sweep job runs without installing dependencies.
  const { createClient } = await import("@aws-amplifygen3/backend-client-js");
  const client = createClient(backend.url, backend.publishableKey, {
    auth: { authMode: "token", sessionStore: "memory", crossTabSync: false },
  });
  const { data, error } = await client.auth.signIn.email(credentials);
  const token = data?.session?.access_token;
  if (error || !token) {
    throw new CheckFailed(`sign-in: the officer's temporary account could not sign in (${error?.code ?? "no token"}, HTTP ${error?.status ?? "unknown"})`);
  }
  return token;
}

function annotate(command, message) {
  // GitHub Actions shows ::error lines on the run summary; escape the characters its workflow commands reserve.
  const escaped = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.log(`::error title=MudLease ${command} failed::${escaped}`);
}

async function main([command, raw]) {
  const log = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  try {
    if (command !== "sweep" && command !== "probe") throw new CheckFailed("Usage: node scripts/scheduled-checks.mjs <sweep|probe> <site-url>");
    const site = siteUrl(raw);
    log({ step: command, site: site.origin });
    const deps = { fetch, log, signIn: signInWithSdk };
    const outcome = command === "sweep" ? await sweep(site, deps) : await probe(site, deps);
    log({ step: "result", ok: true, ...outcome });
  } catch (error) {
    const message = error instanceof CheckFailed ? error.message : `Unexpected error: ${error?.message ?? error}`;
    console.error(JSON.stringify({ at: new Date().toISOString(), step: "failure", message }));
    if (process.env.GITHUB_ACTIONS === "true") annotate(command ?? "check", message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
