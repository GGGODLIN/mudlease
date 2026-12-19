import { test as base } from "@playwright/test";
import { DrillTraffic } from "./support";

// Auto: every test gets the recorder even if it never names it, so every drill it opened is ended afterwards.
export const test = base.extend<{ traffic: DrillTraffic }>({
  traffic: [async ({ page, request }, provide) => {
    const traffic = new DrillTraffic(page);
    await provide(traffic);
    await traffic.endAll(request);
  }, { auto: true }],
});

export { expect } from "@playwright/test";
