import { beforeEach, expect, test, vi } from "vitest";

const fake = vi.hoisted(() => ({
  signIn: vi.fn(),
  getSession: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@aws-amplifygen3/backend-client-js", () => ({
  createClient: () => ({
    auth: { signIn: { email: fake.signIn }, getSession: fake.getSession },
    from: fake.from,
  }),
}));

async function loadPanelSession() {
  vi.resetModules();
  vi.stubEnv("MUDLEASE_BACKEND_URL", "https://example.invalid");
  vi.stubEnv("MUDLEASE_PUBLISHABLE_KEY", "publishable-test-key");
  return import("./panel-session");
}

function query(result: unknown, reject = false) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    maybeSingle: () => reject ? Promise.reject(result) : Promise.resolve(result),
    then: (resolve: (value: unknown) => unknown, rejectResult?: (error: unknown) => unknown) =>
      Promise.reject(result).then(resolve, rejectResult),
  };
  return builder;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  fake.getSession.mockResolvedValue({ data: { session: { access_token: "test-token" } } });
});

test("signInPanel turns a rejected offline SDK login into a Failure", async () => {
  fake.signIn.mockRejectedValue({ status: 0, requestId: "signin-request-1", message: "offline" });
  const { signInPanel } = await loadPanelSession();

  const result = await signInPanel("team_a", "event-1", { email: "a@example.invalid", password: "secret" });

  expect(result).toEqual({ ok: false, failure: {
    code: "NETWORK_UNREACHABLE", status: 0, requestId: "signin-request-1", detail: "offline",
  } });
});

test("signInPanel keeps a non-fetch TypeError under the action fallback", async () => {
  fake.signIn.mockRejectedValue(new TypeError("Cannot read properties of undefined"));
  const { signInPanel } = await loadPanelSession();

  const result = await signInPanel("team_a", "event-1", { email: "a@example.invalid", password: "secret" });

  expect(result).toEqual({ ok: false, failure: {
    code: "SIGN_IN_FAILED", status: 0, requestId: null, detail: "Cannot read properties of undefined",
  } });
});

test.each(["Failed to fetch", "NetworkError", "Load failed", "fetch failed"])(
  "signInPanel maps a fetch network error (%s) to NETWORK_UNREACHABLE",
  async (message) => {
    fake.signIn.mockRejectedValue(new TypeError(message));
    const { signInPanel } = await loadPanelSession();

    const result = await signInPanel("team_a", "event-1", { email: "a@example.invalid", password: "secret" });

    expect(result).toEqual({ ok: false, failure: {
      code: "NETWORK_UNREACHABLE", status: 0, requestId: null, detail: message,
    } });
  },
);

test("readLeaseView turns a rejected contact query into a Failure", async () => {
  fake.from.mockImplementation((table: string) => table === "task_contacts"
    ? query({ status: 503, requestId: "read-request-1", message: "unavailable" }, true)
    : query({ data: [], status: 200, error: null }));
  const { readLeaseView } = await loadPanelSession();
  const session = { role: "team_a" as const, client: {} as never, accountId: "account-1" };
  session.client = {
    auth: { getSession: fake.getSession },
    from: fake.from,
  } as never;

  const result = await readLeaseView(session, "event-1", "house-1");

  expect(result).toEqual({ ok: false, failure: {
    code: "DATABASE_REQUEST_FAILED", status: 503, requestId: "read-request-1", detail: "unavailable",
  } });
});

test("readLeases turns a rejected lease query into a Failure", async () => {
  fake.from.mockImplementation(() => query({ status: 502, requestId: "leases-request-1", message: "bad gateway" }, true));
  const { readLeases } = await loadPanelSession();
  const session = { role: "team_b" as const, client: {} as never, accountId: "account-2" };
  session.client = {
    auth: { getSession: fake.getSession },
    from: fake.from,
  } as never;

  const result = await readLeases(session, "event-1", "house-1");

  expect(result).toEqual({ ok: false, failure: {
    code: "DATABASE_REQUEST_FAILED", status: 502, requestId: "leases-request-1", detail: "bad gateway",
  } });
});
