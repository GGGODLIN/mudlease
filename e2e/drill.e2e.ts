import type { Page, Request } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  badges, bearer, claim, claimLease, countdownSeconds, expectDrillReady, Gate, pageNow, panel, saveEvidence,
  screenshotPath, startDrill, statementsText, subject,
} from "./support";

const isBackend = (url: string) => {
  const parsed = new URL(url);
  return parsed.pathname.startsWith("/api/") || parsed.hostname.endsWith(".backend.amplify.app");
};
const withoutQuery = (url: string) => url.split("?")[0];

async function setVisibility(page: Page, state: "hidden" | "visible") {
  // Playwright cannot hide a page (headless or headed); override the state and fire the browser event.
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("首頁載入時沒有任何後端請求，按開始演練後才連後端", async ({ page, traffic }) => {
  const seen: { url: string; method: string; type: string; phase: "load" | "after-start" }[] = [];
  let phase: "load" | "after-start" = "load";
  page.on("request", (request) => seen.push({ url: request.url(), method: request.method(), type: request.resourceType(), phase }));
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForTimeout(2_000);
  await expect(page.getByRole("button", { name: "Start drill", exact: true })).toBeVisible();
  const onLoad = seen.filter((entry) => entry.phase === "load");
  expect(onLoad.length).toBeGreaterThan(0);
  expect(onLoad.filter((entry) => isBackend(entry.url))).toEqual([]);

  phase = "after-start";
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expectDrillReady(page);
  const afterStart = seen.filter((entry) => entry.phase === "after-start" && isBackend(entry.url));
  // Positive control: the same filter does catch backend traffic once the drill starts.
  expect(afterStart.some((entry) => new URL(entry.url).pathname === "/api/drills/start")).toBe(true);
  expect(afterStart.some((entry) => new URL(entry.url).hostname.endsWith(".backend.amplify.app"))).toBe(true);
  saveEvidence("home-requests.json", {
    page: page.url(),
    onLoad: onLoad.map((entry) => ({ ...entry, url: withoutQuery(entry.url), backend: isBackend(entry.url) })),
    backendAfterStart: afterStart.map((entry) => ({ method: entry.method, url: withoutQuery(entry.url) })),
    drills: traffic.events.size,
  });
});

test("評審動線：兩分鐘內看到甲隊失去地址、乙隊領到同一戶；倒數歸零立即收起地址且只給一個下一步", async ({ page, traffic }) => {
  const steps: { step: string; ms: number; guide: string | null }[] = [];
  const guide = page.getByTestId("next-step");
  const mark = async (step: string) => steps.push({ step, ms: Date.now() - startedAt, guide: await guide.textContent().catch(() => null) });
  await page.goto("/");
  const startedAt = Date.now();
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expectDrillReady(page);
  const teamA = panel(page, "team_a");
  const teamB = panel(page, "team_b");
  await expect(guide).toContainText("Team A");
  await mark("drill ready");

  const first = await claimLease(page, "team_a");
  const house = (await teamA.getByTestId("lease-house").textContent()) ?? "";
  const address = (await teamA.getByTestId("lease-address").textContent()) ?? "";
  expect(address).toContain("Drill address:");
  await expect(guide).toContainText("Team B");
  await mark("team A leased");

  await claimLease(page, "team_b");
  await expect(teamB.getByTestId("lease-house")).not.toHaveText(house);
  await expect(guide).toContainText("Mark done");
  await teamB.getByLabel("One-line report").fill("Doorway cleared");
  await teamB.getByRole("button", { name: "Mark done" }).click();
  await expect(teamB.getByTestId("team-status")).toContainText("Marked done");
  await mark("team B completed the other house");

  // Positive control right before expiry: the address is on screen in the same selector.
  await page.waitForTimeout(Math.max(0, first.expiresAt - Date.now() - 2_500));
  await expect(teamA.getByTestId("lease-address")).toHaveText(address);
  let hiddenAt = 0;
  await expect.poll(async () => {
    const visible = await teamA.getByTestId("lease-address").isVisible();
    if (!visible && !hiddenAt) hiddenAt = Date.now();
    return visible;
  }, { timeout: 10_000, intervals: [100] }).toBe(false);
  await expect(teamA).not.toContainText(address);
  await expect(teamA.getByTestId("team-status")).toContainText("back in the queue");
  await expect(teamA.getByRole("button")).toHaveCount(1);
  await expect(teamA.getByRole("button")).toHaveText("Claim next house");
  await mark("team A lease expired");

  await expect(guide).toContainText("Team B");
  await claimLease(page, "team_b");
  await expect(teamB.getByTestId("lease-house")).toHaveText(house);
  await expect(teamB.getByTestId("lease-address")).toHaveText(address);
  await expect(teamA.getByTestId("team-status")).toContainText("another team took it over");
  await expect(teamA).not.toContainText(address);
  await expect(teamA.getByRole("button")).toHaveCount(1);
  const officerRow = panel(page, "officer").locator(`[data-testid="board-row"][data-task="${first.taskId}"]`);
  await expect(officerRow.getByTestId("board-holder")).toHaveText("Team B");
  await expect(officerRow.getByTestId("board-state")).toHaveText("Leased");
  await mark("team B holds team A's former house");
  const elapsed = Date.now() - startedAt;
  await page.screenshot({ path: screenshotPath("judge-flow-desktop.png"), fullPage: true });
  saveEvidence("judge-flow.json", {
    elapsedMs: elapsed, limitMs: 120_000, steps,
    expiry: { serverExpiresAt: first.expiresAt, addressHiddenAt: hiddenAt, hiddenAfterExpiryMs: hiddenAt - first.expiresAt },
    drills: traffic.events.size,
  });
  expect(hiddenAt - first.expiresAt).toBeLessThan(1_500);
  expect(elapsed).toBeLessThan(120_000);
});

test("切回分頁或斷線重連時先收起地址，重新查詢確認仍有效才顯示", async ({ page, context }) => {
  await startDrill(page);
  const teamA = panel(page, "team_a");
  await claimLease(page, "team_a");
  const address = (await teamA.getByTestId("lease-address").textContent()) ?? "";
  const gate = new Gate();
  const recheck: string[] = [];
  await page.route("**/rest/task_contacts**", async (route) => {
    recheck.push(route.request().url());
    await gate.pass();
    await route.continue();
  });

  gate.close();
  await setVisibility(page, "hidden");
  await expect(teamA.getByTestId("lease-address")).toHaveCount(0);
  await setVisibility(page, "visible");
  await expect(teamA.getByTestId("lease-address")).toHaveCount(0);
  await expect(teamA.getByTestId("team-status")).toContainText("Rechecking");
  await expect(teamA).not.toContainText(address);
  await page.screenshot({ path: screenshotPath("tab-return-rechecking.png"), fullPage: true });
  await expect.poll(() => recheck.length).toBeGreaterThan(0);
  gate.release();
  await expect(teamA.getByTestId("lease-address")).toHaveText(address);
  await page.screenshot({ path: screenshotPath("tab-return-confirmed.png"), fullPage: true });

  const beforeOffline = recheck.length;
  gate.close();
  await context.setOffline(true);
  await expect(teamA.getByTestId("lease-address")).toHaveCount(0);
  await page.screenshot({ path: screenshotPath("offline.png"), fullPage: true });
  await context.setOffline(false);
  await expect(teamA.getByTestId("team-status")).toContainText("Rechecking");
  await expect(teamA).not.toContainText(address);
  await page.screenshot({ path: screenshotPath("reconnect-rechecking.png"), fullPage: true });
  await expect.poll(() => recheck.length).toBeGreaterThan(beforeOffline);
  gate.release();
  await expect(teamA.getByTestId("lease-address")).toHaveText(address);
  await page.screenshot({ path: screenshotPath("reconnect-confirmed.png"), fullPage: true });
});

test("離線期間租約到期：重連後地址不再出現，顯示去向", async ({ page, context }) => {
  await startDrill(page);
  const teamA = panel(page, "team_a");
  const lease = await claimLease(page, "team_a");
  const address = (await teamA.getByTestId("lease-address").textContent()) ?? "";
  await setVisibility(page, "hidden");
  await context.setOffline(true);
  await page.waitForTimeout(Math.max(0, lease.expiresAt - Date.now() + 1_500));
  await context.setOffline(false);
  await setVisibility(page, "visible");
  await expect(teamA.getByTestId("team-status")).toContainText("back in the queue");
  await expect(teamA.getByTestId("lease-address")).toHaveCount(0);
  await expect(teamA).not.toContainText(address);
  await page.screenshot({ path: screenshotPath("reconnect-after-expiry.png"), fullPage: true });
});

test("倒數以伺服器回傳的到期時間計算，不由前端累加", async ({ page }) => {
  await page.clock.install({ time: Date.now() });
  await startDrill(page);
  const teamA = panel(page, "team_a");
  const lease = await claimLease(page, "team_a");
  await expect(teamA.getByTestId("lease-countdown")).toHaveAttribute("data-expires-at", String(lease.expiresAt));
  // Let the follow-up board refresh land first: a later server response would re-sync the clock offset mid-check.
  await expect(panel(page, "officer").locator(`[data-testid="board-row"][data-task="${lease.taskId}"]`).getByTestId("board-state")).toHaveText("Leased");
  const expected = async () => Math.ceil((lease.expiresAt - (await pageNow(page))) / 1_000);
  const before = await countdownSeconds(teamA);
  expect(Math.abs(before - (await expected()))).toBeLessThanOrEqual(1);
  // Jump the wall clock without firing timers: an accumulating counter would only drop by one tick.
  await page.clock.setSystemTime((await pageNow(page)) + 12_000);
  await page.waitForTimeout(1_500);
  const after = await countdownSeconds(teamA);
  expect(after).toBeLessThanOrEqual(before - 11);
  expect(Math.abs(after - (await expected()))).toBeLessThanOrEqual(1);
});

test("每個畫面都有演練與 LIVE 兩個標示", async ({ page }) => {
  await page.goto("/");
  for (const text of badges) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  for (const text of badges) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await expectDrillReady(page);
  for (const text of badges) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
});

test("AWS 呼叫失敗時顯示錯誤與請求 ID，不顯示成功", async ({ page, request, traffic }) => {
  await startDrill(page);
  const teamA = panel(page, "team_a");
  const teamB = panel(page, "team_b");
  await page.route("**/api/drills/claim", (route) => route.fulfill({
    status: 502, contentType: "application/json",
    json: { error: { code: "SQS_REQUEST_FAILED", message: "SQS_REQUEST_FAILED" }, requestId: "e2e-stub-sqs-failure" },
  }));
  await claim(page, "team_a");
  await expect(teamA.getByTestId("panel-error")).toContainText("The Amazon SQS call failed.");
  await expect(teamA.getByTestId("panel-error")).toContainText("SQS_REQUEST_FAILED");
  await expect(teamA.getByTestId("panel-error")).toContainText("e2e-stub-sqs-failure");
  await expect(teamA.getByTestId("lease-address")).toHaveCount(0);
  await expect(teamA.getByTestId("lease-countdown")).toHaveCount(0);
  for (const text of badges) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await page.unroute("**/api/drills/claim");

  // A real backend refusal: end the drill behind the page's back, then team B tries to claim.
  const eventId = traffic.latestEvent();
  const officerToken = traffic.events.get(eventId)?.officerToken;
  expect(officerToken).toBeTruthy();
  const ended = await request.post("/api/drills/end", { headers: { Authorization: `Bearer ${officerToken}` }, data: { eventId } });
  expect(ended.status()).toBe(200);
  const response = await claim(page, "team_b");
  const body = (await response.json()) as { requestId: string; error?: { code: string } };
  expect(response.status()).toBeGreaterThanOrEqual(400);
  await expect(teamB.getByTestId("panel-error")).toContainText(body.error?.code ?? "");
  await expect(teamB.getByTestId("panel-error")).toContainText(body.requestId);
  await expect(teamB.getByTestId("lease-address")).toHaveCount(0);
  await page.screenshot({ path: screenshotPath("error-request-id.png"), fullPage: true });
});

test("幹事面板顯示每戶狀態、持有隊伍與到期時間；完工帶回報", async ({ page }) => {
  await startDrill(page);
  const officer = panel(page, "officer");
  const rows = officer.getByTestId("board-row");
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) await expect(row.getByTestId("board-state")).toHaveText("Unassigned");

  const lease = await claimLease(page, "team_a");
  const leased = officer.locator(`[data-testid="board-row"][data-task="${lease.taskId}"]`);
  await expect(leased.getByTestId("board-state")).toHaveText("Leased");
  await expect(leased.getByTestId("board-holder")).toHaveText("Team A");
  await expect(leased.getByTestId("board-expiry")).toContainText("Expires");
  await expect(leased.getByTestId("board-expiry")).toHaveAttribute("data-expires-at", String(lease.expiresAt));

  await panel(page, "team_a").getByLabel("One-line report").fill("Ground floor cleared");
  await panel(page, "team_a").getByRole("button", { name: "Mark done" }).click();
  await expect(leased.getByTestId("board-state")).toHaveText("Done");
  await expect(leased).toContainText("Ground floor cleared");
  await expect(leased.getByTestId("board-holder")).toHaveText("Team A");
});

test("待核對的戶顯示「待核對」並可放回待派（看板回應以攔截改寫模擬 DLQ 不一致）", async ({ page }) => {
  await startDrill(page);
  const officer = panel(page, "officer");
  let target: string | null = null;
  await page.route("**/api/drills/board", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { rows?: { id: string; state: string }[] };
    if (target && body.rows) body.rows = body.rows.map((row) => row.id === target ? { ...row, state: "pending", needsReview: true } : row);
    await route.fulfill({ response, json: body });
  });
  let returned: unknown = null;
  await page.route("**/api/drills/return", async (route) => {
    returned = route.request().postDataJSON();
    target = null;
    await route.fulfill({ status: 200, json: { status: "returned", taskId: (returned as { taskId: string }).taskId, requestId: "e2e-stub-return" } });
  });
  target = "house-2";
  await officer.getByRole("button", { name: "Refresh board" }).click();
  const row = officer.locator('[data-testid="board-row"][data-task="house-2"]');
  await expect(row.getByTestId("board-state")).toHaveText("Needs review");
  await page.screenshot({ path: screenshotPath("officer-needs-review.png"), fullPage: true });
  await row.getByRole("button", { name: "Return to queue" }).click();
  await expect.poll(() => returned).toMatchObject({ taskId: "house-2" });
  await expect(row.getByTestId("board-state")).toHaveText("Unassigned");
  await expect(row.getByRole("button", { name: "Return to queue" })).toHaveCount(0);
});

test("連續三次租約到期未完工：幹事看到待公所接手與原因", async ({ page }) => {
  test.setTimeout(300_000);
  await startDrill(page);
  const officer = panel(page, "officer");
  const teamA = panel(page, "team_a");
  const first = await claimLease(page, "team_a");
  await claimLease(page, "team_b");
  await panel(page, "team_b").getByLabel("One-line report").fill("All clear");
  await panel(page, "team_b").getByRole("button", { name: "Mark done" }).click();
  let latest = first;
  for (let n = 2; n <= 3; n++) {
    await page.waitForTimeout(Math.max(0, latest.expiresAt - Date.now() + 500));
    await expect(teamA.getByTestId("team-status")).toContainText("back in the queue");
    latest = await claimLease(page, "team_a");
    expect(latest.taskId).toBe(first.taskId);
    expect(latest.leaseId).toBe(n);
  }
  await page.waitForTimeout(Math.max(0, latest.expiresAt - Date.now() + 500));
  await expect(teamA.getByTestId("team-status")).toContainText("district office");
  const row = officer.locator(`[data-testid="board-row"][data-task="${first.taskId}"]`);
  await expect(row.getByTestId("board-state")).toHaveText("Referred to district office", { timeout: 30_000 });
  await expect(row).toContainText("lease expired before the work was done");
  await expect(row).toContainText("3");
  await page.screenshot({ path: screenshotPath("officer-referred.png"), fullPage: true });
});

test("同一戶的矛盾說法並列原文、來源與時間，標待確認；幹事可採用其中一則", async ({ page }) => {
  await startDrill(page);
  const officer = panel(page, "officer");
  const row = officer.locator('[data-testid="board-row"][data-task="house-1"]');
  await expect(row.getByTestId("need-description")).toContainText("Unconfirmed");
  const statements = row.getByTestId("statement");
  await expect(statements).toHaveCount(2);
  await expect(statements.filter({ hasText: "Resident" })).toContainText(statementsText.resident.en.text);
  await expect(statements.filter({ hasText: "Dispatcher" })).toContainText(statementsText.dispatcher.en.text);
  for (const statement of await statements.all()) await expect(statement.getByTestId("statement-time")).toHaveText(/\d{2}:\d{2}/);
  const [adopt] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/drills/adopt")),
    statements.filter({ hasText: "Resident" }).getByRole("button", { name: "Adopt this one" }).click(),
  ]);
  expect(adopt.status()).toBe(200);
  await expect(row.getByTestId("need-description")).toHaveText(statementsText.resident.en.text);
  await expect(statements.filter({ hasText: "Resident" })).toContainText("Adopted");
  await expect(statements.filter({ hasText: "Dispatcher" })).not.toContainText("Adopted");
});

test("同一分頁再按開始演練先結束舊場；連按兩次只占一個名額", async ({ page, request, traffic }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Start drill", exact: true }).dblclick();
  await expectDrillReady(page);
  await page.waitForTimeout(1_000);
  expect(traffic.calls.filter((call) => call.action === "start")).toHaveLength(1);
  const oldEvent = traffic.latestEvent();
  await expect.poll(() => traffic.events.get(oldEvent)?.officerToken).toBeTruthy();
  const oldOfficer = traffic.events.get(oldEvent)?.officerToken ?? "";

  await page.getByRole("button", { name: "Restart drill" }).dblclick();
  await expect.poll(() => traffic.events.size, { timeout: 45_000 }).toBe(2);
  await expectDrillReady(page);
  await page.waitForTimeout(1_000);
  const ends = traffic.calls.filter((call) => call.action === "end");
  const starts = traffic.calls.filter((call) => call.action === "start");
  expect(ends).toHaveLength(1);
  expect(ends[0]).toMatchObject({ eventId: oldEvent, status: 200 });
  expect(starts).toHaveLength(2);
  expect(starts[1].at).toBeGreaterThanOrEqual(ends[0].at);
  const stale = await request.post("/api/drills/board", { headers: { Authorization: `Bearer ${oldOfficer}` }, data: { eventId: oldEvent } });
  expect(stale.status()).toBeGreaterThanOrEqual(400);
  saveEvidence("restart-same-tab.json", {
    calls: traffic.calls.filter((call) => ["start", "end"].includes(call.action))
      .map((call) => ({ action: call.action, status: call.status, eventId: call.eventId, requestId: call.requestId, at: call.at })),
    oldDrillBoardAfterRestart: stale.status(),
  });
});

test("三個面板各自用獨立的 memory session：請求帶不同 JWT，甲隊身分失效不影響乙隊與幹事", async ({ page, context, traffic }) => {
  const sessions = new Map<string, string>();
  page.on("response", async (response) => {
    if (!response.url().endsWith("/auth/sign-in/email")) return;
    const sent = response.request().postDataJSON() as { email?: string } | null;
    const role = /-(officer|team_a|team_b)@/.exec(sent?.email ?? "")?.[1];
    const session = response.headers()["x-amplifygen3-set-session"];
    if (role && session) sessions.set(role, session);
  });
  let passwords: string[] = [];
  page.on("response", async (response) => {
    if (!response.url().endsWith("/api/drills/start") || response.status() !== 201) return;
    const body = (await response.json()) as { panels: Record<string, { password: string }> };
    passwords = Object.values(body.panels).map((entry) => entry.password);
  });
  await startDrill(page);
  const eventId = traffic.latestEvent();
  const a = await claimLease(page, "team_a");
  const b = await claimLease(page, "team_b");
  await expect.poll(() => traffic.events.get(eventId)?.officerToken).toBeTruthy();
  const tokens = { team_a: bearer(a.request) ?? "", team_b: bearer(b.request) ?? "", officer: traffic.events.get(eventId)?.officerToken ?? "" };
  const subjects = Object.fromEntries(Object.entries(tokens).map(([role, token]) => [role, subject(token)]));
  expect(new Set(Object.values(tokens)).size).toBe(3);
  expect(new Set(Object.values(subjects)).size).toBe(3);

  const stored = await page.evaluate(() => ({
    local: Object.entries(localStorage), session: Object.entries(sessionStorage), cookie: document.cookie,
  }));
  const storedText = JSON.stringify(stored);
  for (const secret of [...Object.values(tokens), ...passwords, ...sessions.values()]) expect(storedText).not.toContain(secret);
  const browserCookies = await context.cookies();
  for (const secret of [...Object.values(tokens), ...sessions.values()]) {
    expect(browserCookies.some((cookie) => cookie.value.includes(secret))).toBe(false);
  }

  // Team A's identity stops working everywhere it is presented; the other two panels keep theirs.
  const isTeamA = (request: Request) => subject(bearer(request)) === subjects.team_a
    || (sessions.has("team_a") && request.headers()["x-amplifygen3-session"] === sessions.get("team_a"));
  await page.route("**/*", async (route) => {
    const request = route.request();
    if (!isTeamA(request)) return route.fallback();
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/drills/")) {
      return route.fulfill({ status: 401, json: { error: { code: "UNAUTHORIZED", message: "UNAUTHORIZED" }, requestId: "e2e-team-a-revoked" } });
    }
    return route.fulfill({ status: 401, json: { code: "PGRST301", message: "JWT expired" } });
  });
  await context.setOffline(true);
  await context.setOffline(false);
  await expect(panel(page, "team_a").getByTestId("panel-error")).toBeVisible();
  await expect(panel(page, "team_a").getByTestId("lease-address")).toHaveCount(0);

  await expect(panel(page, "team_b").getByTestId("lease-address")).toBeVisible();
  await panel(page, "team_b").getByLabel("One-line report").fill("Cleanup finished");
  const [completed] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/drills/complete")),
    panel(page, "team_b").getByRole("button", { name: "Mark done" }).click(),
  ]);
  expect(completed.status()).toBe(200);
  expect(subject(bearer(completed.request()))).toBe(subjects.team_b);
  const [board] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/drills/board")),
    panel(page, "officer").getByRole("button", { name: "Refresh board" }).click(),
  ]);
  expect(board.status()).toBe(200);
  expect(subject(bearer(board.request()))).toBe(subjects.officer);
  await expect(panel(page, "team_b").getByTestId("panel-error")).toHaveCount(0);
  await expect(panel(page, "officer").getByTestId("panel-error")).toHaveCount(0);
  await page.screenshot({ path: screenshotPath("memory-sessions.png"), fullPage: true });
  saveEvidence("memory-sessions.json", {
    distinctBearerTokens: new Set(Object.values(tokens)).size,
    subjectsByPanel: Object.fromEntries(Object.entries(subjects).map(([role, sub]) => [role, `${sub?.slice(0, 8)}…`])),
    browserStorage: { localStorageKeys: stored.local.map(([key]) => key), sessionStorageKeys: stored.session.map(([key]) => key), cookieLength: stored.cookie.length,
      contextCookies: browserCookies.map((cookie) => ({ name: cookie.name, domain: cookie.domain, httpOnly: cookie.httpOnly })) },
    afterTeamARevoked: { teamBCompleteHttp: completed.status(), officerBoardHttp: board.status() },
  });
});

test("部分面板登入失敗時顯示原錯誤並釋放新演練", async ({ page, traffic }) => {
  await page.route("**/auth/sign-in/email", async (route) => {
    const body = route.request().postDataJSON() as { email?: string } | null;
    if (body?.email?.includes("-team_a@")) return route.abort();
    return route.continue();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expect(page.getByTestId("panel-error")).toBeVisible();
  await expect(page.getByTestId("panel-error")).toContainText("NETWORK_UNREACHABLE");
  await expect.poll(() => traffic.calls.filter((call) => call.action === "end")).toHaveLength(1);
  expect(traffic.calls.filter((call) => call.action === "end")[0]).toMatchObject({ status: 200 });
});

test("重連查詢 reject 時清掉 busy 並顯示錯誤", async ({ page }) => {
  await startDrill(page);
  const teamA = panel(page, "team_a");
  await claimLease(page, "team_a");
  await page.route("**/rest/task_contacts**", (route) => route.abort());
  await setVisibility(page, "hidden");
  await setVisibility(page, "visible");
  await expect(teamA.getByTestId("panel-error")).toBeVisible();
  await expect(teamA.getByTestId("team-status")).not.toContainText("Rechecking");
});

test("回報失敗保留草稿，成功後才清空", async ({ page }) => {
  await startDrill(page);
  const teamA = panel(page, "team_a");
  await claimLease(page, "team_a");
  const input = teamA.getByLabel("One-line report");
  await input.fill("Doorway cleared");
  await page.route("**/api/drills/complete", (route) => route.fulfill({
    status: 502, contentType: "application/json",
    json: { error: { code: "DATABASE_WRITE_FAILED", message: "DATABASE_WRITE_FAILED" }, requestId: "e2e-complete-failure" },
  }));
  await teamA.getByRole("button", { name: "Mark done" }).click();
  await expect(teamA.getByTestId("panel-error")).toBeVisible();
  await expect(input).toHaveValue("Doorway cleared");
  await page.unroute("**/api/drills/complete");
  await teamA.getByRole("button", { name: "Mark done" }).click();
  await expect(teamA.getByTestId("team-status")).toContainText("Marked done");
  await expect(input).toHaveCount(0);
});
