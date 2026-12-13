/**
 * Receiver for Central's signed session_revoked events (Central docs/EVENTS.md, "Signing" and "Session revocation
 * events"; reference receiver apps/control-api/src/session-revocation-receiver.mjs).
 *
 * Central bumps a session generation and writes session_revoked v1 when a membership is suspended, demoted or revoked,
 * a company is suspended, an account link is removed or moved, or a global logout runs. Its outbox worker POSTs the
 * signed envelope (JSON, no extra headers) to this route: POST /api/titan/central/outbox.
 *
 * Checks, in order, before any effect: envelope shape; HMAC-SHA256 over the canonical JSON of every field except
 * signature, with the route secret (or the previous secret during a rotation); source central, type session_revoked,
 * schema version 1; occurredAt not in the future; tenant is a Skilled company mapped to that Central company UUID.
 * An event for another application in the same tenant is accepted and ends nothing.
 *
 * Effect: the linked Skilled account's sessions that started before the event (refresh-token families with a token
 * created before occurredAt) are revoked. A session started after the revocation is a newer generation and is kept,
 * so a late or repeated delivery cannot sign the person out of a session Central allowed afterwards. Repeating an
 * event ends nothing more, which makes delivery idempotent without a stored key. Sessions are not tagged by origin,
 * so the account's email/password sessions from before the event end too (fail closed, as unlink does).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import type { CentralDb } from "./central-link";
import { CENTRAL_LINK_SERVICE } from "./central-link";

export const CENTRAL_OUTBOX_PATH = "/api/titan/central/outbox";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z][a-z0-9_-]{0,63}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;
const SUBJECT = /^[A-Za-z0-9:_-]{1,200}$/;
const ENVELOPE_KEYS = ["correlationId", "eventId", "eventType", "idempotencyKey", "occurredAt", "organisationId", "payload",
  "schemaVersion", "signature", "sourceProduct"];
const PAYLOAD_KEYS = ["applicationId", "generation", "logtoSubject"];
const MAX_ENVELOPE_BYTES = 16_384;
const MAX_FUTURE_SKEW_MS = 300_000;
export const SKILLED_APPLICATION_ID = "academy";

/** Canonical JSON as Central signs it: keys sorted at every level, no whitespace, arrays in order. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 16) throw new TypeError("too deep");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("not JSON");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key], depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  throw new TypeError("not JSON");
}

export function signCentralEnvelope(unsigned: Record<string, unknown>, secret: string): string {
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(Buffer.from(canonicalJson(unsigned), "utf8")).digest("hex");
}

/** True when signature is 64 lower-case hex and matches any of the secrets. Constant-time per comparison. */
export function verifyCentralEnvelopeSignature(envelope: Record<string, unknown>, secrets: readonly string[]): boolean {
  const signature = envelope.signature;
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) return false;
  const { signature: _omit, ...unsigned } = envelope;
  let expected: string[];
  try {
    expected = secrets.map((secret) => signCentralEnvelope(unsigned, secret));
  } catch {
    return false;
  }
  const given = Buffer.from(signature, "utf8");
  let ok = false;
  for (const value of expected) {
    const candidate = Buffer.from(value, "utf8");
    if (candidate.length === given.length && timingSafeEqual(candidate, given)) ok = true;
  }
  return ok;
}

export type RevocationResult =
  | { status: 200; result: "processed"; sessionsRevoked: number }
  | { status: 200; result: "ignored" }
  | { status: 400 | 401 | 403; error: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export async function handleCentralSessionRevoked(
  db: Pick<CentralDb, "company" | "academyExternalIdentity" | "refreshToken" | "academyIntegrationAudit" | "$transaction">,
  envelope: unknown,
  { secrets, now = Date.now }: { secrets: readonly string[]; now?: () => number },
): Promise<RevocationResult> {
  if (!isPlainObject(envelope) || !exactKeys(envelope, ENVELOPE_KEYS)) return { status: 400, error: "invalid_envelope" };
  let size: number;
  try {
    size = Buffer.byteLength(canonicalJson(envelope), "utf8");
  } catch {
    return { status: 400, error: "invalid_envelope" };
  }
  if (size > MAX_ENVELOPE_BYTES) return { status: 400, error: "invalid_envelope" };
  // Nothing in the envelope is trusted before the signature verifies.
  if (secrets.length === 0 || !verifyCentralEnvelopeSignature(envelope, secrets)) return { status: 401, error: "invalid_signature" };

  const { eventId, organisationId, sourceProduct, eventType, schemaVersion, occurredAt, payload } = envelope;
  if (typeof eventId !== "string" || !UUID.test(eventId) || typeof organisationId !== "string" || !UUID.test(organisationId) ||
      typeof sourceProduct !== "string" || !SLUG.test(sourceProduct) || typeof eventType !== "string" || !SLUG.test(eventType) ||
      typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt)) || !isPlainObject(payload)) {
    return { status: 400, error: "invalid_envelope" };
  }
  if (sourceProduct !== "central" || eventType !== "session_revoked") return { status: 400, error: "unsupported_event" };
  if (schemaVersion !== 1) return { status: 400, error: "unknown_schema_version" };
  const occurred = Date.parse(occurredAt);
  if (occurred > now() + MAX_FUTURE_SKEW_MS) return { status: 400, error: "from_future" };
  if (!exactKeys(payload, PAYLOAD_KEYS)) return { status: 400, error: "invalid_payload" };
  const { applicationId, logtoSubject, generation } = payload;
  if (typeof applicationId !== "string" || !SLUG.test(applicationId) || typeof logtoSubject !== "string" ||
      !SUBJECT.test(logtoSubject) || !Number.isSafeInteger(generation) || (generation as number) < 1) {
    return { status: 400, error: "invalid_payload" };
  }

  // Tenant binding: the event's company must be one this Skilled serves.
  const companies = await db.company.findMany({
    where: { externalRef: { in: [...new Set([organisationId, organisationId.toLowerCase()])] } },
    select: { id: true },
    take: 2,
  });
  if (companies.length !== 1) return { status: 403, error: "tenant_mismatch" };
  const [company] = companies;
  if (applicationId !== SKILLED_APPLICATION_ID) return { status: 200, result: "ignored" };

  return db.$transaction(async (tx) => {
    const link = await tx.academyExternalIdentity.findFirst({
      where: { service: CENTRAL_LINK_SERVICE, externalUserRef: logtoSubject, companyId: company.id },
      select: { userId: true },
    });
    let sessionsRevoked = 0;
    if (link) {
      const before = await tx.refreshToken.findMany({
        where: { userId: link.userId, createdAt: { lt: new Date(occurred) } },
        select: { familyId: true },
        take: 1000,
      });
      const families = [...new Set(before.map((row) => row.familyId))];
      if (families.length > 0) {
        const revoked = await tx.refreshToken.updateMany({
          where: { userId: link.userId, familyId: { in: families }, isRevoked: false },
          data: { isRevoked: true },
        });
        sessionsRevoked = revoked.count;
      }
    }
    await tx.academyIntegrationAudit.create({
      data: { service: CENTRAL_LINK_SERVICE, outcome: "CENTRAL_SESSION_REVOKED", companyRef: organisationId, externalUserRef: logtoSubject },
    });
    return { status: 200 as const, result: "processed" as const, sessionsRevoked };
  });
}

/** POST {CENTRAL_OUTBOX_PATH}. Mount after express.json(). Answers 2xx to a duplicate, as Central's publisher expects. */
export function createCentralOutboxRouter({
  db,
  secrets,
  logger = () => {},
  now,
}: {
  db: Parameters<typeof handleCentralSessionRevoked>[0];
  secrets: readonly string[];
  logger?: (event: string, fields: Record<string, string | number | boolean>) => void;
  now?: () => number;
}): Router {
  const usable = secrets.filter((secret) => typeof secret === "string" && secret.length >= 32 && secret.length <= 512);
  if (usable.length === 0 || usable.length !== secrets.length) throw new TypeError("Central outbox route secret required (32 to 512 characters)");
  const router = Router();
  router.post("/", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return res.status(415).json({ error: "unsupported_media_type" });
    try {
      const result = await handleCentralSessionRevoked(db, req.body, { secrets: usable, ...(now ? { now } : {}) });
      if (result.status === 200) {
        logger("central_session_revoked", { result: result.result, ...("sessionsRevoked" in result ? { sessionsRevoked: result.sessionsRevoked } : {}) });
        return res.status(200).json({ result: result.result });
      }
      logger("central_event_refused", { reason: result.error });
      return res.status(result.status).json({ error: result.error });
    } catch {
      logger("central_event_failed", { reason: "unexpected_error" });
      return res.status(503).json({ error: "unavailable" });
    }
  });
  return router;
}
