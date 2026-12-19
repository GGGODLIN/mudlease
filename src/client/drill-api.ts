import { clockOffset } from "./drill-model";

export type DrillAction = "start" | "claim" | "complete" | "board" | "return" | "end" | "adopt";

// The message is looked up from the code at render time so it follows the page language;
// detail keeps the server's own words for codes the page does not know.
export interface Failure {
  code: string;
  detail: string | null;
  requestId: string | null;
  status: number;
}

export type ApiResult<T> =
  | { ok: true; data: T; requestId: string | null; offset: number | null }
  | { ok: false; failure: Failure; offset: number | null };

export function failure(code: string, status: number, requestId: string | null, detail?: string): Failure {
  return { code, status, requestId, detail: detail ?? null };
}

function text(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object" || !(key in value)) return null;
  const found = (value as Record<string, unknown>)[key];
  return typeof found === "string" ? found : null;
}

export async function callDrill<T>(action: DrillAction, body: object, token?: string | null): Promise<ApiResult<T>> {
  const sentAt = Date.now();
  let response: Response;
  try {
    response = await fetch(`/api/drills/${action}`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, failure: failure("NETWORK_UNREACHABLE", 0, null), offset: null };
  }
  const offset = clockOffset(response.headers.get("date"), sentAt, Date.now());
  const payload: unknown = await response.json().catch(() => null);
  const requestId = text(payload, "requestId");
  if (!response.ok || !payload || typeof payload !== "object") {
    const error = payload && typeof payload === "object" && "error" in payload ? payload.error : null;
    const code = text(error, "code") ?? `HTTP_${response.status}`;
    return { ok: false, failure: failure(code, response.status, requestId, text(error, "message") ?? undefined), offset };
  }
  return { ok: true, data: payload as T, requestId, offset };
}
