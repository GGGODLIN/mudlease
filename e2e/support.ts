import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type APIRequestContext, type Locator, type Page, type Request, type Response } from "@playwright/test";

export type Role = "officer" | "team_a" | "team_b";
export type Lang = "en" | "zh";
export const badges = ["DRILL | Fictional data", "LIVE: real SQS and database permissions"] as const;
export const badgesZh = ["演練｜虛構資料", "LIVE：真實 SQS 與資料庫權限"] as const;
export const htmlLang: Record<Lang, string> = { en: "en", zh: "zh-Hant-TW" };
export const toggleLabel: Record<Lang, string> = { en: "中文", zh: "English" };
// The server writes the bilingual fictional addresses and fixed-ID source statements (src/server/drill-backend.ts).
export const fixture = {
  "house-1": { zh: "演練地址：虛構里第一戶 / Drill address: 1 Fictional Village Road", en: "演練地址：虛構里第一戶 / Drill address: 1 Fictional Village Road", phone: "000-000-0001" },
  "house-2": { zh: "演練地址：虛構里第二戶 / Drill address: 2 Fictional Village Road", en: "演練地址：虛構里第二戶 / Drill address: 2 Fictional Village Road", phone: "000-000-0002" },
} as const;
export const statementsText = {
  resident: { zh: { source: "住戶", text: "門口仍有積泥，需要清理。" }, en: { source: "Resident", text: "Mud is still piled at the door and needs clearing." } },
  dispatcher: { zh: { source: "通報者", text: "上一班回報門口已清完。" }, en: { source: "Dispatcher", text: "The last shift reported the doorway already cleared." } },
} as const;
export const house2Need = { zh: "一樓有積泥。", en: "Mud on the ground floor." } as const;
export const evidenceDir = process.env.MUDLEASE_EVIDENCE_DIR ?? ".scratch/mudlease/probe";

export function saveEvidence(name: string, data: unknown): string {
  mkdirSync(evidenceDir, { recursive: true });
  const path = join(evidenceDir, name);
  writeFileSync(path, typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`);
  return path;
}

export function screenshotPath(name: string): string {
  mkdirSync(evidenceDir, { recursive: true });
  return join(evidenceDir, name);
}

export function bearer(request: Request): string | null {
  return /^Bearer (.+)$/.exec(request.headers().authorization ?? "")?.[1] ?? null;
}

export function subject(token: string | null): string | null {
  if (!token) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return claims && typeof claims === "object" && "sub" in claims && typeof claims.sub === "string" ? claims.sub : null;
  } catch {
    return null;
  }
}

export interface DrillCall {
  action: string;
  status: number;
  requestId: string | null;
  eventId: string | null;
  subject: string | null;
  at: number;
}

// Records drill API traffic without keeping passwords; tokens stay in memory for cleanup only.
export class DrillTraffic {
  readonly calls: DrillCall[] = [];
  readonly events = new Map<string, { endsAt: number; officerToken: string | null }>();
  readonly backendHosts = new Set<string>();

  constructor(page: Page) {
    page.on("response", (response) => void this.record(response));
  }

  private async record(response: Response) {
    const request = response.request();
    const url = new URL(request.url());
    if (url.hostname.endsWith(".backend.amplify.app")) this.backendHosts.add(url.hostname);
    const action = /^\/api\/drills\/([a-z]+)$/.exec(url.pathname)?.[1];
    if (!action) return;
    const body: unknown = await response.json().catch(() => null);
    const payload = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const sent: unknown = request.postDataJSON();
    const sentEvent = sent && typeof sent === "object" && "eventId" in sent && typeof sent.eventId === "string" ? sent.eventId : null;
    const eventId = typeof payload.eventId === "string" ? payload.eventId : sentEvent;
    if (action === "start" && response.status() === 201 && eventId && typeof payload.endsAt === "number") {
      this.events.set(eventId, { endsAt: payload.endsAt, officerToken: null });
    }
    const token = bearer(request);
    if (eventId && token && ["board", "adopt", "return", "end"].includes(action)) {
      const known = this.events.get(eventId);
      if (known) known.officerToken = token;
    }
    this.calls.push({
      action, status: response.status(), eventId, subject: subject(token), at: Date.now(),
      requestId: typeof payload.requestId === "string" ? payload.requestId : null,
    });
  }

  latestEvent(): string {
    const ids = [...this.events.keys()];
    const id = ids.at(-1);
    if (!id) throw new Error("no drill was started");
    return id;
  }

  // 200 ends the drill; 403 means it was already ended (its accounts are gone). Anything else leaks a slot.
  async endAll(request: APIRequestContext) {
    for (const [eventId, { officerToken }] of this.events) {
      const response = officerToken ? await request.post("/api/drills/end", {
        headers: { Authorization: `Bearer ${officerToken}` }, data: { eventId }, failOnStatusCode: false,
      }) : null;
      const status = response?.status() ?? "no officer token";
      if (status !== 200 && status !== 403) console.warn(JSON.stringify({ cleanup: "drill may still be running", event: eventId.slice(0, 8), status }));
    }
  }
}

export function panel(page: Page, role: Role): Locator {
  return page.getByTestId(`panel-${role}`);
}

export async function startDrill(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: "Start drill", exact: true }).click();
  await expectDrillReady(page);
}

// Presses the header toggle and waits until the document reports the new language.
export async function switchLanguage(page: Page, to: Lang): Promise<void> {
  const toggle = page.getByTestId("language-toggle");
  await expect(toggle).toHaveText(toggleLabel[to === "en" ? "zh" : "en"]);
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("lang", htmlLang[to]);
  await expect(toggle).toHaveText(toggleLabel[to]);
}

// Words that stay as-is in Chinese: product, AWS service and protocol names.
const keptLatin = new Set(["MudLease", "LIVE", "SQS", "AWS", "Amazon", "Amplify", "Gen", "Postgres", "row", "level", "security",
  "dead-letter", "queue", "HTTP", "ID"]);

// Visible text, accessible names, placeholders and the title that are not in the expected language.
// Codes and request IDs (failure-meta), the toggle's own label and typed reports are identifiers or input, not copy.
export async function strayText(page: Page, lang: Lang, typed: readonly string[] = []): Promise<string[]> {
  const texts = await page.evaluate(() => {
    const skip = [...document.querySelectorAll('[data-testid="language-toggle"], [data-testid="failure-meta"]')]
      .map((element) => (element as HTMLElement).innerText);
    let body = document.body.innerText;
    for (const part of skip) body = body.split(part).join(" ");
    const attributes = [...document.querySelectorAll("[aria-label], [placeholder]")]
      .filter((element) => !element.closest('[data-testid="language-toggle"]'))
      .flatMap((element) => [element.getAttribute("aria-label"), element.getAttribute("placeholder")])
      .filter((value): value is string => Boolean(value));
    return [body, document.title, ...attributes];
  });
  let joined = texts.join("\n");
  for (const value of typed) joined = joined.split(value).join(" ");
  if (lang === "en") return joined.match(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]+/g) ?? [];
  return (joined.match(/[A-Za-z][A-Za-z-]*/g) ?? []).filter((word) => !keptLatin.has(word));
}

export async function expectDrillReady(page: Page): Promise<void> {
  for (const role of ["officer", "team_a", "team_b"] as const) {
    await expect(panel(page, role)).toHaveAttribute("data-ready", "true", { timeout: 45_000 });
  }
}

export async function claim(page: Page, role: Exclude<Role, "officer">) {
  const team = panel(page, role);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/drills/claim") && r.request().method() === "POST"),
    team.getByTestId("claim-next").click(),
  ]);
  return response;
}

// Claims until the server grants a lease; SQS may need a moment to make a returned message visible.
export async function claimLease(page: Page, role: Exclude<Role, "officer">, attempts = 8) {
  const team = panel(page, role);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await claim(page, role);
    const result = (await response.json()) as { status?: string; taskId?: string; leaseId?: number; expiresAt?: number; requestId?: string };
    if (response.ok() && result.status === "leased") {
      await expect(team.getByTestId("lease-address")).toBeVisible();
      return { ...result, request: response.request() } as Required<Omit<typeof result, "status">> & { status: string; request: Request };
    }
    await team.getByTestId("claim-next").waitFor({ state: "visible" });
    await page.waitForTimeout(1_000);
  }
  throw new Error(`${role} could not obtain a lease`);
}

export async function pageNow(page: Page): Promise<number> {
  return page.evaluate(() => Date.now());
}

export async function countdownSeconds(team: Locator): Promise<number> {
  const text = (await team.getByTestId("lease-countdown").textContent()) ?? "";
  const seconds = /(\d+)\s*(?:秒|s\b)/.exec(text)?.[1];
  if (!seconds) throw new Error(`countdown text not understood: ${text}`);
  return Number(seconds);
}

// Holds matching requests until released, so the UI's waiting state can be observed.
export class Gate {
  private waiters: (() => void)[] = [];
  private open = true;
  close() { this.open = false; }
  release() {
    this.open = true;
    this.waiters.splice(0).forEach((resume) => resume());
  }
  async pass() {
    if (this.open) return;
    await new Promise<void>((resume) => this.waiters.push(resume));
  }
}
