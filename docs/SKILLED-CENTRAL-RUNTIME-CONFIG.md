# Skilled (SkilledAt.Work) to Titan Central: domain and runtime configuration

Status: the hosts are decided. Skilled runs at `https://app.skilledat.work` (Central product id `lms`, legacy
application id `academy`). Central is `https://titanzero.pro`; Logto, Central's sign-in provider, is
`https://auth.titanzero.io` (issuer `https://auth.titanzero.io/oidc`). The old `lms.titanzero.io` and
`academy.titanzero.io` hosts are no longer used.

Central references: `docs/CONNECT_YOUR_APPS.md`, `docs/LINKING.md`, `docs/EVENTS.md`, `deploy/lms.env.example` and
`tools/logto-provision` (which writes `lms.env`). The example file here is `deploy/central/runtime.env.example`: real
public hosts, placeholders for every id and secret.

## Where the values come from

| Value | Source |
| --- | --- |
| Logto client id and secret, service client id and secret | Created by Central's provisioning tool in Logto; written to `lms.env` on the server. |
| Session revocation secret | Generated on the server by the same tool (64 hex); the same value goes to Central's outbox worker as `TITAN_OUTBOX_SECRET_SESSION_REVOKED_LMS`. |
| Link signing key | Generated on Skilled's server. Only the public key goes to Central. |
| Mapping of Skilled companies to Central companies | `Company.externalRef` holds the Central company UUID. Written by an operator command, never by a browser request. |

## Runtime configuration (mounted Central sign-in, `modules/auth/central/`)

| Name | Rule |
| --- | --- |
| `CENTRAL_SSO_ENABLED` | `true` mounts Central sign-in. Off by default. The service refuses to start when it is on and a setting below is missing or invalid. |
| `TITAN_PRODUCT_ID` | Must be `lms` when set. |
| `TITAN_CENTRAL_ORIGIN` | Exact https origin of Central. Used for the access check (`/v1/access/check`) and the company list (`/auth/central/start`). |
| `TITAN_CENTRAL_API_BASE` | Central's API base; same value as `TITAN_CENTRAL_ORIGIN` (fills it when that is empty; both set must match). |
| `TITAN_OIDC_ISSUER` | Logto issuer, `https://auth.titanzero.io/oidc`. Discovery is read under it. |
| `TITAN_OIDC_JWKS_URI` | Logto keys; must be on the issuer's origin. |
| `TITAN_OIDC_AUDIENCE` | Same value as `TITAN_OIDC_RESOURCE`. |
| `TITAN_OIDC_CLIENT_ID` | Logto client id for Skilled. |
| `TITAN_OIDC_CLIENT_SECRET` | Logto client secret. Server only. |
| `TITAN_OIDC_REDIRECT_URI` | `https://app.skilledat.work/auth/titan/academy/callback`. |
| `TITAN_OIDC_POST_LOGOUT_REDIRECT_URI` | `https://app.skilledat.work/`. Must be on the redirect URI's origin. Empty: that origin plus `/`. |
| `TITAN_OIDC_RESOURCE` | `urn:titan-central:app:lms`. Sent to Logto as `resource`, so the access token is for Central's access check. |
| `TITAN_OIDC_SCOPES` | Default `openid profile email`. Must include `openid`. |
| `TITAN_SERVICE_TOKEN_URL` | Written by Central for reference; Skilled discovers the same endpoint from the issuer. |
| `TITAN_SERVICE_CLIENT_ID`, `TITAN_SERVICE_CLIENT_SECRET`, `TITAN_SERVICE_RESOURCE` | Server-to-server calls to Central (`central-service-client.ts`), resource `urn:titan-central:product:lms`. |
| `TITAN_SESSION_REVOCATION_APPLICATION_ID` | Must be `academy` when set. |
| `TITAN_SESSION_REVOCATION_SECRET` | Route secret for Central's signed `session_revoked` events. Set: `POST /api/titan/central/outbox` is mounted. 32 to 512 characters. |
| `SKILLED_CENTRAL_OUTBOX_SECRET_PREVIOUS` | Old secret during a rotation. Empty otherwise. |
| `TITAN_CENTRAL_HANDBACK_SECRET` | Company hand-back key (64 lowercase hex characters, used as 32 bytes; Central's `central.env` holds the same value as `TITAN_CENTRAL_HANDBACK_SECRET_LMS`). Set: a person with several companies is sent to Central's company list with `return_to=https://app.skilledat.work/auth/titan/academy/start` and a state, and `/start` accepts the signed `central_company` Central sends back. Empty: off, as before. |
| `TITAN_LINK_ASSERTION_APPLICATION_ID` | Must be `academy` when set. |
| `SKILLED_CENTRAL_LINK_SIGNING_KEY` | `central-link-assertion.ts`. Base64 of the Ed25519 PKCS#8 DER private key that signs account-link assertions (Central writes the key file path as `TITAN_LINK_ASSERTION_PRIVATE_KEY_FILE`). Server only. Never committed. |
| `SKILLED_CENTRAL_LINK_SIGNING_KID` | Key identifier placed in the assertion header; must match the public key registered with Central. |

Older names `CENTRAL_SSO_ISSUER`, `CENTRAL_SSO_JWKS_URI`, `CENTRAL_SSO_CLIENT_ID`, `CENTRAL_SSO_CLIENT_SECRET`,
`CENTRAL_SSO_REDIRECT_URI`, `CENTRAL_LMS_AUDIENCE` and `SKILLED_CENTRAL_OUTBOX_SECRET` still work. The `TITAN_*` names
fill them when they are empty; when both are set and differ the service refuses to start and names the pair, never
the values (`config/central-sso.ts`, `CENTRAL_SETTING_ALIASES`).

## Not mounted

A second, older runtime reads `SKILLED_CENTRAL_OIDC_ENABLED`, `SKILLED_CENTRAL_OIDC_ISSUER`,
`SKILLED_CENTRAL_OIDC_CLIENT_ID`, `SKILLED_CENTRAL_OIDC_CLIENT_SECRET`, `SKILLED_CENTRAL_OIDC_REDIRECT_URI` and
`SKILLED_CENTRAL_OIDC_STATE_KEY` (`central-oidc-config.ts`). It is not mounted and stays off
(`SKILLED_CENTRAL_OIDC_ENABLED=false`). The decision client names `TITAN_SKILLED_DECISION_BEARER` and
`TITAN_SKILLED_DECISION_ENDPOINT` (`central-decision-transport.ts`) are not needed for Central sign-in.
`SKILLED_CENTRAL_SESSION_PG_TEST` is for the test suite only, against a disposable database.

## Proxy

On `app.skilledat.work` the reverse proxy sends `/auth/titan/academy/*` and `/api/*` (including
`/api/auth/central/logout` and `/api/titan/central/outbox`) to the backend, and everything else to the web app.

## Checks

`src/tests/central-runtime-config-docs.test.ts` fails when the example file names a key that the code does not read
(apart from the reference-only `TITAN_SERVICE_TOKEN_URL`), when a secret or id is not a placeholder, when a host is
not one of the decided hosts, or when a key is missing from this document. `src/tests/central-connection.test.ts`
checks that every name Central's tool writes is in the example file.
