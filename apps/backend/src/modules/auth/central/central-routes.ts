/**
 * Central SSO browser routes: GET /auth/titan/academy/start and GET /auth/titan/academy/callback, and the sign-out
 * route POST /api/auth/central/logout (createCentralSignOutRouter).
 *
 * After the ID token verifies and the subject resolves to one linked Skilled account, the callback asks Central's
 * access check whether this person may open Skilled for that company (membership, plan entitlement, role, link). Any
 * answer but "allowed" refuses the sign-in. A person whose account belongs to several Central companies is sent to
 * Central's company list instead of Skilled choosing one.
 *
 * Company hand-back (on only when TITAN_CENTRAL_HANDBACK_SECRET is set; central-company-handback.ts): the trip to the
 * company list carries return_to (this host's /auth/titan/academy/start) and a random state kept in a short-lived
 * cookie. Central comes back to /start with central_company=<signed token>. A token that verifies is kept with this
 * sign-in's one-use OIDC state; at the callback it is used only when its subject is the ID token's subject and the
 * company is one of this person's own Skilled companies, and Central's access check still decides. Any other token is
 * ignored and the sign-in runs exactly as without one.
 *
 * On success the callback creates an ordinary Skilled refresh session (same table, same cookie, same rotation and
 * logout as email/password login) and redirects to the frontend. The frontend's existing mount-time
 * POST /auth/refresh turns that cookie into an access token. No token is placed in a URL.
 *
 * Mounted only when CENTRAL_SSO_ENABLED=true (see central-sso.mount.ts).
 */
import { randomBytes } from "node:crypto";
import { Router } from "express";
import { cookieOptions } from "../../../utils/cookie-options";
import rateLimit from "express-rate-limit";
import { CENTRAL_SSO_CALLBACK_PATH } from "../../../config/central-sso";
import type { CentralDb } from "./central-link";
import { resolveCentralLogin } from "./central-link";
import type { CentralOidcClient } from "./central-oidc";
import type { CentralAccessCheck } from "./central-access-check";
import { generateRefreshToken, hashToken, refreshExpiryDate } from "../token.utils";
import { createOriginGuard } from "../../../middleware/origin-guard";
import { CentralAuthError } from "./central-errors";
import {
  CENTRAL_HANDBACK_PARAM, HANDBACK_STATE_COOKIE, HANDBACK_STATE_TTL_MS, companyListWithHandback, newHandbackState,
  verifyCentralCompanyChoice, type CentralCompanyChoice, type CentralHandbackSettings,
} from "./central-company-handback";

/** Same name as the email/password login cookie, so one session model serves both paths. */
export const SESSION_COOKIE = "refreshToken";
/** Matches the cookie path the existing login sets for /api/auth/login, so /api/auth/refresh and /logout receive it. */
export const SESSION_COOKIE_PATH = "/api/auth";
export const BINDING_COOKIE = "titan_central_sso_binding";
/** Set while a person is on their way to Central's company list, so a second ambiguous sign-in stops instead of looping. */
export const COMPANY_LIST_COOKIE = "titan_academy_company_list";
const COMPANY_LIST_COOKIE_PATH = "/auth/titan/academy";
const COMPANY_LIST_TTL_MS = 600_000;
const BINDING_TTL_MS = 300_000;
const CALLBACK_PARAMS = new Set(["state", "code", "error", "error_description"]);

export interface CentralRouterDeps {
  db: CentralDb;
  oidc: CentralOidcClient;
  /** Where the browser lands after a successful sign-in. */
  afterLoginUrl: string;
  /** Central's access check (central-access-check.ts). Required: no Central sign-in opens a session without it. */
  checkAccess: CentralAccessCheck;
  /** Central's company list: {TITAN_CENTRAL_ORIGIN}/auth/central/start. */
  companyListUrl: string;
  /** Central's company hand-back. Absent: the company list is sent no return address and no token is read. */
  handback?: CentralHandbackSettings;
  /** For tests. */
  clock?: () => number;
  logger?: (event: string, fields: Record<string, string | number | boolean>) => void;
}

// Always Secure: Central SSO only runs over HTTPS. Lax is required so the binding survives the IdP redirect back.
const bindingCookie = (maxAge?: number) =>
  cookieOptions({ secure: true, sameSite: "lax", path: CENTRAL_SSO_CALLBACK_PATH, maxAgeMs: maxAge });

const companyListCookie = (maxAge?: number) =>
  cookieOptions({ secure: true, sameSite: "lax", path: COMPANY_LIST_COOKIE_PATH, maxAgeMs: maxAge });

// The hand-back nonce is read only by /start, which shares the company list guard's path.
const handbackCookie = (maxAge?: number) =>
  cookieOptions({ secure: true, sameSite: "lax", path: COMPANY_LIST_COOKIE_PATH, maxAgeMs: maxAge });

export function createCentralSsoRouter({
  db, oidc, afterLoginUrl, checkAccess, companyListUrl, handback, clock = Date.now, logger = () => {},
}: CentralRouterDeps): Router {
  if (typeof checkAccess !== "function") throw new TypeError("Central access check required");
  let companyList: URL;
  try {
    companyList = new URL(companyListUrl);
  } catch {
    throw new TypeError("Central company list URL required");
  }
  if (companyList.protocol !== "https:" || companyList.username || companyList.password || companyList.search || companyList.hash) {
    throw new TypeError("Central company list URL must be an exact https URL");
  }
  if (handback !== undefined) {
    let returnTo: URL | null;
    try {
      returnTo = new URL(handback.returnTo);
    } catch {
      returnTo = null;
    }
    if (!returnTo || returnTo.protocol !== "https:" || returnTo.href !== handback.returnTo || returnTo.search || returnTo.hash ||
        !returnTo.pathname.endsWith("/start") || typeof handback.secret !== "string" || typeof handback.issuer !== "string") {
      throw new TypeError("Central hand-back settings must name an exact https return address");
    }
  }
  const router = Router();
  // One sign-in uses two requests (start and callback), so the budget is per IP for both together.
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many attempts, please try again later", errors: [] },
  });

  router.get("/start", limiter, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let companyChoice: CentralCompanyChoice | null = null;
    const handedBack = (req.query as Record<string, unknown>)[CENTRAL_HANDBACK_PARAM];
    if (handback && handedBack !== undefined) {
      // One use: the nonce cookie goes whether or not the token verifies.
      res.clearCookie(HANDBACK_STATE_COOKIE, handbackCookie());
      companyChoice = verifyCentralCompanyChoice(handedBack, {
        secret: handback.secret, issuer: handback.issuer, state: req.cookies?.[HANDBACK_STATE_COOKIE], now: clock(),
      });
      logger("central_company_handback", { outcome: companyChoice ? "accepted" : "refused" });
    }
    try {
      // The binding is random per browser and is never accepted from a query string or body.
      const binding = randomBytes(32).toString("base64url");
      const { authorizationUrl } = companyChoice ? await oidc.begin(binding, { companyChoice }) : await oidc.begin(binding);
      res.cookie(BINDING_COOKIE, binding, bindingCookie(BINDING_TTL_MS));
      res.redirect(302, authorizationUrl);
    } catch (error) {
      logger("central_login_begin_failed", { reason: error instanceof CentralAuthError ? error.reason : "unexpected_error" });
      res.status(503).json({ error: "login_unavailable" });
    }
  });

  router.get("/callback", limiter, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const fail = (status: number, error: string) => {
      res.clearCookie(BINDING_COOKIE, bindingCookie());
      res.status(status).json({ error });
    };
    const query = req.query as Record<string, unknown>;
    const keys = Object.keys(query);
    if (keys.some((key) => !CALLBACK_PARAMS.has(key) || typeof query[key] !== "string")) {
      logger("central_login_rejected", { reason: "invalid_callback" });
      return fail(400, "invalid_callback");
    }
    if (query.error !== undefined) {
      logger("central_login_rejected", { reason: "identity_provider_rejected" });
      return fail(401, "identity_provider_rejected");
    }
    const binding = req.cookies?.[BINDING_COOKIE];
    if (typeof binding !== "string" || typeof query.state !== "string" || typeof query.code !== "string") {
      logger("central_login_rejected", { reason: "invalid_callback" });
      return fail(400, "invalid_callback");
    }

    let verified: { subject: string; accessToken: string; companyChoice?: CentralCompanyChoice };
    try {
      verified = await oidc.complete({ state: query.state, code: query.code, browserBinding: binding });
    } catch (error) {
      logger("central_login_failed", { reason: error instanceof CentralAuthError ? error.reason : "unexpected_error" });
      return fail(401, "login_failed");
    }

    // A handed-back company counts only for the person Central signed in here.
    const choice = verified.companyChoice;
    const chosenOrganisationRef = choice && choice.subject === verified.subject ? choice.organisationRef : undefined;
    if (choice && !chosenOrganisationRef) logger("central_company_choice_ignored", { reason: "subject_mismatch" });

    let resolution: Awaited<ReturnType<typeof resolveCentralLogin>>;
    try {
      resolution = chosenOrganisationRef
        ? await resolveCentralLogin(db, verified.subject, { chosenOrganisationRef })
        : await resolveCentralLogin(db, verified.subject);
    } catch {
      logger("central_login_failed", { reason: "resolution_unavailable" });
      return fail(503, "login_unavailable");
    }
    if (chosenOrganisationRef) {
      const used = resolution.allowed && resolution.organisationRef === chosenOrganisationRef;
      if (!used) logger("central_company_choice_ignored", { reason: "not_used" });
    }
    if (!resolution.allowed && resolution.reason === "several_companies") {
      // Skilled does not choose: the person picks a company in Central's list (last choice shown first).
      const looping = req.cookies?.[COMPANY_LIST_COOKIE] === "1";
      logger("central_login_company_choice", { outcome: looping ? "stopped" : "sent_to_central" });
      try {
        await db.academyIntegrationAudit.create({
          data: { service: "titan-central", outcome: "CENTRAL_LOGIN_COMPANY_CHOICE_REQUIRED", externalUserRef: verified.subject },
        });
      } catch {
        // The redirect stands even when its audit row cannot be written.
      }
      res.clearCookie(BINDING_COOKIE, bindingCookie());
      if (looping) {
        // Second ambiguous sign-in within minutes: Central has not passed a company back. Stop rather than loop.
        res.clearCookie(COMPANY_LIST_COOKIE, companyListCookie());
        return res.status(409).json({ error: "company_choice_required", companyList: companyList.href });
      }
      res.cookie(COMPANY_LIST_COOKIE, "1", companyListCookie(COMPANY_LIST_TTL_MS));
      if (!handback) return res.redirect(303, companyList.href);
      // Central sends the person back to this host's /start with the chosen company, bound to this nonce.
      const nonce = newHandbackState();
      res.cookie(HANDBACK_STATE_COOKIE, nonce, handbackCookie(HANDBACK_STATE_TTL_MS));
      return res.redirect(303, companyListWithHandback(companyList.href, handback, nonce));
    }
    if (!resolution.allowed) {
      // Denied decisions are audited with the verified subject only. No Skilled account is revealed to the browser.
      logger("central_login_denied", { reason: resolution.reason });
      try {
        await db.academyIntegrationAudit.create({
          data: { service: "titan-central", outcome: `CENTRAL_LOGIN_DENIED_${resolution.reason.toUpperCase()}`, externalUserRef: verified.subject },
        });
      } catch {
        // The denial stands even when its audit row cannot be written.
      }
      return fail(403, "account_not_authorised");
    }

    // Central decides whether this person may open Skilled for this company now: membership, plan, role and link.
    const access = await checkAccess({ accessToken: verified.accessToken, organisationId: resolution.organisationRef })
      .catch(() => ({ outcome: "unavailable" as const }));
    if (access.outcome !== "allowed") {
      logger("central_access_refused", { outcome: access.outcome, ...(access.outcome === "denied" ? { reason: access.reason } : {}) });
      if (access.outcome === "denied") {
        try {
          await db.academyIntegrationAudit.create({
            data: {
              service: "titan-central",
              outcome: `CENTRAL_LOGIN_DENIED_CENTRAL_${access.reason.toUpperCase()}`,
              companyRef: resolution.organisationRef,
              externalUserRef: verified.subject,
            },
          });
        } catch {
          // The refusal stands even when its audit row cannot be written.
        }
        return fail(403, "account_not_authorised");
      }
      if (access.outcome === "sign_in_again") return fail(401, "login_failed");
      return fail(503, "login_unavailable");
    }

    const expiresAt = refreshExpiryDate();
    const { raw, hash } = generateRefreshToken();
    await db.refreshToken.create({
      data: { userId: resolution.userId, tokenHash: hash, deviceInfo: req.headers["user-agent"] ?? "unknown", expiresAt },
    });
    await db.academyIntegrationAudit.create({
      data: { service: "titan-central", outcome: "CENTRAL_LOGIN_SUCCEEDED", companyRef: resolution.organisationRef, externalUserRef: verified.subject },
    });
    logger("central_login_succeeded", { outcome: "allow" });

    res.clearCookie(BINDING_COOKIE, bindingCookie());
    res.clearCookie(COMPANY_LIST_COOKIE, companyListCookie());
    res.cookie(SESSION_COOKIE, raw, cookieOptions({
      secure: true,
      sameSite: "lax",
      path: SESSION_COOKIE_PATH,
      maxAgeMs: Math.max(0, expiresAt.getTime() - Date.now()),
    }));
    res.redirect(303, afterLoginUrl);
  });

  return router;
}


export interface CentralSignOutDeps {
  db: Pick<CentralDb, "refreshToken">;
  oidc: Pick<CentralOidcClient, "endSessionUrl">;
  /** Registered post-logout landing (TITAN_OIDC_POST_LOGOUT_REDIRECT_URI, normally https://app.skilledat.work/). */
  postLogoutRedirectUri: string;
  /** Same allowlist as /api/auth (AUTH_ALLOWED_ORIGINS, or the CLIENT_URL origin). */
  allowedOrigins: readonly string[];
  logger?: CentralRouterDeps["logger"];
}

/**
 * POST /api/auth/central/logout. Ends this browser's Skilled session (the whole refresh-token family, as a replay
 * would) and clears the cookie, then answers with the provider's sign-out URL so the frontend can end the single
 * sign-on session too (Central docs/CONNECT_YOUR_APPS.md, "Sign out"). Mounted under /api/auth so the refresh cookie,
 * whose path is /api/auth, reaches it. Same cross-origin guard as the other /api/auth routes.
 */
export function createCentralSignOutRouter({ db, oidc, postLogoutRedirectUri, allowedOrigins, logger = () => {} }: CentralSignOutDeps): Router {
  const router = Router();
  router.use(createOriginGuard(allowedOrigins));
  router.post("/logout", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const raw = req.cookies?.[SESSION_COOKIE];
    try {
      if (typeof raw === "string" && raw.length > 0 && raw.length <= 512) {
        const stored = await db.refreshToken.findFirst({ where: { tokenHash: hashToken(raw) }, select: { familyId: true } });
        if (stored) await db.refreshToken.updateMany({ where: { familyId: stored.familyId, isRevoked: false }, data: { isRevoked: true } });
      }
    } catch {
      logger("central_logout_failed", { reason: "session_store_unavailable" });
      return res.status(503).json({ success: false, message: "Sign-out unavailable, please try again", errors: [] });
    }
    res.clearCookie(SESSION_COOKIE, cookieOptions({ secure: true, sameSite: "lax", path: SESSION_COOKIE_PATH }));
    // Local sign-out is done. If the provider cannot be reached, land on the post-logout page anyway.
    const signOutUrl = await oidc.endSessionUrl(postLogoutRedirectUri).catch(() => null);
    logger("central_logout", { provider: signOutUrl !== null });
    return res.status(200).json({ success: true, message: "Signed out", data: { signOutUrl: signOutUrl ?? postLogoutRedirectUri } });
  });
  return router;
}
