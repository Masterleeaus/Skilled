/**
 * Central's company hand-back (Central docs/CONNECT_YOUR_APPS.md, "Coming back from Central's company list";
 * reference signer and verifier: Central apps/control-api/src/company-handback.mjs).
 *
 * A person whose Skilled account belongs to several Central companies is sent to Central's company list with
 *   return_to = <Skilled origin>/auth/titan/academy/start   and   state = <random nonce>
 * and the nonce is kept in a short-lived HttpOnly, Secure, SameSite=Lax cookie. After the choice, Central redirects the
 * browser to return_to?central_company=<token>. The token is a compact JWS (HS256) signed with the key Skilled shares
 * with Central (TITAN_CENTRAL_HANDBACK_SECRET, 64 hex characters used as 32 bytes). Skilled accepts it only when the
 * signature checks (constant time), alg is HS256, iss is Central's origin, aud is Skilled's product id (lms), purpose is
 * company_choice, exp is in the future and state equals the cookie's nonce. The chosen company is a choice, not access:
 * the callback still checks the subject, the person's own companies and Central's access check.
 *
 * Off unless TITAN_CENTRAL_HANDBACK_SECRET is set. Off, or with any token that does not verify, sign-in behaves as before.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isHandbackSecret } from "../../../config/central-sso";

/** Skilled's product id in Central (TITAN_PRODUCT_ID): the token's audience. */
export const CENTRAL_HANDBACK_PRODUCT = "lms";
export const CENTRAL_HANDBACK_PARAM = "central_company";
export const CENTRAL_HANDBACK_PURPOSE = "company_choice";
/** Holds the nonce sent to Central's company list. Read only by /auth/titan/academy/start. */
export const HANDBACK_STATE_COOKIE = "titan_academy_company_handback";
export const HANDBACK_STATE_TTL_MS = 600_000;
/** Accepted clock difference with Central, in seconds, on exp and iat. */
export const HANDBACK_CLOCK_SKEW_SECONDS = 30;

const STATE = /^[A-Za-z0-9_-]{16,128}$/;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const SUBJECT = /^[^\s\x00-\x1f\x7f]{1,200}$/u;
const MAX_TOKEN_LENGTH = 4096;

export interface CentralHandbackSettings {
  /** 64 lowercase hex characters, used as 32 raw bytes. */
  secret: string;
  /** Central's exact origin (TITAN_CENTRAL_ORIGIN), the token's iss. */
  issuer: string;
  /** Skilled's sign-in start on its own host: <origin>/auth/titan/academy/start. Sent to Central as return_to. */
  returnTo: string;
}

/** The company Central handed back, kept for one sign-in. organisationRef is Central's organisation UUID, lower case. */
export interface CentralCompanyChoice {
  subject: string;
  organisationRef: string;
}

/** A fresh nonce for the company list request (43 base64url characters). */
export function newHandbackState(): string {
  return randomBytes(32).toString("base64url");
}

/** Central's company list address with Skilled's return address and nonce. */
export function companyListWithHandback(companyListUrl: string, settings: Pick<CentralHandbackSettings, "returnTo">, state: string): string {
  const url = new URL(companyListUrl);
  url.searchParams.set("return_to", settings.returnTo);
  url.searchParams.set("state", state);
  return url.href;
}

function json(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a central_company token against the nonce from this browser's cookie. Returns the choice, or null for any
 * token that does not verify (the caller then signs in as if no token had come). Never throws on input.
 */
export function verifyCentralCompanyChoice(
  token: unknown,
  { secret, issuer, state, now = Date.now() }: { secret: string; issuer: string; state: unknown; now?: number },
): CentralCompanyChoice | null {
  if (!isHandbackSecret(secret)) return null;
  if (typeof state !== "string" || !STATE.test(state)) return null;
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH || !TOKEN.test(token)) return null;
  const [header, payload, signature] = token.split(".");
  const expected = createHmac("sha256", Buffer.from(secret, "hex")).update(`${header}.${payload}`).digest();
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  const head = json(header);
  const claims = json(payload);
  if (!head || !claims || head.alg !== "HS256") return null;
  if (claims.iss !== issuer || claims.aud !== CENTRAL_HANDBACK_PRODUCT || claims.purpose !== CENTRAL_HANDBACK_PURPOSE) return null;
  const seconds = Math.floor(now / 1000);
  const { exp, iat } = claims;
  if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(iat)) return null;
  if ((exp as number) + HANDBACK_CLOCK_SKEW_SECONDS <= seconds || (iat as number) > seconds + HANDBACK_CLOCK_SKEW_SECONDS) return null;
  if (typeof claims.state !== "string") return null;
  const left = Buffer.from(claims.state, "utf8");
  const right = Buffer.from(state, "utf8");
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  if (typeof claims.sub !== "string" || !SUBJECT.test(claims.sub)) return null;
  if (typeof claims.organisation_id !== "string" || !UUID.test(claims.organisation_id)) return null;
  return { subject: claims.sub, organisationRef: claims.organisation_id.toLowerCase() };
}
