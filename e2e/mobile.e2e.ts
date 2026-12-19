import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { badges, claimLease, panel, screenshotPath, startDrill } from "./support";

async function expectReachable(page: Page, scope: Locator) {
  const width = page.viewportSize()?.width ?? 0;
  for (const button of await scope.getByRole("button").all()) {
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect(box, `button ${await button.textContent()} has no box`).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    expect(box!.height).toBeGreaterThanOrEqual(40);
    await expect(button).toBeInViewport();
  }
}

test("390px 寬度三個面板都能操作，按鈕不被擠掉 @mobile", async ({ page }) => {
  await page.goto("/");
  for (const text of badges) await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: screenshotPath("05-mobile-390-home.png"), fullPage: true });
  await startDrill(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const role of ["team_a", "team_b", "officer"] as const) await expectReachable(page, panel(page, role));

  await claimLease(page, "team_a");
  await claimLease(page, "team_b");
  const teamB = panel(page, "team_b");
  await teamB.getByLabel("一句話回報").fill("門口積泥已清完");
  await expectReachable(page, teamB);
  await teamB.getByRole("button", { name: "完工" }).tap();
  await expect(teamB.getByTestId("team-status")).toContainText("已完工");

  const officer = panel(page, "officer");
  await expectReachable(page, officer);
  const resident = officer.locator('[data-testid="board-row"][data-task="house-1"]').getByTestId("statement").filter({ hasText: "住戶" });
  await resident.getByRole("button", { name: "採用這則" }).tap();
  await expect(resident).toContainText("已採用");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: screenshotPath("05-mobile-390-drill.png"), fullPage: true });
});
