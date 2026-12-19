import type { Failure } from "@/client/drill-api";

export function ErrorNotice({ failure, title = "動作失敗" }: { failure: Failure; title?: string }) {
  return (
    <div role="alert" data-testid="panel-error" className="rounded-xl border border-red-300 bg-red-50 px-3 py-2.5 text-sm text-red-900">
      <p className="font-semibold">{title}：{failure.message}</p>
      <p className="mt-1 break-all font-mono text-xs text-red-800">
        代碼 {failure.code}{failure.status ? `｜HTTP ${failure.status}` : ""}｜請求 ID：{failure.requestId ?? "（請求沒有送達伺服器）"}
      </p>
    </div>
  );
}
