/**
 * Central's access check, called once at every Central sign-in before a Skilled session is opened.
 *
 *   GET {TITAN_CENTRAL_ORIGIN}/v1/access/check?organisation_id=<company UUID>&application=academy&action=session:open
 *   Authorization: Bearer <the person's access token for urn:titan-central:app:lms>
 *
 * Central answers from its own records: identity active, company active, membership active, the company's plan
 * (entitlement) active and granting session:open (plan skilled_course in Central's plan catalogue), the role allowing
 * it, and a verified account link for Skilled. Contract: Central docs/CONNECT_YOUR_APPS.md, "The access check every
 * app calls", and apps/control-api/src/app.mjs.
 *
 * Answers: 200 allowed; 403 refused (reason code); 401 sign in again; 429 or 503 Central cannot decide now. Every
 * answer other than an exact 200 {"allowed":true} is a refusal: Skilled never falls back to a local decision.
 * The token is sent only to the configured Central origin, never logged and never returned.
 */
export const CENTRAL_ACCESS_APPLICATION = "academy" as const;
export const CENTRAL_ACCESS_SESSION_ACTION = "session:open" as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_BODY_BYTES = 4096;

export type CentralAccessOutcome =
  | { outcome: "allowed"; role: string | null }
  /** reason is Central's denial code (for example entitlement_missing or membership_missing), or a local one. */
  | { outcome: "denied"; reason: string }
  | { outcome: "sign_in_again" }
  | { outcome: "unavailable" };

export type CentralAccessCheck = (input: { accessToken: string; organisationId: string }) => Promise<CentralAccessOutcome>;

export function createCentralAccessCheck({
  centralOrigin,
  fetcher = fetch,
  timeoutMs = 4000,
}: {
  centralOrigin: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): CentralAccessCheck {
  let origin: string;
  try {
    const url = new URL(centralOrigin);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/") {
      throw new Error("not an origin");
    }
    origin = url.origin;
  } catch {
    throw new TypeError("Central access check needs Central's exact https origin");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000) throw new TypeError("invalid access check timeout");

  return async ({ accessToken, organisationId }) => {
    // Central identifies a company by its UUID. A Skilled company whose Central reference is not a UUID is not mapped.
    if (typeof organisationId !== "string" || !UUID.test(organisationId)) return { outcome: "denied", reason: "organisation_not_mapped" };
    if (typeof accessToken !== "string" || !/^[A-Za-z0-9._~+/=-]{16,16384}$/.test(accessToken)) return { outcome: "sign_in_again" };
    const url = new URL("/v1/access/check", origin);
    url.searchParams.set("organisation_id", organisationId.toLowerCase());
    url.searchParams.set("application", CENTRAL_ACCESS_APPLICATION);
    url.searchParams.set("action", CENTRAL_ACCESS_SESSION_ACTION);
    let response: Response;
    try {
      response = await fetcher(url.href, {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { outcome: "unavailable" };
    }
    if (response.status === 401) return { outcome: "sign_in_again" };
    if (response.status !== 200 && response.status !== 403) return { outcome: "unavailable" };
    let body: Record<string, unknown> | null = null;
    try {
      const raw = await response.text();
      if (Buffer.byteLength(raw, "utf8") <= MAX_BODY_BYTES) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      }
    } catch {
      body = null;
    }
    if (response.status === 200) {
      if (body?.allowed !== true) return { outcome: "unavailable" };
      return { outcome: "allowed", role: typeof body.role === "string" && REASON.test(body.role) ? body.role : null };
    }
    const reason = typeof body?.reason === "string" && REASON.test(body.reason) ? body.reason : "refused";
    return { outcome: "denied", reason };
  };
}
