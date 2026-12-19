import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { badges, badgesZh, claimLease, panel, screenshotPath, startDrill, statementsText, switchLanguage } from "./support";

async function expectReachable(page: Page, scope: Locator, requireAny = true) {
  const width = page.viewportSize()?.width ?? 0;
  const targets = scope.locator("button, a[href]");
  if (requireAny) expect(await targets.count()).toBeGreaterThan(0);
  for (const target of await targets.all()) {
    if (!(await target.isVisible())) continue;
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    expect(box, `control ${await target.textContent()} has no box`).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.height).toBeGreaterThanOrEqual(40);
    await expect(target).toBeInViewport();
  }
}

async function expectNoSideScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
}

// Every text block on the guide bar must sit inside the viewport; long English titles wrap instead of pushing it out.
// The "view team" link only exists while a step targets a panel, so the bar may have no control at all.
async function expectGuideFits(page: Page) {
  const guide = page.getByTestId("guide-bar");
  await expect(guide).toBeVisible();
  await expectReachable(page, guide, false);
  for (const part of await guide.locator("p, span, a").all()) {
    if (!(await part.isVisible())) continue;
    const box = await part.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  }
}

test("390px 寬度英文與繁中三個面板都能操作，按鈕不被擠掉 @mobile", async ({ page }) => {
  await page.goto("/");
  for (const text of badges) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await expectReachable(page, page.locator("header"));
  await expectNoSideScroll(page);
  await page.screenshot({ path: screenshotPath("mobile-390-home-en.png"), fullPage: true });
  await switchLanguage(page, "zh");
  for (const text of badgesZh) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await expectReachable(page, page.locator("header"));
  await expectNoSideScroll(page);
  await page.screenshot({ path: screenshotPath("mobile-390-home-zh.png"), fullPage: true });
  await switchLanguage(page, "en");

  await startDrill(page);
  await expectNoSideScroll(page);
  await expectGuideFits(page);
  for (const role of ["team_a", "team_b", "officer"] as const) await expectReachable(page, panel(page, role));

  // English: team A claims and completes with touch.
  const teamA = panel(page, "team_a");
  const teamB = panel(page, "team_b");
  await claimLease(page, "team_a");
  await teamA.getByLabel("One-line report").fill("Doorway cleared");
  await expectReachable(page, teamA);
  await teamA.getByRole("button", { name: "Mark done" }).tap();
  await expect(teamA.getByTestId("team-status")).toContainText("Marked done");
  await expectGuideFits(page);
  for (const role of ["team_a", "team_b", "officer"] as const) await expectReachable(page, panel(page, role));
  await expectNoSideScroll(page);
  await page.screenshot({ path: screenshotPath("mobile-390-drill-en.png"), fullPage: true });

  // Traditional Chinese: the same drill keeps going; team B and the officer act with touch.
  await switchLanguage(page, "zh");
  await expectNoSideScroll(page);
  await expectGuideFits(page);
  for (const role of ["team_a", "team_b", "officer"] as const) await expectReachable(page, panel(page, role));
  await claimLease(page, "team_b");
  await teamB.getByLabel("一句話回報").fill("門口積泥已清完");
  await expectReachable(page, teamB);
  await teamB.getByRole("button", { name: "完工" }).tap();
  await expect(teamB.getByTestId("team-status")).toContainText("已完工");
  const officer = panel(page, "officer");
  const resident = officer.locator('[data-testid="board-row"][data-task="house-1"]').getByTestId("statement")
    .filter({ hasText: statementsText.resident.zh.source });
  await resident.getByRole("button", { name: "採用這則" }).tap();
  await expect(resident).toContainText("已採用");
  for (const role of ["team_a", "team_b", "officer"] as const) await expectReachable(page, panel(page, role));
  await expectNoSideScroll(page);
  await page.screenshot({ path: screenshotPath("mobile-390-drill-zh.png"), fullPage: true });
});
