# Authentication, identity and SSO

CrowClaw protects its control plane (`/api/*` and `/ws`) with an identity
model. Every request is resolved once to an identity, meaning a subject, a
provider and a role. Route authorization, CSRF, rate limiting and the gateway
caller scope are all derived from that identity.

`/health`, `/webhooks/*` and `/api/auth/*` are public. Webhooks verify their
own signatures.

## Sign-in methods

The runtime tries each method below in order. The first one that matches wins.

| Order | Method | Identity | Configure with |
| --- | --- | --- | --- |
| 1 | `Authorization: Bearer <token>` | token owner | `CROWCLAW_DASHBOARD_TOKEN` |
| 2 | Session cookie (`__Host-crowclaw_session`, or `crowclaw_session` over http) | whatever was signed in | issued by `/api/auth/verify` or the SSO callback |
| 3 | Legacy `crowclaw_auth` cookie | token owner | accepted for one release, then upgraded |
| 4 | Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) | Access user or service token | `CROWCLAW_CF_ACCESS_*` |
| 5 | Tailscale identity (serve headers or whois) | tailnet login | `CROWCLAW_AUTH_TAILSCALE=1` |
| 6 | Local operator | owner | no dashboard token, loopback bind, loopback peer |

OIDC sign-in ends in a session cookie, so after the first redirect it is
handled by row 2.

## Roles

| Role | Can do |
| --- | --- |
| `owner` | Everything. |
| `operator` | Chat, sessions, tools, workspace, scheduler, and other day-to-day routes. Cannot change MCP servers, plugins, provider config, `config/*`, `security/*`, the gateway config/policy, pairing approval, the Telegram webhook, or rotate secrets. |
| `viewer` | `GET`/`HEAD` only, and no dangerous routes. On `/ws` a viewer is never privileged. |

Role sources:

- The dashboard token, the local operator and the owner allow-lists
  (`*_OWNER_EMAILS`, `CROWCLAW_TAILSCALE_OWNER_LOGINS`) map to `owner`.
- Everyone else gets the method's default role: `operator`, or `viewer` when
  `*_DEFAULT_ROLE=viewer`. `owner` can never be a default role.
- The gateway caller scope follows the role: owner to `owner`, operator to
  `operator`, viewer to `pairing`. The `x-crowclaw-caller-scope` header can
  only narrow the scope, never widen it.
- The embedded MCP server's owner capability is attached server-side, and only
  for owner identities. Any client-supplied `_meta.token` is dropped.

## Session cookie (v2)

A session is a compact signed token:

```
v2.<base64url(claims)>.<base64url(HMAC-SHA256)>
```

The claims are `sid`, `sub`, `prov`, `roles`, `name`, `email`, `iat`, `exp` and
`at` (original sign-in time). Token sessions also carry `tkh`, a fingerprint of
the dashboard token.

- **Cookie:** `HttpOnly; SameSite=Lax; Path=/; Max-Age=<ttl>`. It also gets
  `Secure` and the `__Host-` prefix when the request is https. A request counts
  as https when the URL is https, or when a loopback peer or trusted proxy sends
  `X-Forwarded-Proto: https`.
- **Lifetime:** `CROWCLAW_SESSION_TTL` sets the lifetime. It takes seconds, or
  values like `30m`, `12h` or `7d`. The default is `7d` and the minimum is 60s.
- **Sliding refresh:** once a session is past half its lifetime, the next
  response re-issues it with the same `sid`. Sessions never refresh beyond
  `max(30d, TTL)` after the original sign-in, so the user then has to sign in
  again.
- **Signing key:** derived from `CROWCLAW_SESSION_SECRET`. If that is unset, the
  key is derived from `CROWCLAW_DASHBOARD_TOKEN`. Both values can come from the
  secret chain (`op://`, keychain). If neither is set, no sessions are issued,
  and OIDC stays disabled.
- **Logout:** `POST /api/auth/logout` revokes the `sid`, expires every auth
  cookie and closes the WebSockets opened with that session (close code 1008,
  "session ended"). The revocation list is in memory, so a restart forgets it.
- **Revoke everything:** rotate `CROWCLAW_SESSION_SECRET`. Rotating the
  dashboard token always invalidates token sessions, because of `tkh`, even
  when a session secret is set.

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /api/auth/verify` `{token}` | Exchanges the dashboard token for a session cookie. Rate-limited per IP. |
| `GET /api/auth/check` | Returns `{ authenticated, identity?, methods: { token, oidc, tailscale, cfAccess }, sso?: { providerName, startUrl }, expiresAt? }`. Also upgrades a legacy cookie. |
| `GET /api/auth/me` | Returns the identity, or 401. |
| `POST /api/auth/logout` | Revokes the session and clears its cookies. |
| `GET /api/auth/sso/start` | Starts the OIDC flow. |
| `GET /api/auth/sso/callback` | OIDC redirect target. On failure it redirects to `/?auth_error=<code>`. |

## OIDC single sign-on

CrowClaw uses the authorization-code flow with PKCE (S256). State, nonce and
the PKCE verifier are kept in a short-lived signed cookie, and each state can
be used only once. The ID token is checked as follows:

- Signature, against the issuer's JWKS. Allowed algorithms: RS*, PS*,
  ES256/384 and EdDSA. `none` and HS* are rejected.
- `iss`, `aud`, and `azp` (required when there are several audiences).
- `exp`, `nbf` and `iat`, with 60s of clock skew.
- `nonce`.
- `email_verified`.

| Variable | Notes |
| --- | --- |
| `CROWCLAW_OIDC_ISSUER` | Issuer URL. It must be https; `http` is allowed only on loopback. |
| `CROWCLAW_OIDC_CLIENT_ID` | |
| `CROWCLAW_OIDC_CLIENT_SECRET` | Optional, for public clients. Secret-chain references work. Sent with `client_secret_basic`, falling back to `client_secret_post`. |
| `CROWCLAW_OIDC_ALLOWED_EMAILS` / `CROWCLAW_OIDC_ALLOWED_DOMAINS` | Comma-separated lists. At least one allow rule is required, otherwise OIDC stays disabled and a warning is logged. |
| `CROWCLAW_OIDC_OWNER_EMAILS` | These users become `owner`. The list also counts as an allow rule. |
| `CROWCLAW_OIDC_DEFAULT_ROLE` | `operator` (default) or `viewer`. |
| `CROWCLAW_OIDC_REDIRECT_URL` | Optional. The default is `<public URL>/api/auth/sso/callback`. Register this URL with the IdP. |
| `CROWCLAW_OIDC_SCOPES` | Default `openid email profile`. |
| `CROWCLAW_OIDC_PROVIDER_NAME` | Button label, as in "Sign in with ...". |

When the public URL is unset, the redirect URL is built from the request's
`Host` header. Set `publicUrl`, or `CROWCLAW_OIDC_REDIRECT_URL`, when running
behind a proxy.

Errors shown in the dashboard: `not_allowed`, `email_not_verified`,
`state_mismatch`, `nonce_mismatch`, `sso_disabled`, `idp_error`,
`rate_limited`, and others that fall back to a generic message.

## Trusted identity proxies

### Tailscale

Turn this on with `CROWCLAW_AUTH_TAILSCALE=1`. Related variables:

- `CROWCLAW_TAILSCALE_ALLOWED_LOGINS`: allow-list of logins.
- `CROWCLAW_TAILSCALE_OWNER_LOGINS`: logins that become `owner`.
- `CROWCLAW_TAILSCALE_DEFAULT_ROLE`: role for everyone else.

With no allow-list, every login on the tailnet that can reach the node is
accepted with the default role.

- **`tailscale serve`:** CrowClaw trusts the `Tailscale-User-Login` and
  `Tailscale-User-Name` headers only when the socket peer is loopback, which is
  the case for tailscaled's own proxy. Bind CrowClaw to `127.0.0.1` so no one
  else can send these headers.
- **Funnel:** requests that carry `Tailscale-Funnel-Request` come from the
  public internet and never get a Tailscale identity.
- **Direct tailnet bind:** an embedder can register a LocalAPI whois lookup
  with `runtime.auth.setWhois(fn)` or the `authWhois` option. Results are
  cached for 60s. Tagged nodes have no user, so they are refused.

### Cloudflare Access

Set `CROWCLAW_CF_ACCESS_TEAM_DOMAIN` (for example `myteam.cloudflareaccess.com`)
and `CROWCLAW_CF_ACCESS_AUD` (the application AUD tag). The
`Cf-Access-Jwt-Assertion` header is checked against the team's certs (RS256),
the issuer, the AUD and the expiry.

`CROWCLAW_CF_ACCESS_OWNER_EMAILS` and `CROWCLAW_CF_ACCESS_DEFAULT_ROLE` map
roles. The Access policy itself decides who can reach the origin. Block direct
access to the origin, for example with a tunnel, or callers can skip Access.

## Local operator and proxies

When no dashboard token is set, only the **local operator** is allowed in. A
request counts as local only when all of these hold:

- The server is bound to loopback.
- The TCP peer is loopback. In-process requests have no peer and count as
  loopback.
- There are no proxy headers (`X-Forwarded-*`, `Forwarded`, `X-Real-IP`, the
  Tailscale or Cloudflare headers).
- The `Host` header is a loopback name, or the configured public URL or an
  allowed origin. This blocks DNS rebinding.

Anything else gets `401 CROWCLAW_DASHBOARD_TOKEN is required for non-local
access`.

`X-Forwarded-For` and `X-Forwarded-Proto` are honored only from trusted
proxies. A proxy is trusted when `trustProxy` is on and, if
`CROWCLAW_TRUSTED_PROXIES` is set, the peer is on that list.

## CSRF

Cookie and proxy-identity requests that change state (POST/PUT/PATCH/DELETE)
must pass an origin check:

- If an `Origin` header is sent, it must match the request host, the public
  URL, or `CROWCLAW_ALLOWED_ORIGINS`.
- Otherwise `Sec-Fetch-Site` must be `same-origin` or `none`.
- If both headers are missing, the request is rejected (`403 CSRF_REJECTED`).
  The only exception is the tokenless local operator, so curl keeps working
  locally.

Bearer requests and webhooks (`/webhooks/*`, `/api/gateway/webhook`, the SSO
callback) are exempt. A `/ws` upgrade with a foreign `Origin` is rejected
unless it uses Bearer.

## Cloudflare Workers runtime

The Worker supports the token method only. It provides:

- Bearer and session cookie v2 (`CROWCLAW_SESSION_SECRET`,
  `CROWCLAW_SESSION_TTL`), with legacy cookie upgrade.
- `/api/auth/check` with the same shape as Node, `/api/auth/me`, and logout.
- A verify rate limit of 10/min per IP and 60/min overall.

Revocation and rate limits apply per isolate. Rotate the session secret to
revoke sessions everywhere. The SSO routes are reported as unsupported on
Workers.

## Migration from v0.9

- Existing `crowclaw_auth` cookies keep working. The first `/api/auth/check`
  swaps them for a v2 session. The legacy cookie will be removed in a later
  release.
- Session cookies now use `SameSite=Lax`, so SSO redirects work. They also
  carry `Max-Age`, and use the `__Host-` prefix on https.
- Remote access with no dashboard token is now refused even when the process
  thinks it is "localhost". Previously, requests forwarded by
  `scripts/serve-local.mjs` or a local reverse proxy could look local. Set
  `CROWCLAW_DASHBOARD_TOKEN`, or configure SSO or a trusted proxy.
- Cookie-authenticated scripts must send `Origin` or `Sec-Fetch-Site`. Scripts
  should use Bearer instead.

## Threat model notes

- The dashboard token never reaches browser storage. The UI only holds the
  HttpOnly cookie.
- Tokens, HMACs and signatures are all compared with one constant-time helper
  (`constantTimeEqual` in `@crowclaw/shared`).
- The revocation list is in memory. A stolen cookie stays valid until it
  expires, the process restarts with a rotated secret, or the user logs out on
  that same process.
- Proxy identities are only as strong as the network path. Never expose the
  origin port when relying on Tailscale serve or Cloudflare Access.
