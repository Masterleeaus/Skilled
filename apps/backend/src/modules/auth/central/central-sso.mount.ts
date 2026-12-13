/**
 * Production wiring for Central SSO. app.ts loads this module only when CENTRAL_SSO_ENABLED=true, so with the
 * flag off no Central code, Redis state or JWKS client is created and the email/password login is unchanged.
 *
 * Mounted when enabled:
 *   GET  /auth/titan/academy/start, /auth/titan/academy/callback   sign-in through Logto, then Central's access check
 *   POST /api/auth/central/logout                                   ends the Skilled session, returns Logto's sign-out URL
 *   POST /api/titan/central/outbox                                  Central's signed session_revoked events (only when
 *                                                                   SKILLED_CENTRAL_OUTBOX_SECRET is set)
 *
 * With TITAN_CENTRAL_HANDBACK_SECRET set, the trip to Central's company list carries return_to and a state, and /start
 * accepts the company Central hands back (central-company-handback.ts). Empty: the company list is used as before.
 */
import type { Express } from "express";
import type { Env } from "../../../config/env";
import {
  centralHandbackProblems, centralPostLogoutRedirectUri, centralSsoProblems, exactHttpsOrigin, withCentralSettingAliases, CENTRAL_SSO_CALLBACK_PATH, CENTRAL_SSO_START_PATH,
} from "../../../config/central-sso";
import { parseOriginAllowlist } from "../../../middleware/origin-guard";
import { prisma } from "../../../config/prisma";
import { redis } from "../../../config/redis";
import { logger } from "../../../config/logger";
import { createCentralIdTokenVerifier } from "./central-id-token";
import { createCentralOidcClient } from "./central-oidc";
import { createRedisCentralStateStore } from "./central-state";
import { createCentralSignOutRouter, createCentralSsoRouter } from "./central-routes";
import { createCentralAccessCheck } from "./central-access-check";
import { CENTRAL_OUTBOX_PATH, createCentralOutboxRouter } from "./central-session-revocation";
import type { CentralHandbackSettings } from "./central-company-handback";

/** Central's company list: Central's own sign-in, which lists the person's companies (last choice first). */
export const CENTRAL_COMPANY_LIST_PATH = "/auth/central/start";

/** Returns true when mounted. Throws on invalid configuration, so the service refuses to start half-configured. */
export function mountCentralSso(app: Express, rawEnv: Env): boolean {
  if (!rawEnv.CENTRAL_SSO_ENABLED) return false;
  // Accept Central's lms.env names (TITAN_OIDC_*) as well as Skilled's own, as env.ts does.
  const env = withCentralSettingAliases(rawEnv);
  const settings = {
    enabled: true,
    issuer: env.CENTRAL_SSO_ISSUER,
    clientId: env.CENTRAL_SSO_CLIENT_ID,
    clientSecret: env.CENTRAL_SSO_CLIENT_SECRET,
    jwksUri: env.CENTRAL_SSO_JWKS_URI,
    redirectUri: env.CENTRAL_SSO_REDIRECT_URI,
    audience: env.CENTRAL_LMS_AUDIENCE,
    centralOrigin: env.TITAN_CENTRAL_ORIGIN,
    postLogoutRedirectUri: env.TITAN_OIDC_POST_LOGOUT_REDIRECT_URI,
    scopes: env.TITAN_OIDC_SCOPES,
  };
  const handbackSecret = env.TITAN_CENTRAL_HANDBACK_SECRET ?? "";
  const problems = [...centralSsoProblems(settings), ...centralHandbackProblems(handbackSecret)];
  if (problems.length > 0) throw new Error(`Central SSO is misconfigured: ${problems.join("; ")}`);

  const oidc = createCentralOidcClient({
    settings,
    store: createRedisCentralStateStore(redis),
    verifyIdToken: createCentralIdTokenVerifier({ issuer: settings.issuer, clientId: settings.clientId, jwksUri: settings.jwksUri }),
  });
  const centralOrigin = exactHttpsOrigin(settings.centralOrigin) as string;
  // return_to is this host's own sign-in start, on the origin of the registered callback (the app host).
  const handback: CentralHandbackSettings | undefined = handbackSecret === "" ? undefined : {
    secret: handbackSecret,
    issuer: centralOrigin,
    returnTo: new URL(CENTRAL_SSO_START_PATH, new URL(settings.redirectUri).origin).href,
  };
  const log = (event: string, fields: Record<string, string | number | boolean>) => logger.info(event, { component: "central-sso", ...fields });
  app.use(
    CENTRAL_SSO_START_PATH.slice(0, -"/start".length),
    createCentralSsoRouter({
      db: prisma,
      oidc,
      afterLoginUrl: env.CLIENT_URL,
      checkAccess: createCentralAccessCheck({ centralOrigin }),
      companyListUrl: `${centralOrigin}${CENTRAL_COMPANY_LIST_PATH}`,
      ...(handback ? { handback } : {}),
      logger: log,
    }),
  );
  app.use(
    "/api/auth/central",
    createCentralSignOutRouter({
      db: prisma,
      oidc,
      postLogoutRedirectUri: centralPostLogoutRedirectUri(settings) as string,
      allowedOrigins: parseOriginAllowlist(env.AUTH_ALLOWED_ORIGINS, env.CLIENT_URL),
      logger: log,
    }),
  );
  const outboxSecrets = [env.SKILLED_CENTRAL_OUTBOX_SECRET, env.SKILLED_CENTRAL_OUTBOX_SECRET_PREVIOUS].filter((value) => value !== "");
  if (env.SKILLED_CENTRAL_OUTBOX_SECRET !== "") {
    app.use(CENTRAL_OUTBOX_PATH, createCentralOutboxRouter({ db: prisma, secrets: outboxSecrets, logger: log }));
  }
  logger.info("Central SSO routes mounted", {
    callbackPath: CENTRAL_SSO_CALLBACK_PATH,
    sessionRevocation: env.SKILLED_CENTRAL_OUTBOX_SECRET !== "",
    companyHandback: handback !== undefined,
  });
  return true;
}
