import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  badges, badgesZh, bearer, claim, claimLease, countdownSeconds, expectDrillReady, fixture, Gate, house2Need, panel,
  saveEvidence, screenshotPath, statementsText, strayText, subject, switchLanguage, type Lang,
} from "./support";

type House = keyof typeof fixture;
const houseName: Record<Lang, Record<House, string>> = {
  en: { "house-1": "House 1", "house-2": "House 2" },
  zh: { "house-1": "第一戶", "house-2": "第二戶" },
};
const otherHouse = (house: House): House => house === "house-1" ? "house-2" : "house-1";
const withoutQuery = (url: string) => url.split("?")[0];
const isBackend = (url: string) => {
  const parsed = new URL(url);
  return parsed.pathname.startsWith("/api/") || parsed.hostname.endsWith(".backend.amplify.app");
};
const sqsStub = { error: { code: "SQS_REQUEST_FAILED", message: "SQS_REQUEST_FAILED" }, requestId: "e2e-stub-sqs-failure" };

async function expectBadges(page: Page, lang: Lang) {
  for (const text of lang === "en" ? badges : badgesZh) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
}

function row(page: Page, house: House) {
  return panel(page, "officer").locator(`[data-testid="board-row"][data-task="${house}"]`);
}

test("首次載入是英文（瀏覽器語系 zh-TW 也一樣）；切換後整頁改繁中、lang 改繁中，再切回英文", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId("language-toggle")).toHaveText("中文");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/leaves no house waiting/);
  await expect(page.getByRole("button", { name: "Start drill", exact: true })).toBeVisible();
  expect(await strayText(page, "en")).toEqual([]);
  await switchLanguage(page, "zh");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/住戶才不會白等/);
  await expect(page.getByRole("button", { name: "開始演練", exact: true })).toBeVisible();
  expect(await strayText(page, "zh")).toEqual([]);
  await switchLanguage(page, "en");
  expect(await strayText(page, "en")).toEqual([]);

  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expectDrillReady(page);
  const teamA = panel(page, "team_a");
  const teamB = panel(page, "team_b");
  const lease = await claimLease(page, "team_a");
  const house = lease.taskId as House;
  await page.route("**/api/drills/claim", (route) => route.fulfill({ status: 502, contentType: "application/json", json: sqsStub }));
  await claim(page, "team_b");
  await page.unroute("**/api/drills/claim");
  await expect(row(page, house).getByTestId("board-state")).toHaveText("Leased");

  // Guide, team status, error, board states and the fictional script, read in one language at a time.
  const expectDrillIn = async (lang: Lang) => {
    const en = lang === "en";
    await expect(teamA.getByTestId("lease-house")).toHaveText(houseName[lang][house]);
    await expect(teamA.getByTestId("lease-address")).toHaveText(fixture[house][lang]);
    await expect(teamA.getByTestId("lease-phone")).toHaveText(fixture[house].phone);
    await expect(teamA.getByTestId("lease-countdown")).toContainText(en ? "s left" : "秒");
    await expect(teamA.getByTestId("team-status")).toContainText(en ? "Leased" : "租約中");
    await expect(page.getByTestId("next-step")).toContainText(en ? "Team B" : "乙隊");
    await expect(teamB.getByTestId("panel-error")).toContainText(en ? "The Amazon SQS call failed." : "Amazon SQS 呼叫失敗");
    await expect(teamB.getByTestId("panel-error")).toContainText("e2e-stub-sqs-failure");
    await expect(row(page, house).getByTestId("board-state")).toHaveText(en ? "Leased" : "租約中");
    await expect(row(page, house).getByTestId("board-holder")).toHaveText(en ? "Team A" : "甲隊");
    await expect(row(page, otherHouse(house)).getByTestId("board-state")).toHaveText(en ? "Unassigned" : "待派");
    await expect(row(page, "house-1").getByTestId("need-description")).toHaveText(en ? "Unconfirmed" : "待確認");
    const statements = row(page, "house-1").getByTestId("statement");
    for (const source of ["resident", "dispatcher"] as const) {
      const copy = statementsText[source][lang];
      await expect(statements.filter({ hasText: copy.source })).toContainText(copy.text);
    }
    await expect(row(page, "house-2").getByTestId("need-description")).toHaveText(house2Need[lang]);
    expect(await strayText(page, lang, [fixture[house][lang]])).toEqual([]);
  };
  await expectDrillIn("en");
  await page.screenshot({ path: screenshotPath("language-drill-en.png"), fullPage: true });
  await switchLanguage(page, "zh");
  await expectDrillIn("zh");
  await page.screenshot({ path: screenshotPath("language-drill-zh.png"), fullPage: true });
  await switchLanguage(page, "en");
  await expectDrillIn("en");
});

test("首頁與演練中切換語言都不送任何請求；演練中切換後地址、倒數、看板與面板登入不變", async ({ page, traffic }) => {
  const seen: { phase: string; method: string; url: string; type: string }[] = [];
  let phase: string | null = null;
  page.on("request", (request) => {
    if (phase) seen.push({ phase, method: request.method(), url: withoutQuery(request.url()), type: request.resourceType() });
  });
  const during = (name: string) => seen.filter((entry) => entry.phase === name);

  await page.goto("/", { waitUntil: "networkidle" });
  phase = "home-switch";
  await switchLanguage(page, "zh");
  await page.waitForTimeout(1_000);
  await switchLanguage(page, "en");
  await page.waitForTimeout(1_000);
  expect(during("home-switch")).toEqual([]);
  // Positive control: the same recorder sees the start request.
  phase = "home-start-control";
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expectDrillReady(page);
  expect(during("home-start-control").some((entry) => new URL(entry.url).pathname === "/api/drills/start")).toBe(true);

  phase = "drill-claim";
  const teamA = panel(page, "team_a");
  const lease = await claimLease(page, "team_a");
  const house = lease.taskId as House;
  await expect(row(page, house).getByTestId("board-state")).toHaveText("Leased");
  await page.waitForTimeout(1_000);
  const eventId = traffic.latestEvent();
  const officerSubject = subject(traffic.events.get(eventId)?.officerToken ?? null);
  expect(officerSubject).toBeTruthy();
  const boardStates = () => panel(page, "officer").getByTestId("board-row")
    .evaluateAll((rows) => rows.map((element) => `${element.getAttribute("data-task")}:${element.getAttribute("data-state")}`));
  const remaining = async () => {
    const text = (await page.getByTestId("drill-remaining").textContent()) ?? "";
    const [minutes, seconds] = (/(\d{2}):(\d{2})/.exec(text) ?? []).slice(1).map(Number);
    return minutes * 60 + seconds;
  };
  const before = {
    states: await boardStates(), countdown: await countdownSeconds(teamA), remaining: await remaining(),
    ready: await page.locator('[data-ready="true"]').count(),
  };
  expect(before.states).toContain(`${house}:leased`);
  expect(before.ready).toBe(3);
  await page.screenshot({ path: screenshotPath("switch-before-en.png"), fullPage: true });

  phase = "drill-switch";
  await switchLanguage(page, "zh");
  await page.waitForTimeout(1_500);
  await expect(teamA.getByTestId("lease-address")).toHaveText(fixture[house].zh);
  await expect(teamA.getByTestId("lease-phone")).toHaveText(fixture[house].phone);
  await expect(teamA.getByTestId("lease-countdown")).toHaveAttribute("data-expires-at", String(lease.expiresAt));
  await expect(row(page, house).getByTestId("board-expiry")).toHaveAttribute("data-expires-at", String(lease.expiresAt));
  await expect(row(page, house).getByTestId("board-holder")).toHaveText("甲隊");
  await page.screenshot({ path: screenshotPath("switch-after-zh.png"), fullPage: true });
  const zh = {
    states: await boardStates(), countdown: await countdownSeconds(teamA), remaining: await remaining(),
    ready: await page.locator('[data-ready="true"]').count(),
  };
  await switchLanguage(page, "en");
  await page.waitForTimeout(1_500);
  await expect(teamA.getByTestId("lease-address")).toHaveText(fixture[house].en);
  await expect(teamA.getByTestId("lease-countdown")).toHaveAttribute("data-expires-at", String(lease.expiresAt));
  const after = {
    states: await boardStates(), countdown: await countdownSeconds(teamA), remaining: await remaining(),
    ready: await page.locator('[data-ready="true"]').count(),
  };
  await page.screenshot({ path: screenshotPath("switch-back-en.png"), fullPage: true });
  const switchRequests = during("drill-switch");
  expect(switchRequests).toEqual([]);
  // Same drill, same lease, still counting down from the server's expiry; nothing restarted.
  for (const state of [zh, after]) {
    expect(state.states).toEqual(before.states);
    expect(state.ready).toBe(3);
    expect(state.countdown).toBeLessThanOrEqual(before.countdown);
    expect(state.countdown).toBeGreaterThan(0);
    expect(state.remaining).toBeLessThanOrEqual(before.remaining);
    expect(state.remaining).toBeGreaterThan(before.remaining - 30);
  }
  expect(traffic.events.size).toBe(1);

  // Positive control: the same recorder catches the next board refresh, sent with the officer's unchanged session.
  phase = "refresh-control";
  const [board] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/drills/board")),
    panel(page, "officer").getByRole("button", { name: "Refresh board" }).click(),
  ]);
  expect(board.status()).toBe(200);
  expect(subject(bearer(board.request()))).toBe(officerSubject);
  expect(during("refresh-control").some((entry) => new URL(entry.url).pathname === "/api/drills/board")).toBe(true);
  await expect(teamA.getByTestId("lease-address")).toHaveText(fixture[house].en);
  phase = null;

  saveEvidence("language-switch-requests.json", {
    homeSwitch: during("home-switch"),
    homeStartControl: during("home-start-control").filter((entry) => isBackend(entry.url)).map(({ method, url }) => ({ method, url })),
    drillSwitch: switchRequests,
    refreshControl: during("refresh-control").filter((entry) => isBackend(entry.url)).map(({ method, url }) => ({ method, url })),
    before, zh, after, house, leaseExpiresAt: lease.expiresAt, drills: traffic.events.size,
  });
});

test("兩種語言下每個畫面都有兩個分標；AWS 失敗時兩種語言都顯示錯誤與請求 ID", async ({ page, request, traffic }) => {
  await page.goto("/");
  await expectBadges(page, "en");
  await switchLanguage(page, "zh");
  await expectBadges(page, "zh");

  // Hold the start request so the "setting up" screen stays on long enough to switch languages on it.
  const gate = new Gate();
  gate.close();
  await page.route("**/api/drills/start", async (route) => {
    await gate.pass();
    await route.continue();
  });
  await page.getByRole("button", { name: "開始演練", exact: true }).click();
  await expect(page.getByTestId("drill-remaining")).toContainText("正在建立演練");
  await expectBadges(page, "zh");
  await switchLanguage(page, "en");
  await expect(page.getByTestId("drill-remaining")).toContainText("Setting up");
  await expectBadges(page, "en");
  gate.release();
  await expectDrillReady(page);
  await page.unroute("**/api/drills/start");
  await expectBadges(page, "en");
  await switchLanguage(page, "zh");
  await expectBadges(page, "zh");

  const teamA = panel(page, "team_a");
  await page.route("**/api/drills/claim", (route) => route.fulfill({ status: 502, contentType: "application/json", json: sqsStub }));
  await claim(page, "team_a");
  const stubError = teamA.getByTestId("panel-error");
  await expect(stubError).toContainText("Amazon SQS 呼叫失敗");
  await expect(stubError).toContainText("SQS_REQUEST_FAILED");
  await expect(stubError).toContainText("e2e-stub-sqs-failure");
  await expect(teamA.getByTestId("lease-address")).toHaveCount(0);
  await switchLanguage(page, "en");
  await expect(stubError).toContainText("The Amazon SQS call failed.");
  await expect(stubError).toContainText("e2e-stub-sqs-failure");
  await expectBadges(page, "en");
  await page.unroute("**/api/drills/claim");

  // A real backend refusal: end the drill behind the page's back, then team B tries to claim.
  const eventId = traffic.latestEvent();
  await expect.poll(() => traffic.events.get(eventId)?.officerToken).toBeTruthy();
  const ended = await request.post("/api/drills/end", {
    headers: { Authorization: `Bearer ${traffic.events.get(eventId)?.officerToken}` }, data: { eventId },
  });
  expect(ended.status()).toBe(200);
  const teamB = panel(page, "team_b");
  const response = await claim(page, "team_b");
  const body = (await response.json()) as { requestId: string; error?: { code: string } };
  expect(response.status()).toBeGreaterThanOrEqual(400);
  const messages: Record<string, Record<Lang, string>> = {
    FORBIDDEN: { en: "This identity isn't allowed to do that.", zh: "這個身分不能做這個動作" },
    UNAUTHORIZED: { en: "The server doesn't recognize this panel's identity.", zh: "伺服器不認得這個面板的身分" },
    DRILL_ENDED: { en: "This drill has already ended.", zh: "這場演練已經結束" },
  };
  const code = body.error?.code ?? "";
  expect(Object.keys(messages)).toContain(code);
  const realError = teamB.getByTestId("panel-error");
  await expect(realError).toContainText(messages[code].en);
  await expect(realError).toContainText(code);
  await expect(realError).toContainText(body.requestId);
  await expect(teamB.getByTestId("lease-address")).toHaveCount(0);
  await expectBadges(page, "en");
  await page.screenshot({ path: screenshotPath("error-request-id-en.png"), fullPage: true });
  await switchLanguage(page, "zh");
  await expect(realError).toContainText(messages[code].zh);
  await expect(realError).toContainText(code);
  await expect(realError).toContainText(body.requestId);
  await expectBadges(page, "zh");
  await page.screenshot({ path: screenshotPath("error-request-id-zh.png"), fullPage: true });
});

test("語言選擇不寫 localStorage、sessionStorage 與 cookie，重新整理回到英文", async ({ page, context }) => {
  const read = () => page.evaluate(() => ({
    local: Object.keys(localStorage), session: Object.keys(sessionStorage), cookie: document.cookie,
  }));
  const empty = { local: [], session: [], cookie: "" };
  await page.goto("/");
  // Positive control: the same reader sees values the page itself writes, then sees them gone.
  await page.evaluate(() => {
    localStorage.setItem("e2e-probe", "1");
    sessionStorage.setItem("e2e-probe", "1");
    document.cookie = "e2e-probe=1; path=/";
  });
  expect(await read()).toEqual({ local: ["e2e-probe"], session: ["e2e-probe"], cookie: "e2e-probe=1" });
  await page.evaluate(() => {
    localStorage.removeItem("e2e-probe");
    sessionStorage.removeItem("e2e-probe");
    document.cookie = "e2e-probe=; path=/; max-age=0";
  });
  expect(await read()).toEqual(empty);

  const snapshots: { step: string; storage: Awaited<ReturnType<typeof read>> }[] = [];
  const check = async (step: string) => {
    const storage = await read();
    snapshots.push({ step, storage });
    expect(storage).toEqual(empty);
  };
  await switchLanguage(page, "zh");
  await check("home in Chinese");
  await switchLanguage(page, "en");
  await check("home back in English");
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expectDrillReady(page);
  await claimLease(page, "team_a");
  await switchLanguage(page, "zh");
  await check("drill in Chinese");
  await switchLanguage(page, "en");
  await check("drill back in English");
  await switchLanguage(page, "zh");
  const cookies = await context.cookies();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId("language-toggle")).toHaveText("中文");
  await expect(page.getByRole("button", { name: "Start drill", exact: true })).toBeVisible();
  await check("after reload");
  saveEvidence("language-storage.json", {
    snapshots, contextCookies: cookies.map((cookie) => ({ name: cookie.name, domain: cookie.domain, httpOnly: cookie.httpOnly })),
  });
});
