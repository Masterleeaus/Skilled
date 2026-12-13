# Central SSO adapter (Skilled / Titan Academy side)

Issue #71. Skilled can accept a Titan Central (Logto) sign-in and open a Skilled-local session for an
existing, linked account. This is source-complete and tested against fakes. It is **not** a live cutover.

## Status

- Feature flag `CENTRAL_SSO_ENABLED` is **OFF by default**. With the flag off, no Central code is mounted or
  reachable, and the email/password login is unchanged (covered by `src/tests/central-sso-flow.test.ts`).
- The existing email/password login stays available and is the rollback path.
- No live Logto, Titan Central database or three-app journey was exercised from this repository. See
  "Verified and unverified" below.

## Connection to Central (current contracts)

Checked against Central's `docs/CONNECT_YOUR_APPS.md`, `docs/LINKING.md`, `docs/EVENTS.md`,
`deploy/logto-applications.json`, `tools/logto-provision` and `apps/control-api` (access check route).

| What | Skilled side |
|---|---|
| Host | `https://app.skilledat.work`. Redirect `https://app.skilledat.work/auth/titan/academy/callback`; after logout `https://app.skilledat.work/`. |
| Settings | The `lms.env` file Central's provisioning tool writes (`TITAN_OIDC_*`, `TITAN_CENTRAL_ORIGIN`, `TITAN_SERVICE_*`, `TITAN_SESSION_REVOCATION_*`) is read as is. Older `CENTRAL_SSO_*` names still work. See `deploy/central/runtime.env.example`. |
| Provider | Logto, issuer `https://auth.titanzero.io/oidc`. Skilled sends `resource=urn:titan-central:app:lms` on the authorization and token requests, so the access token is for Central's access check. |
| Plans and entitlements | At every sign-in, before a session opens, Skilled calls `GET {TITAN_CENTRAL_ORIGIN}/v1/access/check?organisation_id=<company UUID>&application=academy&action=session:open` with the person's access token. Only an exact 200 `{"allowed":true}` opens a session. A refusal (for example `entitlement_missing` when the company has no active `skilled_course` plan) gives `403 account_not_authorised` and audit `CENTRAL_LOGIN_DENIED_CENTRAL_<REASON>`; 401 gives `login_failed`; 429, 503 or no answer gives `503 login_unavailable`. Skilled never decides locally instead. |
| Several companies | When the person's Skilled account belongs to more than one company mapped to Central, Skilled sends the browser to Central's company list (`{TITAN_CENTRAL_ORIGIN}/auth/central/start`, which remembers the last choice) and does not guess. A second ambiguous sign-in within 10 minutes answers `409 company_choice_required` with the list URL, so the browser is never looped. |
| Company hand-back | With `TITAN_CENTRAL_HANDBACK_SECRET` set (Central docs/CONNECT_YOUR_APPS.md, "Coming back from Central's company list"), the trip to the list carries `return_to=<app origin>/auth/titan/academy/start` and a random `state`, kept in an `HttpOnly; Secure; SameSite=Lax` cookie for 10 minutes. Central comes back to `/start?central_company=<token>`. Skilled accepts the token only when its HS256 signature checks (constant time) and `iss` is `TITAN_CENTRAL_ORIGIN`, `aud` is `lms`, `purpose` is `company_choice`, `exp` has not passed (30 seconds of clock difference allowed) and `state` equals the cookie. The choice is kept with that sign-in's one-use state. At the callback it counts only when its `sub` is the ID token's `sub` and the company is one of the person's own Skilled companies (a company mapped to that Central organisation where the linked account is a member); Central's access check is then asked for that company. Any other token is ignored and the sign-in runs as without one. |
| Session revocation | `POST /api/titan/central/outbox` accepts Central's signed `session_revoked` events (docs/EVENTS.md envelope, HMAC-SHA256 over canonical JSON, route secret `TITAN_SESSION_REVOCATION_SECRET`). It ends every session family of the linked account that started before the event, in that company only. Repeats answer 200. |
| Sign-out | `POST /api/auth/central/logout` (same origin guard as `/api/auth`) ends the Skilled session family and answers `signOutUrl`: Logto's end-session URL with `post_logout_redirect_uri=https://app.skilledat.work/`. |

`Company.externalRef` must hold the Central company UUID; a company with any other reference is refused at sign-in
(`organisation_not_mapped`) without calling Central.

## How it fits together

| Piece | Location (under `apps/backend/src`) | Role |
|---|---|---|
| Settings and validation | `config/central-sso.ts`, `config/env.ts` | Flag and required settings. Refuses to start when enabled and incomplete. |
| ID token verification | `modules/auth/central/central-id-token.ts` | RS256 only, fixed issuer and audience, JWKS from config. |
| Authorization Code + PKCE | `modules/auth/central/central-oidc.ts` | Per-login state, nonce and S256 verifier. One-use state. Token exchange with client credentials. |
| One-use state store | `modules/auth/central/central-state.ts` | Redis `SET NX PX` and `GETDEL`. In-memory double for tests only. |
| Identity link and resolution | `modules/auth/central/central-link.ts` | Verified link between a Central subject and a Skilled account. |
| Browser routes | `modules/auth/central/central-routes.ts` | `GET /auth/titan/academy/start`, `GET /auth/titan/academy/callback`, `POST /api/auth/central/logout`. |
| Access check | `modules/auth/central/central-access-check.ts` | Central's `/v1/access/check` for `academy` / `session:open`. |
| Session revocation | `modules/auth/central/central-session-revocation.ts` | Signed `session_revoked` receiver at `/api/titan/central/outbox`. |
| Mount | `modules/auth/central/central-sso.mount.ts`, called from `app.ts` | Mounts only when the flag is on. |

### Mapping model (no migration)

The verified mapping uses the existing `AcademyExternalIdentity` model (`academy_external_identities`) and `Company.externalRef` (`academy_companies`):

- `service` = `titan-central`
- `externalUserRef` = the Logto `sub` of the individual
- `userId` = the Skilled `users.id` of the learner, assessor, manager or owner
- `companyId` = the Skilled company whose `externalRef` is the verified Central organisation reference

The table is unique on `(service, externalUserRef)`, so one Central subject links to one Skilled account
in one organisation. Unlink deletes the row. Relink creates a new row.

No migration was added. The existing model already expresses the mapping, so the drift check was not run
(`prisma validate` passes with the unchanged schema).

Login never grants a role. It resolves the subject and then Skilled's own checks apply: `User.role` is read
from the database on every authenticated request, and `CompanyMember.role` is read at each use.

## Login flow

1. `GET /auth/titan/academy/start` creates a random binding, stores `{nonce, verifier, bindingHash}` under the
   SHA-256 digest of a random `state` with a 5 minute TTL, sets the binding cookie, and redirects (302) to the
   Central authorize endpoint with `response_type=code`, `scope=openid profile email`, `code_challenge_method=S256`.
2. Central redirects to `GET /auth/titan/academy/callback?state=…&code=…`.
3. The callback accepts only `state`, `code`, `error` and `error_description`, each once. It requires the binding
   cookie. It consumes the state atomically (one use) and checks expiry and the binding hash. It makes no network
   call before that.
4. Token exchange: `POST {issuer}/oidc/token` with HTTP Basic client credentials, `redirect_uri` and `code_verifier`.
5. The ID token is verified (signature from JWKS, `iss`, `aud`, `azp`, `iat`, `exp`, `nbf`, `sub`, and `nonce` equal
   to the stored nonce).
6. `resolveCentralLogin` finds exactly one link for the subject, requires a scoped link, the company's `externalRef`,
   an active `CompanyMember` row for that company and user, and an eligible account (active, email verified,
   not deleted). Any other result denies. An account in more than one Central-mapped company is sent to Central's
   company list instead, unless this sign-in carries the company Central handed back after that list (see the table
   at the top) and that company is one of the account's own.
6a. Central's access check (`session:open` in `academy`) must allow the company. See the table at the top.
7. On success the callback creates an ordinary refresh session (`refresh_tokens`, hashed), sets the `refreshToken`
   cookie (`HttpOnly; Secure; SameSite=Lax; Path=/api/auth`), clears the binding cookie, and redirects (303) to
   `CLIENT_URL`. The frontend's existing mount-time `POST /auth/refresh` turns the cookie into an access token. No
   token appears in a URL.

Denied decisions return `403 account_not_authorised` and write an audit row. Protocol failures return `401 login_failed`.
Neither response reveals whether a Skilled account exists.

## Callback configuration

| Setting | Value |
|---|---|
| Registered redirect URI | `https://app.skilledat.work/auth/titan/academy/callback` (exact string, https, no query) |
| Path in code | `/auth/titan/academy/callback`. Validation refuses any redirect URI that does not end with this path. |
| Client type | Confidential (client secret, Basic authentication at the token endpoint) |
| Grant and PKCE | `authorization_code` with `S256` |
| Scopes | `openid profile email` |
| Post-logout | `https://app.skilledat.work/` (Central also registers `/auth/titan/academy/logout`). |

**Reconciled source contract.** The adapter now uses `/auth/titan/academy/start` and
`/auth/titan/academy/callback`, matching the newer reviewed OIDC adapter contract in `config/central-sso.ts`.
Provider endpoints come from validated OIDC discovery; the older derived endpoint implementation is not restored.
Historical registration documents may still name `/auth/callback`; operators must verify the actual provider
registration before enabling this adapter. Merging source does not register or enable a provider.

This compatibility adapter uses `CENTRAL_SSO_*` and the raw-subject legacy account links described above.
It remains disabled by default. It is separate from the newer `SKILLED_CENTRAL_OIDC_*` runtime and issuer-bound
canonical link workflow; their link rows must not be treated as interchangeable. The live authority and
revocation acceptance criteria below remain prerequisites for rollout.

## Configuration

| Variable | Required when enabled | Notes |
|---|---|---|
| `CENTRAL_SSO_ENABLED` | - | `true` to enable. Default `false`. |
| `CENTRAL_SSO_ISSUER` | yes | Exact https issuer URL. No query, fragment or credentials. |
| `CENTRAL_SSO_CLIENT_ID` | yes | Skilled's OIDC application ID. |
| `CENTRAL_SSO_CLIENT_SECRET` | yes | 16 to 512 characters. Secret store only. Never in a ZIP, repository or browser. |
| `CENTRAL_SSO_JWKS_URI` | yes | Exact https JWKS URL. Set explicitly; the JWKS path is not assumed. |
| `CENTRAL_SSO_REDIRECT_URI` | yes | Exact registered callback URI (see above). |
| `CENTRAL_LMS_AUDIENCE` | yes | `urn:titan-central:app:lms`. Sent as `resource` on the authorization and token requests. Printable, no spaces, max 200. |
| `TITAN_CENTRAL_ORIGIN` | yes | `https://titanzero.pro`. Access check and company list. |
| `TITAN_OIDC_POST_LOGOUT_REDIRECT_URI` | no | Default: the redirect URI's origin plus `/`. Must be on that origin. |
| `TITAN_OIDC_SCOPES` | no | Default `openid profile email`. |
| `TITAN_CENTRAL_HANDBACK_SECRET` | no | Set: Central's company hand-back is on. 64 lowercase hex characters, the same value as Central's `TITAN_CENTRAL_HANDBACK_SECRET_LMS`. |
| `TITAN_SESSION_REVOCATION_SECRET` | no | Set: the revocation receiver is mounted. 32 to 512 characters. `SKILLED_CENTRAL_OUTBOX_SECRET_PREVIOUS` during rotation. |

Each `CENTRAL_SSO_*` name above is filled from Central's `TITAN_OIDC_*` name when empty
(`TITAN_OIDC_ISSUER`, `TITAN_OIDC_JWKS_URI`, `TITAN_OIDC_CLIENT_ID`, `TITAN_OIDC_CLIENT_SECRET`,
`TITAN_OIDC_REDIRECT_URI`, `TITAN_OIDC_RESOURCE`); both set and different refuses to start.

With the flag on and any value invalid, the service fails at startup. It does not start half-configured.

Also required and already present: `CLIENT_URL` (post-login destination), `DATABASE_URL`, `REDIS_URL` (state
store), `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`.

## Service calls, feature flags and outbox events (#208, #209)

Source-complete and tested against fakes. None of it is mounted or wired to a live Central.

- `modules/central/central-service-client.ts`: client-credentials token (`grant_type=client_credentials`, `resource` set to `TITAN_SERVICE_RESOURCE`, Basic client authentication; API calls go to `TITAN_CENTRAL_ORIGIN`). The token endpoint comes from discovery. A token whose `aud` is not the LMS audience, or that is expired, is refused and never cached. Tokens are cached and refreshed 60 seconds before expiry. Organisation, tenant and cohort parameters are refused in query or body before any network call. Config: `CENTRAL_SSO_ISSUER`, `CENTRAL_SERVICE_CLIENT_ID`, `CENTRAL_SERVICE_CLIENT_SECRET`, `CENTRAL_LMS_AUDIENCE`.
- `modules/central/central-flags.ts`: `readFlag(name, declaredDefault, options)`. Every read has a local default. Resolution: organisation, then rollout, then global, then the default. Unreachable, slow or wrong-typed answers fall to the next source or the default. No source is wired in production, so reads return their defaults.
- `modules/central/central-events.ts`: verifies `v1=` HMAC-SHA256 over `timestamp.eventId.rawBody` (headers `x-central-event-id`, `x-central-event-timestamp`, `x-central-event-signature`). Rejects unsigned, stale (over 300 s), future-dated, tampered and id-mismatched events. The idempotent handler runs once per event id. Config: `CENTRAL_EVENTS_HMAC_SECRET` (32 to 512 characters).

**Unverified against Central (confirm before wiring):**

- `central-events.ts` uses an older header-based scheme. Central's `docs/EVENTS.md` signs the envelope body instead;
  the session revocation receiver follows EVENTS.md, `central-events.ts` does not and is not mounted.
- The flag read endpoint. It is a contract only in Central, so no call is made.
- Event ordering per tenant. No sequence field is named by the contract yet.
- The idempotency store is in-memory. Production needs a durable unique-key table, which needs a reviewed migration.
- The only event route is the `session_revoked` receiver. Central's outbox worker needs one route per company
  pointing at `https://app.skilledat.work/api/titan/central/outbox`.

## Creating and removing links

Links are written only by trusted operator code. No HTTP route writes them.

- `linkCentralIdentity(db, { subject, organisationRef, userId })` returns `created` or `already_linked`. It refuses
  an unknown organisation, a user with no membership in it, and any conflicting link (`conflicting_link`).
- `unlinkCentralIdentity(db, { subject, organisationRef, userId })` deletes the link, revokes **every** refresh
  session of that user in the same transaction, and returns `sessionsRevoked`.

Each operation writes an `academy_integration_audit` row (`CENTRAL_LINK_CREATED`, `CENTRAL_LINK_CONFIRMED`,
`CENTRAL_LINK_REVOKED`). How operators invoke these functions (a reviewed wrapper, or none) is an owner decision.

## Monitoring

Audit rows (`academy_integration_audit`, `service = 'titan-central'`):

| Outcome | Meaning |
|---|---|
| `CENTRAL_LOGIN_SUCCEEDED` | Session created. `companyRef` = organisation reference. |
| `CENTRAL_LOGIN_DENIED_<REASON>` | Verified identity, denied. Reasons: `NOT_LINKED`, `LINK_AMBIGUOUS`, `LINK_UNSCOPED`, `ORGANISATION_MISSING`, `MEMBERSHIP_MISSING`, `ACCOUNT_INACTIVE`. |
| `CENTRAL_LINK_CREATED` / `CENTRAL_LINK_CONFIRMED` / `CENTRAL_LINK_REVOKED` | Link lifecycle. |

Structured logs (`component: central-sso`): `central_login_rejected`, `central_login_failed`, `central_login_denied`,
`central_login_succeeded`, `central_login_begin_failed`. Each carries only a reason or outcome, never a token, code
or state. The audit rows do record the Central subject (`externalUserRef`), as the existing provisioning audit does.

Suggested alerts: a sustained rise in `CENTRAL_LOGIN_DENIED_*` or `central_login_failed` (possible misconfigured
client or JWKS), any `LINK_AMBIGUOUS` or `LINK_UNSCOPED` row (should never occur), and any 503 from `/start` (state store down).

## Rollback

1. Set `CENTRAL_SSO_ENABLED=false` and restart the API. The Central routes stop mounting and return 404. The
   email/password login was never changed.
2. Optional: revoke Central-origin sessions. Sessions are not tagged by origin, so either unlink each linked
   subject with `unlinkCentralIdentity` (revokes that user's sessions) or let them expire (`JWT_REFRESH_EXPIRES`).
3. Links are kept by default. Remove them only with a reviewed plan.
4. No schema change to reverse. No migration was added.

Access tokens already issued remain valid until `JWT_ACCESS_EXPIRES` (15 minutes by default). Revoking the
refresh session is what ends a session. This is existing behaviour of the email/password login.

## Verified and unverified

Verified against the read-only Central repository (commit `be6544f`), in source only:

- Authorization Code + PKCE S256, exact redirect URI, state and nonce, backend sessions, HttpOnly cookies (`PASS06`, `PASS08`).
- Issuer and audience validation, RS256, JWKS from configuration, `azp` rules (`apps/control-api/src/oidc.mjs`, `oidc-id-token.mjs`).
- Endpoint paths `oidc/auth` and `oidc/token`, client Basic authentication, `openid profile email` scope (`oidc-login.mjs`).
- Session cookie attributes and the no-GET-logout rule (`oidc-app-session.mjs`).
- Central membership role vocabulary (`migrations/0001_control_plane_draft.sql`) and the academy actions list (`packages/control-plane/src/applications.ts`). Central's access decision is described in `access.ts`.
- Skilled behaviour is covered by tests against the in-memory Prisma double and generated RSA keys. The real-PostgreSQL suite
  `src/tests/central-sso-db.test.ts` is written but was **skipped** here, because PostgreSQL and Redis are not running in this session.

**Unverified against Central (do not treat as confirmed):**

- Any live Logto endpoint, discovery document, JWKS path, key rotation behaviour, or token format.
- Whether Logto's ID token contains organisation claims. Skilled does not read any, and it does not trust one.
- Central's access check is called at every sign-in (source contract checked; never against a live Central here).
- Central's `titan.local_account_links` ledger. Central keeps its own per-application local account IDs. Skilled
  keeps its own identity table. Whether these are reconciled is unverified.
- Central global (RP-initiated) logout. Central's source has `oidc-global-logout.mjs`, but its own deployment runbook says global logout is not implemented.

## Limitations (owner decisions before any cutover)

1. **Callback path conflict** (see above).
2. **One organisation per Central subject.** The unique key means a subject cannot link to two Skilled companies.
   A person whose Skilled account is in several Central-mapped companies is sent to Central's company list. With
   `TITAN_CENTRAL_HANDBACK_SECRET` set on Skilled and `TITAN_CENTRAL_HANDBACK_ENABLED=1` with
   `TITAN_CENTRAL_HANDBACK_SECRET_LMS` on Central, Central hands the chosen company back and the sign-in finishes for
   that company. Without both, such a person gets `409 company_choice_required` on the second try, as before.
3. **Membership and plan are checked against Central at sign-in only.** A plan or membership change during a session
   takes effect at the next sign-in, or at once when Central sends `session_revoked`. A refresh session otherwise lasts
   `JWT_REFRESH_EXPIRES`.
4. **Login state is one-use through Redis (`SET NX` plus `GETDEL`).** Central's own adapter requires a durable,
   shared store, which Redis is. A Redis outage fails sign-in closed. Start and callback share a per-IP limit of
   60 requests per 15 minutes. Existing logout is not rate-limited, as before.
8. **Role vocabularies differ.** Central membership roles (`owner`, `admin`, `manager`, `member`, `learner`, from
   `migrations/0001_control_plane_draft.sql`) are not mapped. Skilled uses its own roles (`User.role`:
   `ADMIN`, `TEACHER`, `STUDENT`; `CompanyMember.role`: `OWNER`, `MANAGER`, `ASSESSOR`, `LEARNER`). Central's
   role never grants Skilled access, as the Pass 06 rule requires.
5. **Unlink revokes all of the user's sessions**, including email/password sessions. This is deliberately conservative.
6. **Frontend**: no "Sign in with Titan" button yet. Central's launcher opens `https://app.skilledat.work/`; a link
   or button to `/auth/titan/academy/start` is still to be added to the sign-in page. The web app's sign-out still ends only the Skilled session (use `POST /api/auth/central/logout` to
   also end the Logto session).
7. **Test coverage**: the real-PostgreSQL link suite is unexecuted in this session. Run it with
   `DATABASE_URL=postgresql://titan:titan@localhost:5432/lms_<tag>_test` and Redis running. A bare run skips it.

## Tests

- `src/tests/central-sso-oidc.test.ts`: ID token rules, key rotation and cooldown, PKCE, state one-use and expiry, binding, nonce, token failure reasons, Redis state semantics.
- `src/tests/central-connection.test.ts`: Central's `lms.env` names, Logto `resource` and end-session URL with the `/oidc` issuer, the access check client, and signed `session_revoked` events (including Central's shared signing vector).
- `src/tests/central-company-handback.test.ts`: company hand-back: return address and state cookie, the off path, a valid token signing in to the chosen company through the access check, and refusal (fallback to today's behaviour) for a bad signature, wrong audience, issuer, purpose or algorithm, expired or future token, wrong or missing state, missing cookie, another person's subject, a company that is not theirs or not known, and replay.
- `src/tests/central-sso-flow.test.ts`: access check outcomes, company list and loop guard, Central sign-out, login, logout, expiry (refresh and access), role change, unlink and relink, revocation (inactive, soft-deleted, unverified), cross-organisation denial, ambiguous and unscoped links, unverified organisation, replay, missing binding, provider error, forged signature, wrong audience, configuration validation, and the flag-off path.
- `src/tests/central-sso-db.test.ts`: the same link lifecycle on PostgreSQL (skipped unless services are configured).
