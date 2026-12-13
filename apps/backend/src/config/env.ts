import { z } from "zod";
import dotenv from "dotenv";
import {
  centralHandbackProblems, centralIdentityProblems, centralSettingConflicts, centralSsoProblems, withCentralSettingAliases,
} from "./central-sso";

dotenv.config();

// Every environment uses the same minimums, including development. The development
// templates (apps/backend/.env.example) already meet them, so there is no dev exception.
export const JWT_SECRET_MIN_LENGTH = 32;

/**
 * True when the configuration describes a production-like deployment: an HTTPS frontend origin, or the dedicated
 * titan_academy database. Used to refuse startup when NODE_ENV was left unset.
 */
function looksLikeProduction(values: { CLIENT_URL: unknown; DATABASE_URL: unknown }): boolean {
  if (typeof values.CLIENT_URL === "string" && values.CLIENT_URL.startsWith("https://")) return true;
  if (typeof values.DATABASE_URL !== "string") return false;
  try {
    return decodeURIComponent(new URL(values.DATABASE_URL).pathname.slice(1)) === "titan_academy";
  } catch {
    return false;
  }
}

const envObjectSchema = z.object({
  // No default: an unset NODE_ENV would turn off every production check. See the superRefine below.
  NODE_ENV: z.enum(["development", "production", "test"]).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),
  HOST: z.string().default("127.0.0.1"),
  CLIENT_URL: z.string().url(),
  // Comma-separated origins allowed to send state-changing auth requests. Empty means the CLIENT_URL origin.
  AUTH_ALLOWED_ORIGINS: z.string().default(""),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  // Connection URL without credentials, for example redis://127.0.0.1:6379. The password goes in REDIS_PASSWORD.
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
  REDIS_PASSWORD: z.string().optional().default(""),

  JWT_ACCESS_SECRET: z.string().min(JWT_SECRET_MIN_LENGTH, `JWT_ACCESS_SECRET must be at least ${JWT_SECRET_MIN_LENGTH} characters`),
  JWT_REFRESH_SECRET: z.string().min(JWT_SECRET_MIN_LENGTH, `JWT_REFRESH_SECRET must be at least ${JWT_SECRET_MIN_LENGTH} characters`),
  JWT_ACCESS_EXPIRES: z.string().default("15m"),
  JWT_REFRESH_EXPIRES: z.string().default("30d"),

  MINIO_ENDPOINT: z.string().default("localhost"),
  MINIO_PORT: z.coerce.number().default(9000),
  MINIO_ACCESS_KEY: z.string().min(1),
  MINIO_SECRET_KEY: z.string().min(1),
  MINIO_BUCKET: z.string().default("lms-storage"),
  MINIO_USE_SSL: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  // Video upload admission control. A single maximum-size upload (500MB plus multipart framing) must always fit.
  VIDEO_UPLOAD_MAX_CONCURRENT_PER_USER: z.coerce.number().int().min(1).max(20).default(2),
  VIDEO_UPLOAD_MAX_INFLIGHT_BYTES: z.coerce
    .number()
    .int()
    .min(500 * 1024 * 1024 + 1024 * 1024, "Must hold at least one maximum-size video upload")
    .default(2 * 1024 * 1024 * 1024),

  // Assignment attachment admission control. One maximum submission (5 files of 20MB plus multipart allowance) must always fit.
  ASSIGNMENT_UPLOAD_MAX_CONCURRENT_PER_USER: z.coerce.number().int().min(1).max(20).default(2),
  ASSIGNMENT_UPLOAD_MAX_CONCURRENT_GLOBAL: z.coerce.number().int().min(1).max(200).default(8),
  ASSIGNMENT_UPLOAD_MAX_INFLIGHT_BYTES: z.coerce
    .number()
    .int()
    .min(101 * 1024 * 1024, "Must hold at least one maximum-size assignment submission")
    .default(512 * 1024 * 1024),

  // File logs under the logs/ folder rotate when they reach LOG_FILE_MAX_BYTES. LOG_FILE_MAX_FILES bounds the rotated copies kept per file.
  LOG_FILE_MAX_BYTES: z.coerce.number().int().min(64 * 1024).max(1024 * 1024 * 1024).default(10 * 1024 * 1024),
  LOG_FILE_MAX_FILES: z.coerce.number().int().min(1).max(100).default(5),

  // Global per-client-IP ceiling across every API request, on top of the per-route limiters. /api/health is exempt.
  API_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(24 * 60 * 60 * 1000).default(15 * 60 * 1000),
  API_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000_000).default(1000),

  SMTP_HOST: z.string().default("localhost"),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_FROM: z.string().default("Skilled <no-reply@skilled.local>"),
  SMTP_TLS_MODE: z.enum(["none", "starttls", "implicit"]).default("none"),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASSWORD: z.string().optional().default(""),

  // Root of the curriculum files read at runtime (courses/ and shared/). Empty means the repo's curriculum/ folder.
  CURRICULUM_DIR: z.string().optional().default(""),

  STRIPE_SECRET_KEY: z.string().optional().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(""),

  // Central SSO (Titan Central / Logto). OFF by default: the existing email/password login is the rollback path.
  CENTRAL_SSO_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),
  CENTRAL_SSO_ISSUER: z.string().optional().default(""),
  CENTRAL_SSO_CLIENT_ID: z.string().optional().default(""),
  CENTRAL_SSO_CLIENT_SECRET: z.string().optional().default(""),
  CENTRAL_SSO_JWKS_URI: z.string().optional().default(""),
  CENTRAL_SSO_REDIRECT_URI: z.string().optional().default(""),
  // LMS audience from the Central operator. Required when CENTRAL_SSO_ENABLED=true; also used by service calls.
  CENTRAL_LMS_AUDIENCE: z.string().optional().default(""),
  // Names written by Central's provisioning tool into lms.env (docs/SKILLED-CENTRAL-RUNTIME-CONFIG.md). The TITAN_OIDC_*
  // sign-in names fill the CENTRAL_SSO_* names above when those are empty (config/central-sso.ts CENTRAL_SETTING_ALIASES).
  TITAN_OIDC_ISSUER: z.string().optional().default(""),
  TITAN_OIDC_JWKS_URI: z.string().optional().default(""),
  TITAN_OIDC_CLIENT_ID: z.string().optional().default(""),
  TITAN_OIDC_CLIENT_SECRET: z.string().optional().default(""),
  TITAN_OIDC_REDIRECT_URI: z.string().optional().default(""),
  TITAN_OIDC_RESOURCE: z.string().optional().default(""),
  TITAN_OIDC_POST_LOGOUT_REDIRECT_URI: z.string().optional().default(""),
  TITAN_OIDC_SCOPES: z.string().optional().default(""),
  // Same value as TITAN_OIDC_RESOURCE in Central's file (urn:titan-central:app:lms).
  TITAN_OIDC_AUDIENCE: z.string().optional().default(""),
  // Central's API base; Central writes its origin here too.
  TITAN_CENTRAL_API_BASE: z.string().optional().default(""),
  // Identity values from Central's file. When set they must name Skilled (lms / academy).
  TITAN_PRODUCT_ID: z.string().optional().default(""),
  TITAN_SESSION_REVOCATION_APPLICATION_ID: z.string().optional().default(""),
  TITAN_LINK_ASSERTION_APPLICATION_ID: z.string().optional().default(""),
  // Central's name for the session revocation route secret; fills SKILLED_CENTRAL_OUTBOX_SECRET when that is empty.
  TITAN_SESSION_REVOCATION_SECRET: z.string().optional().default(""),
  // Central's origin: the access check (/v1/access/check) and Central's company list (/auth/central/start).
  TITAN_CENTRAL_ORIGIN: z.string().optional().default(""),
  // Key Central signs the company it hands back with, after its company list (64 hex characters, generated by Central's
  // provisioning tool). Empty: the hand-back is off and a person with several companies is sent to the list as before.
  TITAN_CENTRAL_HANDBACK_SECRET: z.string().optional().default(""),
  // Route secret for Central's signed session_revoked events (docs/EVENTS.md). Empty: the receiver is not mounted.
  // _PREVIOUS holds the old secret during a rotation, so both verify until Central has switched.
  SKILLED_CENTRAL_OUTBOX_SECRET: z.string().optional().default(""),
  SKILLED_CENTRAL_OUTBOX_SECRET_PREVIOUS: z.string().optional().default(""),
}).superRefine((values, context) => {
  if (values.NODE_ENV === undefined && looksLikeProduction(values)) {
    context.addIssue({
      code: "custom",
      path: ["NODE_ENV"],
      message: "NODE_ENV must be set explicitly for a production-like deployment. It is not defaulted, because development turns off the production checks",
    });
  }
  if (values.JWT_ACCESS_SECRET === values.JWT_REFRESH_SECRET) {
    context.addIssue({ code: "custom", path: ["JWT_REFRESH_SECRET"], message: "JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different" });
  }
  try {
    const redis = new URL(values.REDIS_URL);
    if (!["redis:", "rediss:"].includes(redis.protocol)) {
      context.addIssue({ code: "custom", path: ["REDIS_URL"], message: "REDIS_URL must use the redis:// or rediss:// scheme" });
    }
    if (redis.username !== "" || redis.password !== "") {
      context.addIssue({ code: "custom", path: ["REDIS_URL"], message: "REDIS_URL must not contain credentials; set REDIS_PASSWORD instead" });
    }
  } catch {
    context.addIssue({ code: "custom", path: ["REDIS_URL"], message: "Invalid Redis connection URL" });
  }
  for (const message of centralSettingConflicts(values)) {
    context.addIssue({ code: "custom", path: ["CENTRAL_SSO_ENABLED"], message });
  }
  const central = withCentralSettingAliases(values);
  for (const message of centralSsoProblems({
    enabled: central.CENTRAL_SSO_ENABLED,
    issuer: central.CENTRAL_SSO_ISSUER,
    clientId: central.CENTRAL_SSO_CLIENT_ID,
    clientSecret: central.CENTRAL_SSO_CLIENT_SECRET,
    jwksUri: central.CENTRAL_SSO_JWKS_URI,
    redirectUri: central.CENTRAL_SSO_REDIRECT_URI,
    audience: central.CENTRAL_LMS_AUDIENCE,
    centralOrigin: central.TITAN_CENTRAL_ORIGIN,
    postLogoutRedirectUri: central.TITAN_OIDC_POST_LOGOUT_REDIRECT_URI,
    scopes: central.TITAN_OIDC_SCOPES,
  })) {
    context.addIssue({ code: "custom", path: ["CENTRAL_SSO_ENABLED"], message });
  }
  for (const message of centralIdentityProblems(values)) {
    context.addIssue({ code: "custom", path: ["CENTRAL_SSO_ENABLED"], message });
  }
  for (const message of centralHandbackProblems(values.TITAN_CENTRAL_HANDBACK_SECRET)) {
    context.addIssue({ code: "custom", path: ["TITAN_CENTRAL_HANDBACK_SECRET"], message });
  }
  for (const name of ["SKILLED_CENTRAL_OUTBOX_SECRET", "SKILLED_CENTRAL_OUTBOX_SECRET_PREVIOUS"] as const) {
    const secret = central[name];
    if (secret !== "" && (secret.length < 32 || secret.length > 512)) {
      context.addIssue({ code: "custom", path: [name], message: `${name} must be 32 to 512 characters` });
    }
  }
  if (values.NODE_ENV === "production") {
    // Academy must never silently attach to either existing Titan database.
    try {
      const db = new URL(values.DATABASE_URL);
      if (!["postgresql:", "postgres:"].includes(db.protocol) ||
          decodeURIComponent(db.pathname.slice(1)) !== "titan_academy" ||
          decodeURIComponent(db.username) !== "titan_academy") {
        context.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "Production requires the dedicated titan_academy database and role" });
      }
    } catch {
      context.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "Invalid PostgreSQL connection URL" });
    }
    if (!values.CLIENT_URL.startsWith("https://")) {
      context.addIssue({ code: "custom", path: ["CLIENT_URL"], message: "Production frontend must use HTTPS" });
    }
    // Checkout is always on in production, so Stripe must be fully configured. Partial or absent config fails startup.
    if (!values.STRIPE_SECRET_KEY.trim()) {
      context.addIssue({ code: "custom", path: ["STRIPE_SECRET_KEY"], message: "Production checkout requires STRIPE_SECRET_KEY" });
    }
    if (!values.STRIPE_WEBHOOK_SECRET.trim()) {
      context.addIssue({ code: "custom", path: ["STRIPE_WEBHOOK_SECRET"], message: "Production checkout requires STRIPE_WEBHOOK_SECRET" });
    }
  }
  if (!!values.SMTP_USER !== !!values.SMTP_PASSWORD) {
    context.addIssue({ code: "custom", path: ["SMTP_PASSWORD"], message: "SMTP_USER and SMTP_PASSWORD must be supplied together" });
  }
  // Object storage carries uploads and private video. Production must reach it over TLS; there is no exception.
  if (values.NODE_ENV === "production" && !values.MINIO_USE_SSL) {
    context.addIssue({ code: "custom", path: ["MINIO_USE_SSL"], message: "Production object storage must use TLS: set MINIO_USE_SSL=true" });
  }
  if (values.NODE_ENV === "production" && values.SMTP_TLS_MODE === "none") {
    context.addIssue({ code: "custom", path: ["SMTP_TLS_MODE"], message: "Production SMTP must use STARTTLS or implicit TLS" });
  }
  if (values.SMTP_TLS_MODE === "implicit" && values.SMTP_PORT !== 465) {
    context.addIssue({ code: "custom", path: ["SMTP_PORT"], message: "Implicit TLS should use port 465" });
  }
});

// An unset NODE_ENV that did not look like production runs as development, as before. Say so at startup.
// Central's TITAN_OIDC_* names fill empty CENTRAL_SSO_* names, so the rest of the service reads one set of names.
export const envSchema = envObjectSchema.transform((values) => ({
  ...withCentralSettingAliases(values),
  NODE_ENV: values.NODE_ENV ?? ("development" as const),
}));

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment variables:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

if (process.env.NODE_ENV === undefined) {
  console.warn("⚠️ NODE_ENV is not set; running as development. Set NODE_ENV=production for a production deployment.");
}

export const env = parsed.data;
export type Env = typeof env;
