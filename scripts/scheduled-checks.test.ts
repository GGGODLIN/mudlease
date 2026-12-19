import { describe, expect, it } from "vitest";
import { probe, siteUrl, sweep, UNSET } from "./scheduled-checks.mjs";

const site = new URL("https://example.amplify.app/");
const backendUrl = "https://source-upload-abc123--example.backend.amplify.app";
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
// Shaped like the key Next.js inlines into the page: only the claim name matters to the probe.
const publishableKey = `${encode({ alg: "none" })}.${encode({ "https://amplifygen3.aws/claims/apikey_type": "publishable" })}.sig`;

type Reply = { status: number; body: unknown };
type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };

function fakeSite(replies: Partial<Record<string, Reply>> = {}) {
  const defaults: Record<string, Reply> = {
    "GET /": { status: 200, body: '<html><script src="/_next/static/chunks/app.js" async=""></script></html>' },
    "GET /_next/static/chunks/app.js": { status: 200, body: `createClient("${backendUrl}","${publishableKey}",{})` },
    "POST /api/drills/start": { status: 201, body: {
      eventId: "event-1", endsAt: 0, requestId: "req-start",
      panels: { officer: { email: "officer@example.invalid", password: "pw" } },
    } },
    "POST /api/drills/board": { status: 200, body: { requestId: "req-board", rows: [
      { id: "house-1", state: "pending", contact: { address: "Drill address", phone: "000" } },
      { id: "house-2", state: "pending", contact: { address: "Drill address 2", phone: "001" } },
    ] } },
    "POST /api/drills/end": { status: 200, body: { status: "ended", requestId: "req-end" } },
    "POST /api/drills/sweep": { status: 200, body: { cleaned: 0, failed: 0, requestId: "req-sweep" } },
  };
  const calls: Call[] = [];
  const fetch = async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    calls.push({ method, path: url.pathname, headers, body: init.body ? JSON.parse(String(init.body)) : null });
    const reply = replies[`${method} ${url.pathname}`] ?? defaults[`${method} ${url.pathname}`] ?? { status: 404, body: "not found" };
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status });
  };
  return { fetch, calls };
}

const quiet = () => {};

describe("site URL", () => {
  it("refuses the unset placeholder, an empty value and plain http before any request", () => {
    expect(() => siteUrl(UNSET)).toThrow(/No site URL/);
    expect(() => siteUrl("")).toThrow(/No site URL/);
    expect(() => siteUrl("http://example.amplify.app")).toThrow(/https/);
    expect(siteUrl("https://example.amplify.app").origin).toBe("https://example.amplify.app");
  });
});

describe("daily probe", () => {
  it("starts a drill, reads its tasks as the officer panel, then ends it", async () => {
    const { fetch, calls } = fakeSite();
    const signIns: unknown[] = [];
    await probe(site, { fetch, log: quiet, signIn: async (backend: unknown, credentials: unknown) => {
      signIns.push({ backend, credentials });
      return "officer.jwt.token";
    } });
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /", "GET /_next/static/chunks/app.js",
      "POST /api/drills/start", "POST /api/drills/board", "POST /api/drills/end",
    ]);
    expect(signIns).toEqual([{ backend: { url: backendUrl, publishableKey },
      credentials: { email: "officer@example.invalid", password: "pw" } }]);
    for (const call of calls.slice(3)) {
      expect(call.headers.authorization).toBe("Bearer officer.jwt.token");
      expect(call.body).toEqual({ eventId: "event-1" });
    }
  });

  it("still ends the drill, then fails naming the step, when the task read fails", async () => {
    const { fetch, calls } = fakeSite({ "POST /api/drills/board": {
      status: 502, body: { requestId: "req-board", error: { code: "SQS_REQUEST_FAILED" } },
    } });
    await expect(probe(site, { fetch, log: quiet, signIn: async () => "officer.jwt.token" }))
      .rejects.toThrow(/board.*HTTP 502.*SQS_REQUEST_FAILED/);
    expect(calls.at(-1)?.path).toBe("/api/drills/end");
  });

  it("fails when row level security hides an address from the officer", async () => {
    const { fetch } = fakeSite({ "POST /api/drills/board": { status: 200, body: { requestId: "req-board", rows: [
      { id: "house-1", state: "pending", contact: null },
    ] } } });
    await expect(probe(site, { fetch, log: quiet, signIn: async () => "officer.jwt.token" })).rejects.toThrow(/address/);
  });

  it("fails before starting a drill when the page carries no backend address", async () => {
    const { fetch, calls } = fakeSite({ "GET /_next/static/chunks/app.js": { status: 200, body: "console.log(1)" } });
    await expect(probe(site, { fetch, log: quiet, signIn: async () => "unused" })).rejects.toThrow(/backend address/);
    expect(calls.some(({ path }) => path.startsWith("/api/"))).toBe(false);
  });

  it("fails with the HTTP status when the URL is not a MudLease site, or with the cause when it is unreachable", async () => {
    const { fetch } = fakeSite({ "GET /": { status: 404, body: "not found" } });
    await expect(probe(site, { fetch, log: quiet, signIn: async () => "unused" })).rejects.toThrow(/HTTP 404/);
    const unreachable = async () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); };
    await expect(probe(site, { fetch: unreachable, log: quiet, signIn: async () => "unused" })).rejects.toThrow(/ENOTFOUND/);
  });
});

describe("sweep", () => {
  it("passes with the cleaned count and fails when an expired drill could not be cleared", async () => {
    await expect(sweep(site, { fetch: fakeSite().fetch, log: quiet })).resolves.toEqual({ cleaned: 0, failed: 0 });
    const { fetch } = fakeSite({ "POST /api/drills/sweep": { status: 200, body: { cleaned: 1, failed: 1, requestId: "req-sweep" } } });
    await expect(sweep(site, { fetch, log: quiet })).rejects.toThrow(/1 expired drill.*req-sweep/);
  });
});
