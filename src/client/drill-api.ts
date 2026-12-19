import { clockOffset } from "./drill-model";

export type DrillAction = "start" | "claim" | "complete" | "board" | "return" | "end" | "adopt";

export interface Failure {
  code: string;
  message: string;
  requestId: string | null;
  status: number;
}

export type ApiResult<T> =
  | { ok: true; data: T; requestId: string | null; offset: number | null }
  | { ok: false; failure: Failure; offset: number | null };

const friendly: Record<string, string> = {
  DRILL_POOL_FULL: "目前演練名額已滿，請稍後再試",
  UNAUTHORIZED: "伺服器不認得這個面板的身分",
  FORBIDDEN: "這個身分不能做這個動作",
  DRILL_ENDED: "這場演練已經結束",
  DRILL_BUSY: "這場演練正在處理另一個動作，請再按一次",
  SQS_REQUEST_FAILED: "Amazon SQS 呼叫失敗",
  DATABASE_WRITE_FAILED: "資料庫寫入失敗，這次領取已交回佇列",
  DATABASE_REQUEST_FAILED: "資料庫查詢失敗",
  CONTACT_NO_LONGER_AVAILABLE: "租約已失效，讀不到這戶的地址電話",
  NOT_PENDING_REVIEW: "這戶已不在待核對狀態",
  STATEMENT_NOT_FOUND: "找不到這則說法",
  INVALID_REQUEST: "送出的資料不完整",
  AUTH_ADMIN_FAILED: "建立或刪除臨時帳號失敗",
  BACKEND_UNAVAILABLE: "伺服器缺少後端設定",
  BACKEND_REQUEST_FAILED: "伺服器呼叫 AWS 失敗",
  NETWORK_UNREACHABLE: "連不到伺服器，請檢查網路後再試",
  SESSION_ENDED: "這個面板的登入已失效，請按「重新開始演練」開新的一場",
  CONFIG_MISSING: "這個版本沒有內建後端位址，無法連線",
};

export function failure(code: string, status: number, requestId: string | null, message?: string): Failure {
  return { code, status, requestId, message: friendly[code] ?? message ?? "AWS 呼叫失敗" };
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
