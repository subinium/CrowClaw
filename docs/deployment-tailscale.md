# CrowClaw - Tailscale Deployment

Use these patterns when the Node.js runtime should be reachable only from
devices in your tailnet. Tailscale provides network isolation and, through
`tailscale serve`, TLS and user identity. It does not replace CrowClaw
authentication: keep `CROWCLAW_DASHBOARD_TOKEN` set, or enable Tailscale
identity auth as described below.

| Pattern | Browser sees | Identity | Use when |
| --- | --- | --- | --- |
| [1. Loopback + `tailscale serve`](#1-recommended-loopback--tailscale-serve) (recommended) | `https://<machine>.<tailnet>.ts.net` with a valid cert | `Tailscale-User-*` headers (`CROWCLAW_AUTH_TAILSCALE=1`) | Default for hosts and laptops |
| [2. Direct tailnet bind](#2-direct-tailnet-bind) | `http://100.x.y.z:<port>` | none, token only | HTTPS certificates are not available |
| [3. Docker sidecar](#3-docker-sidecar) | Same as pattern 1 | Same as pattern 1 | Container deployments |
| [4. Funnel](#4-funnel-guardrails) | Public HTTPS | Token or OIDC only | Intentional public exposure |

`crowclaw tailnet status` and `crowclaw doctor` show which pattern is active
and flag incoherent settings.

## 1. Recommended: Loopback + `tailscale serve`

CrowClaw listens on `127.0.0.1`; tailscaled terminates HTTPS with a MagicDNS
certificate and proxies to it. Nothing on the tailnet can reach the CrowClaw
port directly.

Prerequisites: MagicDNS and HTTPS Certificates enabled for the tailnet (admin
console, DNS page). If they are off, `tailscale serve` prints a link to enable
them and waits.

```bash
export CROWCLAW_DASHBOARD_TOKEN="$(openssl rand -base64 32)"
crowclaw serve --port 3117           # binds 127.0.0.1 unless --host says otherwise
crowclaw tailnet serve --port 3117   # runs: tailscale serve --bg --https=443 http://127.0.0.1:3117
crowclaw tailnet status              # shows the https://<machine>.<tailnet>.ts.net URL
```

`crowclaw tailnet serve --dry-run` prints the `tailscale` command without
running it. Without the helper:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:3117
tailscale serve status
tailscale serve --https=443 off      # or: crowclaw tailnet unserve
```

`--bg` stores the config in tailscaled, so it survives reboots and does not
depend on CrowClaw starting after tailscaled.

Why this is the default:

- Real HTTPS origin. Cookie login, secure-context browser APIs, and
  service workers behave as on any HTTPS site, unlike plain `http://100.x`.
- Identity. For requests from user-owned devices, serve adds
  `Tailscale-User-Login` and `Tailscale-User-Name`. With
  `CROWCLAW_AUTH_TAILSCALE=1`, CrowClaw trusts them only when the TCP peer is
  loopback and the request did not arrive through Funnel. See
  [auth-sso.md](./auth-sso.md). Tagged devices send no user headers and still
  need the dashboard token.
- Boot order. CrowClaw does not need tailscaled at startup.

Auth caution: tailscaled connects from `127.0.0.1`, so the runtime sees every
tailnet visitor as a local caller. Keep `CROWCLAW_DASHBOARD_TOKEN` set or
enable `CROWCLAW_AUTH_TAILSCALE=1`; `crowclaw doctor` reports serve without
either as an issue.

Set `CROWCLAW_PUBLIC_URL=https://<machine>.<tailnet>.ts.net` so generated
links use the tailnet name, and enable the trusted-proxy settings in
[section 6](#6-trusted-proxies) so per-client rate limits see real tailnet IPs.

`crowclaw tailnet whois <ip[:port]>` shows the user, node, tags, and
capabilities behind a tailnet address.

## 2. Direct Tailnet Bind

```bash
export CROWCLAW_DASHBOARD_TOKEN="$(openssl rand -base64 32)"
export CROWCLAW_BIND_TAILNET_ONLY=1
crowclaw serve --port 3117
```

CrowClaw binds the node's tailnet IPv4 address. Resolution order:
`CROWCLAW_TAILNET_HOST` (or `CROWCLAW_TAILNET_IP`), then the LocalAPI
(`Self.TailscaleIPs`), then `tailscale ip -4`.

| Variable | Default | Effect |
| --- | --- | --- |
| `CROWCLAW_BIND_TAILNET_ONLY` | off | `1` binds the tailnet address |
| `CROWCLAW_TAILNET_HOST` | unset | Explicit address; wildcards (`0.0.0.0`, `::`) are rejected |
| `CROWCLAW_TAILNET_IPV6` | off | `1` also accepts the `fd7a:115c:a1e0::/48` address (IPv4 first); `prefer` puts IPv6 first |
| `CROWCLAW_TAILNET_WAIT_MS` | `2000` | How long to retry while tailscaled starts (max 120000) |
| `CROWCLAW_TAILNET_STRICT` | off | `1` refuses to start instead of falling back |
| `CROWCLAW_TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` | LocalAPI socket |
| `CROWCLAW_TAILSCALE_BIN` | `tailscale` | CLI used when the socket is unavailable |

Fails closed: if no tailnet address can be resolved within the wait budget,
CrowClaw binds `127.0.0.1` only and logs a warning. It never falls back to
all interfaces. With `CROWCLAW_TAILNET_STRICT=1` the bind plan is marked
fatal so `crowclaw serve` refuses to start, which suits supervisors that
restart on failure (launchd `KeepAlive`, systemd `Restart=on-failure`).

The address is resolved once at startup. Tailnet IPs are stable per node, but
if the node is re-registered, restart CrowClaw.

Plain-HTTP caveats:

- Traffic between nodes is WireGuard-encrypted, but the browser sees an
  insecure `http://` origin.
- Because the bind is not loopback, CrowClaw marks its auth cookie `Secure`,
  and browsers drop `Secure` cookies on plain HTTP. Dashboard cookie login
  will not stick; API clients should send `Authorization: Bearer <token>`.
  Use pattern 1 for browser access.
- There is no proxy, so there are no identity headers. Leave
  `CROWCLAW_AUTH_TAILSCALE` off: `crowclaw doctor` reports it as an error on
  a non-loopback bind.
- Do not combine with `tailscale serve`: serve proxies to `127.0.0.1`, which
  this mode does not listen on.

`scripts/docker-serve.mjs` (used by Docker and the launchd installer) binds
`HOST` (default `0.0.0.0`) and does not apply tailnet bind mode. For those
deployments use pattern 1 with `HOST=127.0.0.1`, or set `HOST` to the tailnet
IP explicitly.

## 3. Docker Sidecar

[`deploy/tailscale/`](../deploy/tailscale/) runs CrowClaw next to the official
`tailscale/tailscale` image:

```bash
cd deploy/tailscale
export TS_AUTHKEY=tskey-auth-...                       # or an OAuth client secret
export CROWCLAW_DASHBOARD_TOKEN="$(openssl rand -base64 32)"
docker compose -f docker-compose.tailscale.yml up -d
docker compose -f docker-compose.tailscale.yml exec crowclaw node packages/cli/dist/index.js tailnet status
```

How it fits together:

- The `tailscale` service owns the network namespace. `crowclaw` joins it with
  `network_mode: service:tailscale` and binds `HOST=127.0.0.1`, so only
  tailscaled can reach it. No ports are published on the Docker host.
- `TS_SERVE_CONFIG` points at [`serve.json`](../deploy/tailscale/serve.json),
  which proxies `https://${TS_CERT_DOMAIN}:443` to `http://127.0.0.1:8787`.
  containerboot substitutes the node's MagicDNS name and reapplies the file
  when it changes. `AllowFunnel` is `false`.
- `TS_STATE_DIR` on a volume keeps the node identity across restarts.
  `TS_EXTRA_ARGS=--advertise-tags=tag:crowclaw` tags the node (required for
  OAuth client secrets; the tag needs a `tagOwners` entry).
- `TS_SOCKET` is shared through a volume and `CROWCLAW_TAILSCALE_SOCKET`
  points at it, so `crowclaw tailnet` and identity lookups work inside the
  CrowClaw container.
- Userspace networking (`TS_USERSPACE=true`) needs no `NET_ADMIN`. If the agent
  must call other tailnet hosts, switch to kernel mode (see the comments in the
  compose file) and set `CROWCLAW_TAILNET_ALLOWLIST`.

The repository's root `docker-compose.yml` (Caddy + public ACME) is for public
deployments; do not combine it with the sidecar.

## 4. Funnel Guardrails

Funnel publishes a serve endpoint on the public internet. Treat it as a public
deployment.

- `crowclaw tailnet serve --funnel` refuses to run unless
  `CROWCLAW_DASHBOARD_TOKEN` or `CROWCLAW_OIDC_ISSUER` is set. Funnel traffic
  also reaches CrowClaw from `127.0.0.1`, so without app auth anonymous
  internet visitors would be treated as local callers.
- Funnel requests carry no Tailscale identity headers, and
  `CROWCLAW_AUTH_TAILSCALE=1` does not authenticate them.
- Funnel needs the `funnel` node attribute in the tailnet policy and only
  listens on ports 443, 8443, and 10000.
- Enable the trusted-proxy settings ([section 6](#6-trusted-proxies)) so rate
  limits apply per internet client rather than to `127.0.0.1` as a whole.
- `crowclaw doctor` and `crowclaw tailnet status` report Funnel exposure of the
  CrowClaw port. Turn it off with `crowclaw tailnet unserve` or
  `tailscale funnel --https=443 off`.
- Telegram works with polling and needs no public endpoint. Use Funnel plus
  `CROWCLAW_PUBLIC_URL` only if you need webhooks.

## 5. ACL Grants And Tags

Run CrowClaw on a tagged node (`tag:crowclaw`) so access is granted to the
service, not to whoever registered the machine. Tagged nodes have key expiry
disabled by default. Example policy (HuJSON) using `grants`:

```jsonc
{
  "tagOwners": {
    "tag:crowclaw": ["autogroup:admin"]
  },
  "groups": {
    "group:crowclaw-users": ["alice@example.com", "bob@example.com"],
    "group:crowclaw-admins": ["alice@example.com"]
  },
  "grants": [
    // Pattern 1/3: HTTPS via tailscale serve. Use "tcp:3117" for pattern 2.
    { "src": ["group:crowclaw-users"], "dst": ["tag:crowclaw"], "ip": ["tcp:443"] },

    // Outbound: let the agent call one internal service (pair with
    // CROWCLAW_TAILNET_ALLOWLIST=<that service's IP>).
    { "src": ["tag:crowclaw"], "dst": ["tag:internal-api"], "ip": ["tcp:443"] },

    // Future: app capabilities for role mapping (not read by CrowClaw yet).
    {
      "src": ["group:crowclaw-admins"],
      "dst": ["tag:crowclaw"],
      "app": { "example.com/cap/crowclaw": [{ "role": "admin" }] }
    }
  ],
  // Only if you deliberately use Funnel:
  "nodeAttrs": [{ "target": ["tag:crowclaw"], "attr": ["funnel"] }]
}
```

App capabilities (future): serve can forward granted capabilities to the
backend in the `Tailscale-App-Capabilities` header
(`tailscale serve --accept-app-caps=example.com/cap/crowclaw ...`, or
`AcceptAppCaps` in `serve.json`). CrowClaw does not map them to roles yet;
the capability name and `role` shape above are a proposal. Today
`crowclaw tailnet whois <ip>` lists the capability names a peer holds, which
is useful for checking a grant before role mapping lands.

## 6. Trusted Proxies

CrowClaw honors `X-Forwarded-For` only when `trustProxy` is enabled, and, if
`CROWCLAW_TRUSTED_PROXIES` is set, only when the socket peer matches it.

| Setup | Socket peer | `trustProxy` | `CROWCLAW_TRUSTED_PROXIES` |
| --- | --- | --- | --- |
| `tailscale serve`, Funnel, Docker sidecar | `127.0.0.1` / `::1` (tailscaled) | on | `127.0.0.1,::1` |
| Direct tailnet bind | The real tailnet peer | off | unset |
| Reverse proxy on another tailnet node | That proxy's tailnet IP | on | That exact IP, e.g. `100.64.10.20` |

Do not use `100.64.0.0/10`. Serve connects from loopback, so that range never
matches and does nothing. On a tailnet-bound port it would let any tailnet peer
forge `X-Forwarded-For` and dodge per-IP rate limits.

`trustProxy` is a persisted runtime setting, separate from the environment
variable. Enable it once:

```bash
curl -fsS -X POST http://127.0.0.1:3117/api/config/remote-access \
  -H "Authorization: Bearer $CROWCLAW_DASHBOARD_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"trustProxy": true}'
```

Embedders can pass `trustProxy: true` to `createNodeRuntime()` instead.

## 7. Tailnet SSRF Allowlist

CrowClaw blocks private, CGNAT, ULA, and link-local ranges by default. That
default applies to Tailscale addresses too, for agent tools and for gateway
outbound webhooks. Allow tailnet fetches only when the agent should call
internal tailnet services:

```bash
export CROWCLAW_TAILNET_ALLOWLIST=100.64.0.0/10,fd7a:115c:a1e0::/48
```

Prefer single addresses (`100.64.10.20`) over the whole range. The opt-in
allows matching addresses while RFC1918, loopback, and metadata addresses
stay blocked, including `10.0.0.0/8`, `192.168.0.0/16`, and
`169.254.169.254`.

## 8. Tailscale Services (Optional)

Tailscale Services give CrowClaw a tailnet name and virtual IP that are not
tied to one machine, e.g. `https://crowclaw.<tailnet>.ts.net`:

```bash
tailscale serve --service=svc:crowclaw --https=443 http://127.0.0.1:3117
```

The host must be tagged, and the service must be defined and approved in the
admin console. Grants can target the service instead of the host tag. CrowClaw
keeps its state in one data directory, so use Services for stable naming and
cold failover, not active-active replicas. `crowclaw tailnet status` lists
service endpoints that proxy to the CrowClaw port; `crowclaw tailnet serve` does
not create service handlers yet.

## 9. Checks

`crowclaw tailnet status [--port N] [--json]` prints the backend state,
tailnet, MagicDNS name, Tailscale IPs, HTTPS certificate availability, serve
and Funnel handlers, and whether the CrowClaw port is exposed and at which URL.

`crowclaw doctor` adds a Tailscale section: install and backend state,
MagicDNS/HTTPS certificates, whether serve proxies to the CrowClaw port
(`$PORT`, default 3117), and Funnel exposure. It also reports these incoherent
settings:

- `CROWCLAW_BIND_TAILNET_ONLY=1` while tailscaled is missing, stopped, or logged out
- `CROWCLAW_AUTH_TAILSCALE=1` on a non-loopback bind (`CROWCLAW_BIND_TAILNET_ONLY=1`,
  or `HOST` / `CROWCLAW_HOST` not loopback)
- `CROWCLAW_AUTH_TAILSCALE=1` with no serve handler pointing at CrowClaw
- serve pointing at CrowClaw while tailnet bind mode is on
- serve or Funnel exposing CrowClaw with no app auth configured

## 10. Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `crowclaw tailnet status`: "Tailscale is not reachable" | Linux: check the socket path and permissions (`CROWCLAW_TAILSCALE_SOCKET`). macOS GUI app: no socket; the CLI fallback needs `tailscale` on `PATH` or `CROWCLAW_TAILSCALE_BIN=/Applications/Tailscale.app/Contents/MacOS/Tailscale`. |
| `tailscale serve` prints a link and waits | HTTPS certificates or Serve are not enabled for the tailnet. Open the link, enable, and it continues. |
| `https://<machine>...` returns 502 | Nothing listens on `127.0.0.1:<port>`: wrong `--port`, or CrowClaw listens only on its tailnet IP (`CROWCLAW_BIND_TAILNET_ONLY=1` or `HOST=100.x`). |
| Log: "binding to 127.0.0.1 only (fail closed)" | tailscaled was not ready at boot. Raise `CROWCLAW_TAILNET_WAIT_MS`, or switch to pattern 1, which does not depend on boot order. |
| Dashboard login does not stick on `http://100.x` | `Secure` cookie on plain HTTP. Use pattern 1. |
| Identity headers missing | The request did not come through serve, the source is a tagged device, or it came through Funnel. |
| Every client rate-limited as `127.0.0.1` | Enable `trustProxy` and set `CROWCLAW_TRUSTED_PROXIES=127.0.0.1,::1` (section 6). |
| Agent cannot reach an internal tailnet URL | SSRF block: set `CROWCLAW_TAILNET_ALLOWLIST`. In Docker, userspace networking has no tailnet route; use kernel mode. Also check the grant from `tag:crowclaw`. |
| Certificate name mismatch | Serve certificates cover the MagicDNS name only (`tailscale cert` / `CertDomains`); custom domains need your own proxy. |

## Secret Handling

Avoid putting provider keys into launchd plists or shell history. The runtime
can read:

- direct environment variables such as `CROWCLAW_API_KEY`
- files under `CROWCLAW_SECRETS_DIR`
- systemd credentials from `CREDENTIALS_DIRECTORY`
- 1Password references such as `CROWCLAW_API_KEY=op://Vault/Item/field`
- SOPS references such as
  `CROWCLAW_API_KEY=sops:/etc/crowclaw/secrets.yaml#provider.apiKey`

Send `SIGHUP` to the runtime process after rotating file-backed or referenced
secrets so CrowClaw re-reads the chain without dropping in-flight requests.
SOPS references use the local `sops` CLI and fail closed if decryption fails.
