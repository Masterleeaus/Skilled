// Central's company hand-back (Central docs/CONNECT_YOUR_APPS.md, "Coming back from Central's company list"):
// a person with several companies goes to Central's list with return_to and state, comes back to /start with a signed
// central_company token, and signs in to the chosen company, which Central's access check still decides. Every token
// that does not verify, or names another person or a company that is not theirs, is ignored: the sign-in behaves exactly
// as without the hand-back. Runs on the in-memory Prisma double and a fake identity provider: no network, no database.
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { createHmac } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";

vi.mock("../config/prisma", async () => {
  const fake = await import("./support/fake-prisma");
  return { prisma: fake.fakePrisma };
});
vi.mock("../jobs/email.queue", () => ({
  sendVerificationEmail: async () => undefined,
  sendResetPasswordEmail: async () => undefined,
}));
vi.mock("../config/redis", () => ({ redis: {} }));

import { fakePrisma, seed, rows, resetFakeDb } from "./support/fake-prisma";
import { env, envSchema } from "../config/env";
import { createCentralSsoRouter, BINDING_COOKIE, COMPANY_LIST_COOKIE, SESSION_COOKIE } from "../modules/auth/central/central-routes";
import { createCentralOidcClient } from "../modules/auth/central/central-oidc";
import { createCentralIdTokenVerifier } from "../modules/auth/central/central-id-token";
import { createMemoryCentralStateStore, createRedisCentralStateStore } from "../modules/auth/central/central-state";
import { linkCentralIdentity, resolveCentralLogin, type CentralDb } from "../modules/auth/central/central-link";
import { mountCentralSso } from "../modules/auth/central/central-sso.mount";
import type { CentralAccessCheck, CentralAccessOutcome } from "../modules/auth/central/central-access-check";
import {
  HANDBACK_STATE_COOKIE, verifyCentralCompanyChoice, type CentralHandbackSettings,
} from "../modules/auth/central/central-company-handback";
import { centralHandbackProblems, CENTRAL_SSO_START_PATH } from "../config/central-sso";
import {
  ISSUER, CLIENT_ID, CLIENT_SECRET, JWKS_URI, REDIRECT_URI, createSigningKey, createFakeCentral,
  type SigningKey, type FakeCentral,
} from "./support/central-sso-fixtures";

const db = fakePrisma as unknown as CentralDb;
const CENTRAL_ORIGIN = "https://central.test";
const COMPANY_LIST_URL = `${CENTRAL_ORIGIN}/auth/central/start`;
const RETURN_TO = "https://academy.test/auth/titan/academy/start";
const CLIENT_URL = "https://academy.test/";
// Test-only keys. Real keys are generated on the server by Central's provisioning tool.
const SECRET = "0123456789abcdef".repeat(4);
const OTHER_SECRET = "fedcba9876543210".repeat(4);
const SUBJECT = "central-subject-1";
const ORG_A = "6f1c2a8e-0b1d-4c2e-9a3f-1b2c3d4e5f60";
const ORG_B = "7a2d3b9f-1c2e-4d3f-8b4a-2c3d4e5f6a71";
const ORG_C = "8b3e4c0a-2d3f-4e4a-9c5b-3d4e5f6a7b82";
const HANDBACK: CentralHandbackSettings = { secret: SECRET, issuer: CENTRAL_ORIGIN, returnTo: RETURN_TO };

const accessCheck: { answer: CentralAccessOutcome; calls: Array<{ accessToken: string; organisationId: string }>; fn: CentralAccessCheck } = {
  answer: { outcome: "allowed", role: "learner" } as CentralAccessOutcome,
  calls: [],
  fn: (async (input) => {
    accessCheck.calls.push(input);
    return accessCheck.answer;
  }) as CentralAccessCheck,
};

/** Central's reference signer (apps/control-api/src/company-handback.mjs signCompanyChoice), with overridable claims. */
function signChoice(
  claims: Record<string, unknown>,
  { secret = SECRET, header = { alg: "HS256", typ: "JWT" } }: { secret?: string; header?: Record<string, unknown> } = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: CENTRAL_ORIGIN, aud: "lms", sub: SUBJECT, organisation_id: ORG_B, purpose: "company_choice",
    iat: now, exp: now + 300, jti: "test-jti", ...claims,
  };
  for (const [name, value] of Object.entries(payload)) if (value === undefined) delete (payload as Record<string, unknown>)[name];
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${createHmac("sha256", Buffer.from(secret, "hex")).update(input).digest("base64url")}`;
}

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const header = res.headers["set-cookie"];
  return Array.isArray(header) ? (header as string[]) : header ? [String(header)] : [];
}
const setCookieFor = (res: { headers: Record<string, unknown> }, name: string) => setCookies(res).find((item) => item.startsWith(`${name}=`));
const cookieFrom = (res: { headers: Record<string, unknown> }, name: string) => setCookieFor(res, name)?.split(";")[0];

let key: SigningKey;
beforeAll(() => {
  key = createSigningKey("kid-handback");
});

/** learner-a is linked (one subject, one account, linked company A) and is also a member of company B. */
async function seedPerson(): Promise<void> {
  await seed("user", [
    { id: "learner-a", email: "learner-a@skilled.test", passwordHash: "not-used", fullName: "Learner A", role: "STUDENT", isEmailVerified: true, isActive: true },
    { id: "learner-c", email: "learner-c@skilled.test", passwordHash: "not-used", fullName: "Learner C", role: "STUDENT", isEmailVerified: true, isActive: true },
  ]);
  await seed("company", [
    { id: "org-a", name: "Organisation A", externalRef: ORG_A },
    { id: "org-b", name: "Organisation B", externalRef: ORG_B },
    { id: "org-c", name: "Organisation C", externalRef: ORG_C },
  ]);
  await seed("companyMember", [
    { id: "member-a", companyId: "org-a", userId: "learner-a", role: "LEARNER" },
    { id: "member-b", companyId: "org-b", userId: "learner-a", role: "MANAGER" },
    { id: "member-c", companyId: "org-c", userId: "learner-c", role: "LEARNER" },
  ]);
  await linkCentralIdentity(db, { subject: SUBJECT, organisationRef: ORG_A, userId: "learner-a" });
}

function buildApp(central: FakeCentral, handback: CentralHandbackSettings | null = HANDBACK) {
  const app = express();
  app.use(cookieParser());
  const oidc = createCentralOidcClient({
    settings: { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI },
    store: createMemoryCentralStateStore(),
    fetcher: central.fetcher,
    verifyIdToken: createCentralIdTokenVerifier({ issuer: ISSUER, clientId: CLIENT_ID, jwksUri: JWKS_URI, fetcher: central.fetcher }),
  });
  app.use(CENTRAL_SSO_START_PATH.slice(0, -"/start".length), createCentralSsoRouter({
    db, oidc, afterLoginUrl: CLIENT_URL, checkAccess: accessCheck.fn, companyListUrl: COMPANY_LIST_URL,
    ...(handback ? { handback } : {}),
  }));
  return app;
}

/** Finishes a sign-in that /start began: the provider issues a code, the browser comes back to the callback. */
async function finishSignIn(app: express.Express, central: FakeCentral, start: request.Response, extraCookies: string[] = []) {
  expect(start.status).toBe(302);
  const location = String(start.headers.location);
  const binding = cookieFrom(start, BINDING_COOKIE) as string;
  const state = new URL(location).searchParams.get("state") as string;
  const code = central.issueCode(location);
  return request(app)
    .get(`/auth/titan/academy/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`)
    .set("Cookie", [binding, ...extraCookies]);
}

/** The first trip: several companies, so Skilled sends the person to Central's list. Returns the cookies it set. */
async function goToCompanyList(app: express.Express, central: FakeCentral) {
  const first = await finishSignIn(app, central, await request(app).get("/auth/titan/academy/start"));
  expect(first.status).toBe(303);
  return { first, guard: cookieFrom(first, COMPANY_LIST_COOKIE) as string, nonceCookie: cookieFrom(first, HANDBACK_STATE_COOKIE) };
}

describe("Central company hand-back: sending to the list", () => {
  let central: FakeCentral;
  beforeEach(async () => {
    resetFakeDb();
    central = createFakeCentral([key]);
    accessCheck.calls = [];
    accessCheck.answer = { outcome: "allowed", role: "learner" };
    await seedPerson();
  });

  it("adds return_to and a fresh state, and keeps the state in a short-lived HttpOnly, Secure, SameSite=Lax cookie", async () => {
    const { first, nonceCookie } = await goToCompanyList(buildApp(central), central);
    const target = new URL(String(first.headers.location));
    expect(`${target.origin}${target.pathname}`).toBe(COMPANY_LIST_URL);
    expect([...target.searchParams.keys()].sort()).toEqual(["return_to", "state"]);
    expect(target.searchParams.get("return_to")).toBe(RETURN_TO);
    const state = target.searchParams.get("state") as string;
    expect(state).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(nonceCookie).toBe(`${HANDBACK_STATE_COOKIE}=${state}`);
    const attributes = (setCookieFor(first, HANDBACK_STATE_COOKIE) as string).toLowerCase();
    expect(attributes).toContain("httponly");
    expect(attributes).toContain("secure");
    expect(attributes).toContain("samesite=lax");
    expect(attributes).toContain("path=/auth/titan/academy");
    expect(attributes).toContain("max-age=600");
    // A second trip gets a different state.
    const again = await goToCompanyList(buildApp(central), central);
    expect(new URL(String(again.first.headers.location)).searchParams.get("state")).not.toBe(state);
  });

  it("sends no return address and reads no token while TITAN_CENTRAL_HANDBACK_SECRET is unset (today's behaviour)", async () => {
    const app = buildApp(central, null);
    const { first, guard, nonceCookie } = await goToCompanyList(app, central);
    expect(first.headers.location).toBe(COMPANY_LIST_URL);
    expect(nonceCookie).toBeUndefined();
    const token = signChoice({ state: "a-state-that-is-long-enough" });
    const start = await request(app).get(`/auth/titan/academy/start?central_company=${token}`)
      .set("Cookie", `${HANDBACK_STATE_COOKIE}=a-state-that-is-long-enough`);
    const second = await finishSignIn(app, central, start, [guard]);
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: "company_choice_required", companyList: COMPANY_LIST_URL });
    expect(accessCheck.calls).toHaveLength(0);
  });
});

describe("Central company hand-back: coming back", () => {
  let central: FakeCentral;
  let app: express.Express;
  let guard: string;
  let state: string;
  beforeEach(async () => {
    resetFakeDb();
    central = createFakeCentral([key]);
    accessCheck.calls = [];
    accessCheck.answer = { outcome: "allowed", role: "learner" };
    await seedPerson();
    app = buildApp(central);
    const trip = await goToCompanyList(app, central);
    guard = trip.guard;
    state = new URL(String(trip.first.headers.location)).searchParams.get("state") as string;
  });

  /** Central's redirect back to /start, then the rest of the sign-in. */
  async function comeBack(token: string, nonce: string | null = state) {
    const start = await request(app).get(`/auth/titan/academy/start?central_company=${encodeURIComponent(token)}`)
      .set("Cookie", nonce === null ? [] : [`${HANDBACK_STATE_COOKIE}=${nonce}`]);
    // The nonce is single use: /start always clears it.
    expect(setCookieFor(start, HANDBACK_STATE_COOKIE)).toMatch(/^titan_academy_company_handback=;/);
    return finishSignIn(app, central, start, [guard]);
  }

  it("uses a valid token: signs in to the chosen company after Central's access check for it", async () => {
    const callback = await comeBack(signChoice({ state }));
    expect(callback.status).toBe(303);
    expect(callback.headers.location).toBe(CLIENT_URL);
    expect(cookieFrom(callback, SESSION_COOKIE)).toBeDefined();
    expect(accessCheck.calls).toEqual([{ accessToken: "central-access-token", organisationId: ORG_B }]);
    expect(rows("refreshToken")).toHaveLength(1);
    expect(rows("refreshToken")[0].userId).toBe("learner-a");
    const success = rows("academyIntegrationAudit").find((row) => row.outcome === "CENTRAL_LOGIN_SUCCEEDED");
    expect(success?.companyRef).toBe(ORG_B);
    expect(success?.externalUserRef).toBe(SUBJECT);
  });

  it("accepts the person's linked company too, and an upper-case organisation id from Central", async () => {
    const callback = await comeBack(signChoice({ state, organisation_id: ORG_A.toUpperCase() }));
    expect(callback.status).toBe(303);
    expect(accessCheck.calls).toEqual([{ accessToken: "central-access-token", organisationId: ORG_A }]);
  });

  it("still refuses when Central's access check refuses the chosen company: the token is a choice, not access", async () => {
    accessCheck.answer = { outcome: "denied", reason: "entitlement_missing" };
    const callback = await comeBack(signChoice({ state }));
    expect(callback.status).toBe(403);
    expect(callback.body).toEqual({ error: "account_not_authorised" });
    expect(rows("refreshToken")).toHaveLength(0);
  });

  const secondsNow = () => Math.floor(Date.now() / 1000);
  // Each case builds Central's token for this trip's state, wrong in one way only. sendNonce false: no state cookie.
  const refused: Array<{ name: string; token: (state: string) => string; sendNonce?: false }> = [
    { name: "a bad signature", token: (state) => signChoice({ state }, { secret: OTHER_SECRET }) },
    { name: "the wrong audience", token: (state) => signChoice({ state, aud: "sorted" }) },
    { name: "the wrong issuer", token: (state) => signChoice({ state, iss: "https://elsewhere.test" }) },
    { name: "the wrong purpose", token: (state) => signChoice({ state, purpose: "sign_in" }) },
    { name: "an expired token", token: (state) => signChoice({ state, iat: secondsNow() - 420, exp: secondsNow() - 120 }) },
    { name: "a token from the future", token: (state) => signChoice({ state, iat: secondsNow() + 600, exp: secondsNow() + 900 }) },
    { name: "another algorithm in the header", token: (state) => signChoice({ state }, { header: { alg: "HS512", typ: "JWT" } }) },
    { name: "the wrong state", token: () => signChoice({ state: "another-state-value-1234567890" }) },
    { name: "no state in the token", token: () => signChoice({}) },
    { name: "a missing state cookie", token: (state) => signChoice({ state }), sendNonce: false },
    { name: "a token for another person", token: (state) => signChoice({ state, sub: "central-subject-2" }) },
    { name: "a company the person does not belong to", token: (state) => signChoice({ state, organisation_id: ORG_C }) },
    { name: "a company Skilled does not know", token: (state) => signChoice({ state, organisation_id: "9c4f5d1b-3e4a-4f5b-8d6c-4e5f6a7b8c93" }) },
    { name: "an organisation id that is not a UUID", token: (state) => signChoice({ state, organisation_id: "org-b" }) },
    { name: "a malformed token", token: () => "not.a-token" },
  ];

  for (const { name, token, sendNonce } of refused) {
    it(`ignores ${name} and behaves as without a hand-back`, async () => {
      const callback = await comeBack(token(state), sendNonce === false ? null : state);
      // Today's behaviour on a second ambiguous sign-in: stop with the list address, open no session, ask Central nothing.
      expect(callback.status).toBe(409);
      expect(callback.body).toEqual({ error: "company_choice_required", companyList: COMPANY_LIST_URL });
      expect(cookieFrom(callback, SESSION_COOKIE)).toBeUndefined();
      expect(rows("refreshToken")).toHaveLength(0);
      expect(accessCheck.calls).toHaveLength(0);
    });
  }

  it("cannot be used twice: the state cookie is gone after the first return", async () => {
    const token = signChoice({ state });
    expect((await comeBack(token)).status).toBe(303);
    accessCheck.calls = [];
    const replay = await comeBack(token, null);
    expect(replay.status).toBe(409);
    expect(accessCheck.calls).toHaveLength(0);
  });
});

describe("Central company hand-back: one person, one company", () => {
  beforeEach(async () => {
    resetFakeDb();
    await seedPerson();
  });

  it("a person with one company keeps it; a choice that is not theirs changes nothing", async () => {
    await fakePrisma.companyMember.delete({ where: { id: "member-b" } });
    const own = await resolveCentralLogin(db, SUBJECT);
    expect(await resolveCentralLogin(db, SUBJECT, { chosenOrganisationRef: ORG_C })).toEqual(own);
    expect(await resolveCentralLogin(db, SUBJECT, { chosenOrganisationRef: ORG_B })).toEqual(own);
    expect(own).toMatchObject({ allowed: true, companyId: "org-a", organisationRef: ORG_A });
  });

  it("several companies: only the chosen one that is theirs resolves, with that company's membership role", async () => {
    expect(await resolveCentralLogin(db, SUBJECT)).toEqual({ allowed: false, reason: "several_companies" });
    expect(await resolveCentralLogin(db, SUBJECT, { chosenOrganisationRef: ORG_B }))
      .toMatchObject({ allowed: true, userId: "learner-a", companyId: "org-b", organisationRef: ORG_B, memberRole: "MANAGER" });
    expect(await resolveCentralLogin(db, SUBJECT, { chosenOrganisationRef: ORG_C })).toEqual({ allowed: false, reason: "several_companies" });
  });

  it("does not override a refusal of the link itself", async () => {
    await fakePrisma.user.update({ where: { id: "learner-a" }, data: { isActive: false } });
    expect(await resolveCentralLogin(db, SUBJECT, { chosenOrganisationRef: ORG_B })).toEqual({ allowed: false, reason: "account_inactive" });
    expect(await resolveCentralLogin(db, "central-subject-unknown", { chosenOrganisationRef: ORG_B })).toEqual({ allowed: false, reason: "not_linked" });
  });
});

describe("Central company hand-back: token checks and settings", () => {
  it("verifies Central's reference token and returns only the subject and company", () => {
    const state = "state-0123456789abcdef";
    expect(verifyCentralCompanyChoice(signChoice({ state }), { secret: SECRET, issuer: CENTRAL_ORIGIN, state }))
      .toEqual({ subject: SUBJECT, organisationRef: ORG_B });
    // Within the allowed clock difference with Central, an expiry just passed still counts; beyond it, it does not.
    const now = Date.now();
    const justExpired = signChoice({ state, iat: Math.floor(now / 1000) - 310, exp: Math.floor(now / 1000) - 10 });
    expect(verifyCentralCompanyChoice(justExpired, { secret: SECRET, issuer: CENTRAL_ORIGIN, state, now })).not.toBeNull();
    expect(verifyCentralCompanyChoice(justExpired, { secret: SECRET, issuer: CENTRAL_ORIGIN, state, now: now + 60_000 })).toBeNull();
    // Unusable inputs never throw.
    for (const token of [undefined, 42, ["a", "b"], "", "a.b", "x".repeat(5000)]) {
      expect(verifyCentralCompanyChoice(token, { secret: SECRET, issuer: CENTRAL_ORIGIN, state })).toBeNull();
    }
    expect(verifyCentralCompanyChoice(signChoice({ state }), { secret: "", issuer: CENTRAL_ORIGIN, state })).toBeNull();
    expect(verifyCentralCompanyChoice(signChoice({ state: "short" }), { secret: SECRET, issuer: CENTRAL_ORIGIN, state: "short" })).toBeNull();
  });

  it("keeps the chosen company with the one-use sign-in state in Redis, and drops a malformed one", async () => {
    const stored = new Map<string, string>();
    const redis = {
      set: async (k: string, v: string) => (stored.has(k) ? null : (stored.set(k, v), "OK" as const)),
      getdel: async (k: string) => {
        const v = stored.get(k) ?? null;
        stored.delete(k);
        return v;
      },
    };
    const store = createRedisCentralStateStore(redis);
    const base = { nonce: "n", verifier: "v", bindingHash: "b", expiresAt: Date.now() + 60_000 };
    await store.save("one", { ...base, companyChoice: { subject: SUBJECT, organisationRef: ORG_B } }, 60_000);
    expect(await store.consume("one")).toEqual({ ...base, companyChoice: { subject: SUBJECT, organisationRef: ORG_B } });
    expect(await store.consume("one")).toBeNull();
    stored.set("central-sso:state:two", JSON.stringify({ ...base, companyChoice: { subject: 1 } }));
    expect(await store.consume("two")).toEqual(base);
  });

  it("is off by default, and a set TITAN_CENTRAL_HANDBACK_SECRET must be 64 lowercase hex characters", () => {
    expect(env.TITAN_CENTRAL_HANDBACK_SECRET).toBe("");
    expect(centralHandbackProblems("")).toEqual([]);
    expect(centralHandbackProblems(SECRET)).toEqual([]);
    expect(centralHandbackProblems(SECRET.toUpperCase())).not.toEqual([]);
    expect(centralHandbackProblems("abc")).not.toEqual([]);
    const parsed = envSchema.safeParse({ ...process.env, TITAN_CENTRAL_HANDBACK_SECRET: "not-hex" });
    expect(parsed.success).toBe(false);
    expect(envSchema.safeParse({ ...process.env, TITAN_CENTRAL_HANDBACK_SECRET: SECRET }).success).toBe(true);
  });

  it("refuses a router whose return address is not an exact https start address", () => {
    const oidc = { begin: async () => ({ authorizationUrl: "", expiresAt: 0 }), complete: async () => ({ subject: "", issuer: "", accessToken: "" }), endSessionUrl: async () => null };
    const build = (returnTo: string) => () => createCentralSsoRouter({
      db, oidc, afterLoginUrl: CLIENT_URL, checkAccess: accessCheck.fn, companyListUrl: COMPANY_LIST_URL, handback: { ...HANDBACK, returnTo },
    });
    expect(build("http://academy.test/auth/titan/academy/start")).toThrow(/hand-back/);
    expect(build("https://academy.test/auth/titan/academy/start?x=1")).toThrow(/hand-back/);
    expect(build("https://academy.test/elsewhere")).toThrow(/hand-back/);
    expect(build(RETURN_TO)).not.toThrow();
  });

  it("production wiring: returns to the app host's own start, and refuses to start with a malformed key", async () => {
    const enabled = {
      ...env, CENTRAL_SSO_ENABLED: true, CENTRAL_SSO_ISSUER: ISSUER, CENTRAL_SSO_CLIENT_ID: CLIENT_ID,
      CENTRAL_SSO_CLIENT_SECRET: CLIENT_SECRET, CENTRAL_SSO_JWKS_URI: JWKS_URI, CENTRAL_SSO_REDIRECT_URI: REDIRECT_URI,
      CENTRAL_LMS_AUDIENCE: "urn:test:product:lms", TITAN_CENTRAL_ORIGIN: CENTRAL_ORIGIN,
    } as typeof env;
    expect(() => mountCentralSso(express(), { ...enabled, TITAN_CENTRAL_HANDBACK_SECRET: "short" })).toThrow(/TITAN_CENTRAL_HANDBACK_SECRET/);
    expect(mountCentralSso(express(), { ...enabled, TITAN_CENTRAL_HANDBACK_SECRET: SECRET })).toBe(true);
    expect(mountCentralSso(express(), enabled)).toBe(true);
  });
});
