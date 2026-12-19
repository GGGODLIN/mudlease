import { AsyncLocalStorage } from "node:async_hooks";
import { DrillError } from "./drill-http";

const budget = new AsyncLocalStorage<() => number>();
const operationMs = 45_000;
export const externalRequestMs = 5_000;
// SQL starts this clock after the request starts. Leave a margin even if the client loses its response.
export const operationLockSeconds = 120;

export function withOperationBudget<T>(run: () => T, maxMs = operationMs): T {
  const parent = budget.getStore();
  const started = performance.now();
  const wall = Date.now();
  return budget.run(() => Math.min(parent?.() ?? Infinity,
    maxMs - Math.max(performance.now() - started, Date.now() - wall)), run);
}

export function withCleanupBudget<T>(run: () => T, maxMs = externalRequestMs): T {
  const started = performance.now();
  const wall = Date.now();
  return budget.run(() => maxMs - Math.max(performance.now() - started, Date.now() - wall), run);
}

const timeout = () => new DrillError(504, "DRILL_OPERATION_TIMEOUT");
function remaining() {
  const ms = budget.getStore()?.() ?? Infinity;
  if (ms <= 0) throw timeout();
  return ms;
}

export function checkOperationBudget() { remaining(); }

export function externalCall<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(Math.ceil(Math.min(remaining(), externalRequestMs)));
  return new Promise<T>((resolve, reject) => {
    const expired = () => reject(timeout());
    signal.addEventListener("abort", expired, { once: true });
    Promise.resolve().then(() => {
      checkOperationBudget();
      if (signal.aborted) throw timeout();
      return call(signal);
    }).then((value) => {
      checkOperationBudget();
      resolve(value);
    }).catch(reject).finally(() => signal.removeEventListener("abort", expired));
  });
}
