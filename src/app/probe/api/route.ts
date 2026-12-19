import { createClient } from "@aws-amplifygen3/backend-client-js";
import {
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  SQSServiceException,
} from "@aws-sdk/client-sqs";

const privateResponse = { "Cache-Control": "private, no-store" };

function respond(body: object, status = 200) {
  return Response.json(body, { status, headers: privateResponse });
}

async function readProbeRows(request: Request) {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) return respond({ error: "Unauthorized" }, 401);

  const url = process.env.AMPLIFY_BACKEND_URL;
  const key = process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;
  if (!url || !key) {
    return respond({ error: "ProbeUnavailable" }, 503);
  }

  const backend = createClient(url, key, {
    webTokenProvider: () => token,
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) },
  });
  const { data, error, status } = await backend.from("probe_identity").select("label");
  if (error) {
    if (status === 401 || status === 403) return respond({ error: "Unauthorized" }, status);
    return respond({ error: "BackendReadFailed" }, 502);
  }
  return { rows: data ?? [] };
}

export async function GET(request: Request) {
  if (process.env.MUDLEASE_PROBE_ENABLED !== "1") return respond({ error: "NotFound" }, 404);
  const result = await readProbeRows(request);
  return result instanceof Response ? result : respond(result);
}

export async function POST(request: Request) {
  if (process.env.MUDLEASE_PROBE_ENABLED !== "1") return respond({ error: "NotFound" }, 404);
  const result = await readProbeRows(request);
  if (result instanceof Response) return result;
  if (result.rows.length !== 1) return respond({ error: "Forbidden", sqsCalled: false }, 403);

  const source = process.env.MUDLEASE_PROBE_QUEUE_URL;
  const dlq = process.env.MUDLEASE_PROBE_DLQ_URL;
  if (!source || !dlq) return respond({ error: "ProbeUnavailable" }, 503);

  const step = new URL(request.url).searchParams.get("step");
  // A retried receive could spend an additional redrive attempt after a lost response.
  const sqs = new SQSClient({ maxAttempts: 1 });
  try {
    if (step === "send") {
      const { MessageId } = await sqs.send(new SendMessageCommand({
        QueueUrl: source,
        MessageBody: "MudLease preview probe",
      }));
      return respond({ id: MessageId });
    }
    if (step === "receive" || step === "dlq") {
      const { Messages = [] } = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: step === "receive" ? source : dlq,
        MaxNumberOfMessages: 1,
        VisibilityTimeout: 30,
        WaitTimeSeconds: 5,
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
      }));
      return respond({ messages: Messages.map((message) => ({
        id: message.MessageId,
        receiveCount: Number(message.Attributes?.ApproximateReceiveCount),
      })) });
    }
    if (step === "forbidden") {
      const outsideScope = new URL("mudlease-outside-probe", source);
      await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: outsideScope.href,
        AttributeNames: ["QueueArn"],
      }));
      return respond({ error: "UnexpectedQueueAccess" }, 500);
    }
    return respond({ error: "UnknownProbeStep" }, 400);
  } catch (error) {
    if (error instanceof SQSServiceException) {
      if (error.name === "AccessDenied" || error.name === "AccessDeniedException") {
        return respond({ error: "AccessDenied" }, 403);
      }
      return respond({ error: "SqsRequestFailed", code: error.name }, 502);
    }
    return respond({ error: "SqsRequestFailed" }, 502);
  } finally {
    sqs.destroy();
  }
}
