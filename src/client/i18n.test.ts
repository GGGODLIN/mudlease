import { expect, test } from "vitest";
import { copy } from "./i18n";

test("English scenario addresses use the value stored in the protected contact row", () => {
  const stored = "演練地址：虛構里第一戶 / Drill address: 1 Fictional Village Road";

  expect(copy.en.scenario.address("house-1", stored)).toBe(stored);
});
