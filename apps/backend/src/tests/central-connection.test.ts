// Skilled's connection to Titan Central as Central's contracts define it: Logto issuer with /oidc, the `resource`
// parameter, the access check, Central's lms.env names, and signed session_revoked events.
// No network: every provider and Central answer is a fake.
import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("../config/prisma", async () => {
  const fake = await import("./support/fake-prisma");
  return { prisma: fake.fakePrisma };
});
vi.mock("../config/redis", () => ({ redis: {} }));

import { fakePrisma, seed, rows, resetFakeDb } from "./support/fake-prisma";
import { createCentralAccessCheck } from "../modules/auth/central/central-access-check";
import { createCentralOidcClient } from "../modules/auth/central/central-oidc";
import { createMemoryCentralStateStore } from "../modules/auth/central/central-state";
import {
  canonicalJson, createCentralOutboxRouter, handleCentralSessionRevoked, signCentralEnvelope, verifyCentralEnvelopeSignature,
} from "../modules/auth/central/central-session-revocation";
import type { CentralDb } from "../modules/auth/central/central-link";
import {
  centralIdentityProblems, centralScopes, centralSettingConflicts, centralSsoProblems, withCentralSettingAliases, type CentralSsoSettings,
} from "../config/central-sso";
import { loadCentralServiceConfig } from "../modules/central/central-service-client";

const db = fakePrisma as unknown as CentralDb;
const COMPANY_UUID = "0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d";
const TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c3IifQ.c2lnbmF0dXJl";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The lms.env shape Central's provisioning tool writes (tools/logto-provision/env-files.mjs), with fake values. */
const LMS_ENV = {
  TITAN_PRODUCT_ID: "lms",
  TITAN_CENTRAL_ORIGIN: "https://titanzero.pro",
  TITAN_CENTRAL_API_BASE: "https://titanzero.pro",
  TITAN_OIDC_ISSUER: "https://auth.titanzero.io/oidc",
  TITAN_OIDC_JWKS_URI: "https://auth.titanzero.io/oidc/jwks",
  TITAN_OIDC_AUDIENCE: "urn:titan-central:app:lms",
  TITAN_OIDC_CLIENT_ID: "fake-skilled-client-id",
  TITAN_OIDC_CLIENT_SECRET: "fake-skilled-client-secret-0123456789",
  TITAN_OIDC_REDIRECT_URI: "https://app.skilledat.work/auth/titan/academy/callback",
  TITAN_OIDC_POST_LOGOUT_REDIRECT_URI: "https://app.skilledat.work/",
  TITAN_OIDC_RESOURCE: "urn:titan-central:app:lms",
  TITAN_OIDC_SCOPES: "openid profile email",
  TITAN_SERVICE_TOKEN_URL: "https://auth.titanzero.io/oidc/token",
  TITAN_SERVICE_CLIENT_ID: "fake-skilled-service-id",
  TITAN_SERVICE_CLIENT_SECRET: "fake-skilled-service-secret-0123456789",
  TITAN_SERVICE_RESOURCE: "urn:titan-central:product:lms",
  TITAN_SESSION_REVOCATION_APPLICATION_ID: "academy",
  TITAN_SESSION_REVOCATION_SECRET: "fake-revocation-secret-0123456789abcdef0123456789abcdef",
  TITAN_CENTRAL_HANDBACK_SECRET: "0f".repeat(32),
  TITAN_LINK_ASSERTION_APPLICATION_ID: "academy",
};

describe("Central's lms.env names", () => {
  it("fill Skilled's own setting names, so the file can be copied in unchanged", () => {
    const merged: Record<string, string> = withCentralSettingAliases<Record<string, string>>({ CENTRAL_SSO_ENABLED: "true", CENTRAL_SSO_ISSUER: "", ...LMS_ENV });
    expect(merged.CENTRAL_SSO_ISSUER).toBe("https://auth.titanzero.io/oidc");
    expect(merged.CENTRAL_SSO_JWKS_URI).toBe("https://auth.titanzero.io/oidc/jwks");
    expect(merged.CENTRAL_SSO_CLIENT_ID).toBe("fake-skilled-client-id");
    expect(merged.CENTRAL_SSO_REDIRECT_URI).toBe("https://app.skilledat.work/auth/titan/academy/callback");
    expect(merged.CENTRAL_LMS_AUDIENCE).toBe("urn:titan-central:app:lms");
    expect(merged.SKILLED_CENTRAL_OUTBOX_SECRET).toBe(LMS_ENV.TITAN_SESSION_REVOCATION_SECRET);
    expect(centralSettingConflicts(LMS_ENV)).toEqual([]);
    expect(centralIdentityProblems(LMS_ENV)).toEqual([]);
    const settings: CentralSsoSettings = {
      enabled: true, issuer: merged.CENTRAL_SSO_ISSUER, clientId: merged.CENTRAL_SSO_CLIENT_ID, clientSecret: merged.CENTRAL_SSO_CLIENT_SECRET,
      jwksUri: merged.CENTRAL_SSO_JWKS_URI, redirectUri: merged.CENTRAL_SSO_REDIRECT_URI, audience: merged.CENTRAL_LMS_AUDIENCE,
      centralOrigin: merged.TITAN_CENTRAL_ORIGIN, postLogoutRedirectUri: merged.TITAN_OIDC_POST_LOGOUT_REDIRECT_URI, scopes: merged.TITAN_OIDC_SCOPES,
    };
    expect(centralSsoProblems(settings)).toEqual([]);
  });

  it("keeps a Skilled name that is set, and reports a value given twice differently by name only", () => {
    const values = { CENTRAL_SSO_CLIENT_ID: "older-client", TITAN_OIDC_CLIENT_ID: "fake-skilled-client-id" };
    expect(withCentralSettingAliases(values).CENTRAL_SSO_CLIENT_ID).toBe("older-client");
    const conflicts = centralSettingConflicts(values);
    expect(conflicts).toEqual(["CENTRAL_SSO_CLIENT_ID and TITAN_OIDC_CLIENT_ID differ"]);
    expect(conflicts.join(" ")).not.toContain("older-client");
    expect(centralSettingConflicts({ TITAN_OIDC_RESOURCE: "urn:titan-central:app:lms", TITAN_OIDC_AUDIENCE: "urn:titan-central:app:desk" }))
      .toEqual(["TITAN_OIDC_RESOURCE and TITAN_OIDC_AUDIENCE differ"]);
    // Only the audience is filled from TITAN_OIDC_AUDIENCE when the resource is absent.
    expect(withCentralSettingAliases<Record<string, string>>({ TITAN_OIDC_AUDIENCE: "urn:titan-central:app:lms" }).CENTRAL_LMS_AUDIENCE).toBe("urn:titan-central:app:lms");
  });

  it("refuse a file Central wrote for another app", () => {
    expect(centralIdentityProblems({ ...LMS_ENV, TITAN_PRODUCT_ID: "sorted", TITAN_SESSION_REVOCATION_APPLICATION_ID: "field" })).toEqual([
      "TITAN_PRODUCT_ID must be lms for Skilled",
      "TITAN_SESSION_REVOCATION_APPLICATION_ID must be academy for Skilled",
    ]);
  });

  it("require Central's origin, a post-logout landing on the app's own origin, and openid in the scopes", () => {
    const base: CentralSsoSettings = {
      enabled: true, issuer: LMS_ENV.TITAN_OIDC_ISSUER, clientId: "c", clientSecret: LMS_ENV.TITAN_OIDC_CLIENT_SECRET,
      jwksUri: LMS_ENV.TITAN_OIDC_JWKS_URI, redirectUri: LMS_ENV.TITAN_OIDC_REDIRECT_URI, audience: LMS_ENV.TITAN_OIDC_RESOURCE,
      centralOrigin: LMS_ENV.TITAN_CENTRAL_ORIGIN,
    };
    expect(centralSsoProblems(base)).toEqual([]);
    expect(centralSsoProblems({ ...base, centralOrigin: "" }).join()).toMatch(/TITAN_CENTRAL_ORIGIN/);
    expect(centralSsoProblems({ ...base, centralOrigin: "https://titanzero.pro/central" }).join()).toMatch(/TITAN_CENTRAL_ORIGIN/);
    expect(centralSsoProblems({ ...base, postLogoutRedirectUri: "https://titanzero.pro/" }).join()).toMatch(/POST_LOGOUT/);
    expect(centralSsoProblems({ ...base, scopes: "profile email" }).join()).toMatch(/TITAN_OIDC_SCOPES/);
    expect(centralScopes("")).toBe("openid profile email");
    expect(centralScopes("openid profile email urn:logto:scope:organizations")).toBe("openid profile email urn:logto:scope:organizations");
  });

  it("feed the service client: service client, service resource and Central's origin", () => {
    const config = loadCentralServiceConfig(LMS_ENV);
    expect(config).toMatchObject({
      issuer: "https://auth.titanzero.io/oidc", clientId: "fake-skilled-service-id",
      audience: "urn:titan-central:product:lms", apiOrigin: "https://titanzero.pro",
    });
  });

  it("are all listed in the example settings file", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const example = readFileSync(path.resolve(here, "../../../../deploy/central/runtime.env.example"), "utf8");
    for (const key of Object.keys(LMS_ENV)) expect(example, key).toMatch(new RegExp(`^${key}=`, "m"));
    expect(example).toContain("https://app.skilledat.work/auth/titan/academy/callback");
    expect(example).not.toMatch(/lms\.titanzero\.io|academy\.titanzero\.io/);
  });
});

describe("Sign-in request to Logto", () => {
  const ISSUER = "https://auth.titanzero.io/oidc";
  const metadata = {
    issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks`, end_session_endpoint: `${ISSUER}/session/end`,
  };

  it("discovers under the /oidc issuer path, sends resource on both requests, and offers Logto's sign-out URL", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? String(init.body) : undefined });
      if (url === `${ISSUER}/.well-known/openid-configuration`) return json(200, metadata);
      return json(400, { error: "unused" });
    }) as typeof fetch;
    const oidc = createCentralOidcClient({
      settings: { issuer: ISSUER, clientId: "fake-client", clientSecret: "fake-secret-0123456789", redirectUri: LMS_ENV.TITAN_OIDC_REDIRECT_URI, audience: "urn:titan-central:app:lms" },
      store: createMemoryCentralStateStore(),
      fetcher,
      verifyIdToken: async () => { throw new Error("unused"); },
    });
    const { authorizationUrl } = await oidc.begin("b".repeat(43));
    const url = new URL(authorizationUrl);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/auth`);
    expect(url.searchParams.get("resource")).toBe("urn:titan-central:app:lms");
    expect(url.searchParams.has("audience")).toBe(false);
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.skilledat.work/auth/titan/academy/callback");
    const state = url.searchParams.get("state") as string;
    await expect(oidc.complete({ state, code: "code-1", browserBinding: "b".repeat(43) })).rejects.toBeTruthy();
    const tokenCall = calls.find((call) => call.url === `${ISSUER}/token`);
    expect(new URLSearchParams(tokenCall?.body).get("resource")).toBe("urn:titan-central:app:lms");
    const signOut = new URL(await oidc.endSessionUrl("https://app.skilledat.work/") as string);
    expect(signOut.origin + signOut.pathname).toBe(`${ISSUER}/session/end`);
    expect(signOut.searchParams.get("client_id")).toBe("fake-client");
    expect(signOut.searchParams.get("post_logout_redirect_uri")).toBe("https://app.skilledat.work/");
  });
});

describe("Central's access check", () => {
  function checkWith(answer: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
    const seen: Array<{ url: URL; init?: RequestInit }> = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ url, init });
      return answer(url, init);
    }) as typeof fetch;
    return { check: createCentralAccessCheck({ centralOrigin: "https://titanzero.pro", fetcher }), seen };
  }

  it("asks for session:open in application academy for the company, with the person's bearer token", async () => {
    const { check, seen } = checkWith(() => json(200, { allowed: true, role: "learner", reason: "allowed" }));
    await expect(check({ accessToken: TOKEN, organisationId: COMPANY_UUID })).resolves.toEqual({ outcome: "allowed", role: "learner" });
    expect(seen).toHaveLength(1);
    expect(seen[0].url.origin + seen[0].url.pathname).toBe("https://titanzero.pro/v1/access/check");
    expect(Object.fromEntries(seen[0].url.searchParams)).toEqual({ organisation_id: COMPANY_UUID, application: "academy", action: "session:open" });
    expect((seen[0].init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0].init?.redirect).toBe("error");
  });

  it("passes on Central's refusal reason, and maps 401, 429, 503 and network failure", async () => {
    expect(await checkWith(() => json(403, { allowed: false, role: null, reason: "entitlement_missing" })).check({ accessToken: TOKEN, organisationId: COMPANY_UUID }))
      .toEqual({ outcome: "denied", reason: "entitlement_missing" });
    expect(await checkWith(() => json(403, { reason: "<script>" })).check({ accessToken: TOKEN, organisationId: COMPANY_UUID }))
      .toEqual({ outcome: "denied", reason: "refused" });
    expect(await checkWith(() => json(401, { error: "unauthenticated" })).check({ accessToken: TOKEN, organisationId: COMPANY_UUID }))
      .toEqual({ outcome: "sign_in_again" });
    for (const status of [429, 500, 503]) {
      expect(await checkWith(() => json(status, {})).check({ accessToken: TOKEN, organisationId: COMPANY_UUID })).toEqual({ outcome: "unavailable" });
    }
    expect(await checkWith(() => { throw new Error("offline"); }).check({ accessToken: TOKEN, organisationId: COMPANY_UUID }))
      .toEqual({ outcome: "unavailable" });
    // A 200 that does not say allowed is not an allow.
    expect(await checkWith(() => json(200, { allowed: "yes" })).check({ accessToken: TOKEN, organisationId: COMPANY_UUID }))
      .toEqual({ outcome: "unavailable" });
  });

  it("never calls Central for a company that is not mapped to a Central UUID", async () => {
    const { check, seen } = checkWith(() => json(200, { allowed: true }));
    expect(await check({ accessToken: TOKEN, organisationId: "central-org-a" })).toEqual({ outcome: "denied", reason: "organisation_not_mapped" });
    expect(seen).toHaveLength(0);
  });

  it("refuses anything but Central's exact https origin", () => {
    for (const origin of ["http://titanzero.pro", "https://titanzero.pro/v1", "https://user:pw@titanzero.pro", "https://titanzero.pro:8443"]) {
      expect(() => createCentralAccessCheck({ centralOrigin: origin })).toThrow();
    }
  });
});

describe("Signed session_revoked events from Central", () => {
  const SECRET = "fake-outbox-route-secret-0123456789abcdef";
  const OLD_SECRET = "fake-previous-route-secret-0123456789abcd";
  const SUBJECT = "usr_7f3k2m9a";
  const NOW = Date.parse("2026-12-13T10:00:00.000Z");

  function envelope(overrides: Record<string, unknown> = {}, payload: Record<string, unknown> = {}, secret = SECRET) {
    const unsigned: Record<string, unknown> = {
      eventId: "6f1c2a3e-4b5d-4e6f-8a7b-9c0d1e2f3a4b",
      organisationId: COMPANY_UUID,
      sourceProduct: "central",
      eventType: "session_revoked",
      schemaVersion: 1,
      correlationId: "corr-1",
      idempotencyKey: `session_revoked:${COMPANY_UUID}:academy:${SUBJECT}:2`,
      occurredAt: "2026-12-13T09:59:00.000Z",
      payload: { applicationId: "academy", logtoSubject: SUBJECT, generation: 2, ...payload },
      ...overrides,
    };
    return { ...unsigned, signature: signCentralEnvelope(unsigned, secret) };
  }

  beforeEach(async () => {
    resetFakeDb();
    await seed("user", [{ id: "learner-a", email: "a@skilled.test", passwordHash: "x", fullName: "A", role: "STUDENT", isEmailVerified: true, isActive: true }]);
    await seed("company", [{ id: "org-a", name: "A", externalRef: COMPANY_UUID }]);
    await seed("companyMember", [{ id: "m-a", companyId: "org-a", userId: "learner-a", role: "LEARNER" }]);
    await seed("academyExternalIdentity", [{ id: "link-a", service: "titan-central", externalUserRef: SUBJECT, userId: "learner-a", companyId: "org-a" }]);
    await seed("refreshToken", [
      { id: "old-1", userId: "learner-a", tokenHash: "h1", familyId: "fam-old", isRevoked: true, expiresAt: new Date(NOW + 86_400_000), createdAt: new Date("2026-12-12T09:00:00Z") },
      { id: "old-2", userId: "learner-a", tokenHash: "h2", familyId: "fam-old", expiresAt: new Date(NOW + 86_400_000), createdAt: new Date("2026-12-13T09:59:30Z") },
      { id: "new-1", userId: "learner-a", tokenHash: "h3", familyId: "fam-new", expiresAt: new Date(NOW + 86_400_000), createdAt: new Date("2026-12-13T09:59:45Z") },
    ]);
  });

  it("reproduces Central's shared signing vector (tests/conformance/events/signing-vector.json)", () => {
    // Copied from Central. The secret is Central's published fixture, not a credential.
    const vector = {
      secret: "fixture-secret-do-not-use-0123456789abcdef",
      unsigned: {
        eventId: "6f1c2a3e-4b5d-4e6f-8a7b-9c0d1e2f3a4b", organisationId: "0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d",
        sourceProduct: "scheduled", eventType: "booking_created", schemaVersion: 1, correlationId: "corr-0001",
        idempotencyKey: "scheduled:booking:0001:created", occurredAt: "2026-06-01T10:00:00.000Z",
        payload: {
          bookingId: "bk-0001", companyId: "co-0001", occurredAt: "2026-06-01T10:00:00.000Z", serviceId: "svc-0001",
          staffIds: ["st-0002", "st-0001"], startAt: "2026-06-02T01:00:00.000Z", endAt: "2026-06-02T02:00:00.000Z",
          timezone: "Australia/Melbourne", status: "confirmed",
        },
      },
      canonical: "{\"correlationId\":\"corr-0001\",\"eventId\":\"6f1c2a3e-4b5d-4e6f-8a7b-9c0d1e2f3a4b\",\"eventType\":\"booking_created\",\"idempotencyKey\":\"scheduled:booking:0001:created\",\"occurredAt\":\"2026-06-01T10:00:00.000Z\",\"organisationId\":\"0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d\",\"payload\":{\"bookingId\":\"bk-0001\",\"companyId\":\"co-0001\",\"endAt\":\"2026-06-02T02:00:00.000Z\",\"occurredAt\":\"2026-06-01T10:00:00.000Z\",\"serviceId\":\"svc-0001\",\"staffIds\":[\"st-0002\",\"st-0001\"],\"startAt\":\"2026-06-02T01:00:00.000Z\",\"status\":\"confirmed\",\"timezone\":\"Australia/Melbourne\"},\"schemaVersion\":1,\"sourceProduct\":\"scheduled\"}",
      signature: "cca57fc366b61006c9913cab3c9ef8e39f6e34d8b42efdc379a58aa3545c58a5",
    };
    expect(canonicalJson(vector.unsigned)).toBe(vector.canonical);
    expect(signCentralEnvelope(vector.unsigned, vector.secret)).toBe(vector.signature);
    expect(verifyCentralEnvelopeSignature({ ...vector.unsigned, signature: vector.signature }, [vector.secret])).toBe(true);
    expect(verifyCentralEnvelopeSignature({ ...vector.unsigned, signature: vector.signature.toUpperCase() }, [vector.secret])).toBe(false);
    expect(verifyCentralEnvelopeSignature({ ...vector.unsigned, correlationId: "corr-0002", signature: vector.signature }, [vector.secret])).toBe(false);
  });

  it("ends the linked account's sessions that started before the event and keeps a newer sign-in", async () => {
    const result = await handleCentralSessionRevoked(db, envelope({ occurredAt: "2026-12-13T09:59:40.000Z" }), { secrets: [SECRET], now: () => NOW });
    expect(result).toEqual({ status: 200, result: "processed", sessionsRevoked: 1 });
    const byId = Object.fromEntries(rows("refreshToken").map((row) => [row.id, row.isRevoked]));
    expect(byId).toEqual({ "old-1": true, "old-2": true, "new-1": false });
    expect(rows("academyIntegrationAudit").map((row) => row.outcome)).toContain("CENTRAL_SESSION_REVOKED");
    // A repeated delivery ends nothing more and still answers 2xx.
    const again = await handleCentralSessionRevoked(db, envelope({ occurredAt: "2026-12-13T09:59:40.000Z" }), { secrets: [SECRET], now: () => NOW });
    expect(again).toEqual({ status: 200, result: "processed", sessionsRevoked: 0 });
  });

  it("accepts the previous secret during a rotation, and refuses a forged or unsigned envelope before reading it", async () => {
    expect((await handleCentralSessionRevoked(db, envelope({}, {}, OLD_SECRET), { secrets: [SECRET, OLD_SECRET], now: () => NOW })).status).toBe(200);
    expect(await handleCentralSessionRevoked(db, envelope({}, {}, OLD_SECRET), { secrets: [SECRET], now: () => NOW }))
      .toEqual({ status: 401, error: "invalid_signature" });
    const tampered = { ...envelope(), organisationId: "11111111-2222-4333-8444-555555555555" };
    expect(await handleCentralSessionRevoked(db, tampered, { secrets: [SECRET], now: () => NOW })).toEqual({ status: 401, error: "invalid_signature" });
    const { signature: _s, ...unsigned } = envelope();
    expect((await handleCentralSessionRevoked(db, unsigned, { secrets: [SECRET], now: () => NOW })).status).toBe(400);
    // Only the accepted event ended a session (the older family); the refused ones changed nothing.
    expect(rows("refreshToken").filter((row) => row.isRevoked).map((row) => row.id)).toEqual(["old-1", "old-2"]);
    expect(rows("academyIntegrationAudit").filter((row) => row.outcome === "CENTRAL_SESSION_REVOKED")).toHaveLength(1);
  });

  it("refuses another tenant, another event type or version, and a future time; ignores another application", async () => {
    const other = "11111111-2222-4333-8444-555555555555";
    expect(await handleCentralSessionRevoked(db, envelope({ organisationId: other }), { secrets: [SECRET], now: () => NOW }))
      .toEqual({ status: 403, error: "tenant_mismatch" });
    expect((await handleCentralSessionRevoked(db, envelope({ eventType: "booking_created" }), { secrets: [SECRET], now: () => NOW })).status).toBe(400);
    expect((await handleCentralSessionRevoked(db, envelope({ schemaVersion: 2 }), { secrets: [SECRET], now: () => NOW })).status).toBe(400);
    expect((await handleCentralSessionRevoked(db, envelope({ occurredAt: "2026-12-13T11:00:00.000Z" }), { secrets: [SECRET], now: () => NOW })).status).toBe(400);
    expect((await handleCentralSessionRevoked(db, envelope({}, { extra: 1 }), { secrets: [SECRET], now: () => NOW })).status).toBe(400);
    expect(await handleCentralSessionRevoked(db, envelope({}, { applicationId: "desk" }), { secrets: [SECRET], now: () => NOW }))
      .toEqual({ status: 200, result: "ignored" });
    expect(rows("refreshToken").filter((row) => row.isRevoked).map((row) => row.id)).toEqual(["old-1"]);
  });

  it("is served at POST /api/titan/central/outbox as JSON, as Central's outbox worker sends it", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/titan/central/outbox", createCentralOutboxRouter({ db, secrets: [SECRET], now: () => NOW }));
    const ok = await request(app).post("/api/titan/central/outbox").send(envelope());
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ result: "processed" });
    const forged = await request(app).post("/api/titan/central/outbox").send({ ...envelope(), signature: "0".repeat(64) });
    expect(forged.status).toBe(401);
    expect(() => createCentralOutboxRouter({ db, secrets: ["short"] })).toThrow();
  });
});
