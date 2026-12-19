import { createClient, type BackendClient } from "@aws-amplifygen3/backend-client-js";
import { failure, type Failure } from "./drill-api";
import type { Contact, LeaseRow, Role } from "./drill-model";

export interface PanelSession {
  role: Role;
  client: BackendClient;
  accountId: string;
}

interface Credentials { email: string; password: string }
type Outcome<T> = { ok: true; value: T } | { ok: false; failure: Failure };

// Inlined at build time from Amplify's AMPLIFY_BACKEND_URL / AMPLIFY_BACKEND_PUBLISHABLE_KEY (next.config.ts).
const backendUrl = process.env.MUDLEASE_BACKEND_URL;
const publishableKey = process.env.MUDLEASE_PUBLISHABLE_KEY;

interface SdkError { code?: string; message?: string; requestId?: string; status?: number; name?: string }
function asSdkError(error: unknown): SdkError {
  if (error && typeof error === "object") return error as SdkError;
  return error instanceof Error ? { name: error.name, message: error.message } : {};
}
function isFetchNetworkError(error: SdkError | null | undefined): boolean {
  return error?.status === 0 || ["Failed to fetch", "NetworkError", "Load failed", "fetch failed"]
    .some((message) => error?.message?.toLowerCase() === message.toLowerCase());
}
function fromSdk(error: SdkError | null | undefined, fallback: string, status = 0): Failure {
  const code = isFetchNetworkError(error) ? "NETWORK_UNREACHABLE" : error?.code ?? fallback;
  return failure(code, error?.status ?? status, error?.requestId ?? null, error?.message);
}

export async function signInPanel(role: Role, eventId: string, credentials: Credentials): Promise<Outcome<PanelSession>> {
  if (!backendUrl || !publishableKey) return { ok: false, failure: failure("CONFIG_MISSING", 0, null) };
  try {
    // One memory-only session per panel; a shared storage key or cross-tab sync would let panels overwrite each other.
    const client = createClient(backendUrl, publishableKey, {
      auth: { authMode: "token", sessionStore: "memory", crossTabSync: false, storageKey: `mudlease-${role}-${eventId}` },
    });
    const { data, error } = await client.auth.signIn.email(credentials);
    const accountId = data?.session?.user?.id;
    if (error || !accountId) return { ok: false, failure: fromSdk(error as SdkError | null, "SIGN_IN_FAILED") };
    return { ok: true, value: { role, client, accountId } };
  } catch (error) {
    return { ok: false, failure: fromSdk(asSdkError(error), "SIGN_IN_FAILED") };
  }
}

export async function panelToken(session: PanelSession): Promise<string | null> {
  try {
    const { data } = await session.client.auth.getSession();
    return data?.session?.access_token ?? null;
  } catch {
    return null;
  }
}

export interface LeaseView { contact: Contact | null; leases: LeaseRow[] }

async function readFailure(session: PanelSession, error: unknown, fallback: string, status = 0): Promise<Failure> {
  const sdkError = asSdkError(error);
  const signedIn = await panelToken(session);
  if (!signedIn) return failure("SESSION_ENDED", sdkError.status ?? status, sdkError.requestId ?? null);
  return fromSdk(sdkError, fallback, status);
}

// Reads with the panel's own JWT: row level security decides whether the address is still visible.
export async function readLeaseView(session: PanelSession, eventId: string, taskId: string): Promise<Outcome<LeaseView>> {
  try {
    const [contact, leases] = await Promise.all([
      session.client.from("task_contacts").select("address,phone").eq("event_id", eventId).eq("task_id", taskId).maybeSingle(),
      session.client.from("leases").select("lease_id,holder_account_id,expires_at,completion_report")
        .eq("event_id", eventId).eq("task_id", taskId),
    ]);
    const error = contact.error ?? leases.error;
    if (error) {
      return { ok: false, failure: await readFailure(session, error, "DATABASE_REQUEST_FAILED", contact.status ?? leases.status) };
    }
    return { ok: true, value: { contact: (contact.data as Contact | null) ?? null, leases: (leases.data as LeaseRow[] | null) ?? [] } };
  } catch (error) {
    return { ok: false, failure: await readFailure(session, error, "DATABASE_REQUEST_FAILED") };
  }
}

export async function readLeases(session: PanelSession, eventId: string, taskId: string): Promise<Outcome<LeaseRow[]>> {
  try {
    const result = await session.client.from("leases").select("lease_id,holder_account_id,expires_at,completion_report")
      .eq("event_id", eventId).eq("task_id", taskId);
    if (result.error) {
      return { ok: false, failure: await readFailure(session, result.error, "DATABASE_REQUEST_FAILED", result.status) };
    }
    return { ok: true, value: (result.data as LeaseRow[] | null) ?? [] };
  } catch (error) {
    return { ok: false, failure: await readFailure(session, error, "DATABASE_REQUEST_FAILED") };
  }
}
