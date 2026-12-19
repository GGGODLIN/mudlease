import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueUrlCommand, PurgeQueueCommand,
  ReceiveMessageCommand, SendMessageCommand, SQSClient,
} from "@aws-sdk/client-sqs";
import type { QueueKind, WorkMessage, WorkQueue } from "../core/lease-ports";
import { checkOperationBudget, externalCall, externalRequestMs } from "./drill-budget";
import { DrillError } from "./drill-http";

export function queueSize() {
  const size = Number(process.env.MUDLEASE_QUEUE_POOL_SIZE);
  if (!process.env.MUDLEASE_QUEUE_POOL_PREFIX || !Number.isInteger(size) || size < 1 || size > 20) {
    throw new DrillError(503, "QUEUE_POOL_UNAVAILABLE");
  }
  return size;
}

export async function sqsRequest<T>(send: (options: { abortSignal: AbortSignal }) => Promise<T>): Promise<T> {
  checkOperationBudget();
  try { return await externalCall((abortSignal) => send({ abortSignal })); }
  catch {
    checkOperationBudget();
    throw new DrillError(502, "SQS_REQUEST_FAILED");
  }
}

function decode(body: string | undefined): WorkMessage | null {
  try {
    const message = JSON.parse(body ?? "null");
    return typeof message?.eventId === "string" && typeof message.taskId === "string"
      ? { eventId: message.eventId, taskId: message.taskId } : null;
  } catch { return null; }
}

export function createQueuePool(now: () => number): WorkQueue & { purge(group: string): Promise<void> } {
  // An SDK retry could spend an extra redrive attempt after a lost response.
  const sqs = new SQSClient({
    maxAttempts: 1,
    requestHandler: { requestTimeout: externalRequestMs, throwOnRequestTimeout: true },
  });
  sqs.middlewareStack.add((next) => async (args) => {
    // Signing may have suspended the SDK after the caller's initial deadline check.
    checkOperationBudget();
    return next(args);
  }, { name: "mudleaseOperationDeadline", step: "finalizeRequest", priority: "low" });
  const urls = new Map<string, string>();
  const url = async (group: string, kind: QueueKind) => {
    const prefix = process.env.MUDLEASE_QUEUE_POOL_PREFIX;
    if (!prefix || !/^\d{2}$/.test(group) || Number(group) < 1 || Number(group) > queueSize()) {
      throw new DrillError(503, "QUEUE_POOL_UNAVAILABLE");
    }
    const QueueName = `${prefix}${group}${kind === "dead-letter" ? "-dlq" : ""}`;
    const cached = urls.get(QueueName);
    if (cached) return cached;
    const { QueueUrl } = await sqsRequest((options) => sqs.send(new GetQueueUrlCommand({ QueueName }), options));
    if (!QueueUrl) throw new DrillError(502, "SQS_REQUEST_FAILED");
    urls.set(QueueName, QueueUrl);
    return QueueUrl;
  };
  async function remove(group: string, kind: QueueKind, receipt: string) {
    const QueueUrl = await url(group, kind);
    await sqsRequest((options) => sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: receipt }), options));
  }
  return {
    async send(group, message) {
      const QueueUrl = await url(group, "dispatch");
      const { MessageId } = await sqsRequest((options) => sqs.send(new SendMessageCommand({
        QueueUrl, MessageBody: JSON.stringify({ eventId: message.eventId, taskId: message.taskId }),
      }), options));
      if (!MessageId) throw new DrillError(502, "SQS_REQUEST_FAILED");
    },
    async receive(group, kind, visibilitySeconds) {
      const QueueUrl = await url(group, kind);
      const receivedFrom = now();
      const { Messages } = await sqsRequest(async (options) => {
        if (process.env.AMPLIFY_ENVIRONMENT_NAME === "preview" && process.env.MUDLEASE_PREVIEW_FAULT === "sqs-receive") {
          throw new Error("Preview receive failure");
        }
        return sqs.send(new ReceiveMessageCommand({
          QueueUrl, VisibilityTimeout: visibilitySeconds, MaxNumberOfMessages: 1, WaitTimeSeconds: 1,
        }), options);
      });
      const entry = Messages?.[0];
      if (!entry) return null;
      const { ReceiptHandle, MessageId } = entry;
      if (!ReceiptHandle || !MessageId) throw new DrillError(502, "SQS_REQUEST_FAILED");
      const body = decode(entry.Body);
      if (!body) {
        await remove(group, kind, ReceiptHandle);
        return null;
      }
      // The receipt became invisible between request and response; starting at response could overrun SQS.
      return { ...body, messageId: MessageId, receipt: ReceiptHandle, receivedAt: receivedFrom };
    },
    async changeVisibility(group, receipt, visibilitySeconds) {
      const QueueUrl = await url(group, "dispatch");
      await sqsRequest((options) => sqs.send(new ChangeMessageVisibilityCommand({
        QueueUrl, ReceiptHandle: receipt, VisibilityTimeout: visibilitySeconds,
      }), options));
    },
    delete: remove,
    async purge(group) {
      const outcomes = await Promise.allSettled((["dispatch", "dead-letter"] as const).map(async (kind) => {
        const QueueUrl = await url(group, kind);
        await sqsRequest(async (options) => {
          try { await sqs.send(new PurgeQueueCommand({ QueueUrl }), options); }
          catch (error) {
            if (!(error instanceof Error) || error.name !== "PurgeQueueInProgress") throw error;
          }
        });
      }));
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    },
  };
}
