# gateway-extension-zcode

A standalone **Gateway Extension** that wraps **ZCode (Z.AI coding plan)** —
provider id `zcode`, Anthropic Messages upstream — behind the Gateway Extension
Protocol (Phase 3, `apiVersion` 1.0). Architecture mirrors
`extensions/workbuddycn` and fixes three issues found in its review. This is
the **final batch** of the provider migration: the built-in adapter
(`src/providers/zcode/`) was removed in the same commit; Core's
`/captcha/zcode` page and `/api/accounts/zcode/captcha` endpoint moved here.

## Endpoints

All require `Authorization: Bearer $GATEWAY_EXTENSION_TOKEN` except
`GET /health` (healthchecks) and `GET /v1/captcha` (human authorization page).

| Method | Path | Purpose |
|---|---|---|
| GET | `/manifest` | Extension manifest |
| GET | `/health` | `{status, version, accounts:{total,usable}}` |
| GET | `/v1/accounts` | `{accounts: ExtensionAccount[]}` |
| POST | `/v1/accounts` | Create account shell (credential fields rejected — protocol boundary) |
| POST | `/v1/accounts/:id/login` | **Two-phase OAuth**: `cli/init` → returns official `authorizationUrl` |
| GET | `/v1/accounts/:id` | Detail; each GET advances the login poll **single-flighted** |
| POST | `/v1/accounts/:id/import-credential` | Paste `jwt_token` / `api_key` directly |
| POST | `/v1/accounts/:id/refresh` | Health-check semantics (ZCode credentials are static) |
| POST | `/v1/accounts/:id/enable` · `/disable` | `{enabled}` → re-enable restores `active` when a credential exists |
| **DELETE** | `/v1/accounts/:id` | Delete account + credential + caches (missing in workbuddycn) |
| GET | `/v1/accounts/:id/quota` | `QuotaSnapshotV1` — `tokens` resource, `null` stays `null` |
| GET | `/v1/models` | Static GLM catalog, cache keyed per account |
| POST | `/v1/chat` | `accountId` + `requestId` + `deadlineMs`; JSON or SSE |
| POST | `/v1/actions/:actionId` | `refresh-quota` only |
| GET | `/v1/captcha` | Official Aliyun widget page (human completes it) |
| POST | `/v1/captcha` | Submit the human-completed `verify_param` |

## Auto-claim (trial/weekend plans)

ZCode distributes trial plans ("weekend build") through a first-come-first-served
campaign: the account's JWT alone is not enough until the plan is **claimed**.
Claiming runs automatically on a timer, one scheduler per account — ported from
TriDefender/zcode-api's claim plane (CC BY-NC-SA 4.0).

| Env | Default | Meaning |
|---|---|---|
| `ZCODE_AUTO_CLAIM` | on | `0` disables automated claiming |
| `ZCODE_AUTO_CLAIM_PLAN_ID` | — | claim only this plan id (default: highest priority in the campaign) |
| `ZCODE_AUTO_CLAIM_POLL_MS` | `300000` | preview poll interval (5 min, the reference default) |
| `ZCODE_AUTO_CLAIM_COOLDOWN_MS` | `600000` | backoff after a transient failure |

Two enumeration faces are merged: the billing preview
(`GET /api/v1/zcode-plan/billing/preview`) and the marketing banner
(`GET /api/v1/marketing/touch`, which needs a UUID `X-Device-Mid` — generated
once per account and kept in the extension DB). Claims carry the captcha
param+region pair from the solver, exactly like chat.

Failure handling mirrors the reference scheduler: `already_claimed` /
`quota_exhausted` hold until the plan's `ends_at`, transient failures back off
for the cooldown, and `login_required` stops that account's scheduler. A
missing captcha token is a retryable error — the extension never claims bare.

Operators can claim once on demand via the `claim-plan` action
(`POST /v1/actions/claim-plan`), which returns the raw outcome including the
failure kind.

## Captcha: three modes

`auto` is the default because start-plan (trial/weekend) accounts need a captcha
token on **every** request — a bare request is rejected upstream as a
non-official client (3012). coding-plan accounts only need one after a
challenge.

| `ZCODE_CAPTCHA_MODE` | Behavior |
|---|---|
| `auto` (**default**) | happy-dom solver (`src/solver/`, ported from TriDefender/zcode-api) solves challenges against the real Aliyun SDK: fixed fingerprint, network-layer interception, `isTrusted` patch, token pool, bounded retry, CPU governor. Solves ahead of time on start-plan accounts |
| `manual` | Cached human token; a request that needs one parks on a single-flight wait until an operator submits via `POST /v1/captcha` |
| `off` | Never sends captcha headers (coding-plan only — start-plan requests then fail honestly with NEEDS_CAPTCHA) |

The solver portions are **non-commercial** under CC BY-NC-SA 4.0 (see
`THIRD-PARTY-NOTICES.md`).

### auto mode internals (`src/solver/`)

All mechanisms preserved from the reference implementation, each with the
field-tested rationale in comments:

- **Fixed fingerprint** (`fingerprint.ts`) — never randomized; Aliyun correlates
  cross-request stability and randomizing triggers `F001`
- **Full network interception** — Client Hints / CORS-semantics `origin` /
  manual cookie container; CDN disk cache, `pe` bundles never cached
- **`toString()` nativization** — passes the FeiLin `[native code]` sweep
- **`Event.isTrusted` patch in-realm** — the single most important forgery
- **Polyfill table** — a missing global breaks the risk engine's probe chain
- **SDK XHR timeout patch** `5e3 → 30e3` in *both* bundles — root-cause fix for
  the F008 duplicate-certifyId cascade (fail-open on SDK upgrades)
- **Strict result validation** — degraded 76-char params (missing
  `securityToken`) are refused locally rather than sent (a bad param exposes
  more than no param)
- **Token pool** — hot path never waits on a solve (sub-ms take), F008
  dedup registry, deep-idle shutdown
- **CPU governor** — `/proc/stat` with `os.cpus()` fallback
  (**`os.loadavg()` is [0,0,0] on Windows** — the field incident that pinned a
  core and grew the heap to 2.8 GB)
- **Bounded retry** — budget-exhausted failures map to `NEEDS_CAPTCHA`, never
  a fabricated token, never a bare request

Mode wiring: an auto-solved token is preferred on first send; on a challenge
the pool is tried before falling back to the manual single-flight wait, so
`auto` degrades gracefully to `manual` when the pool cannot serve.

Solves run in a dedicated worker thread (`solver-worker.ts`). The SDK keeps
running after its promise settles and can raise a benign rejection; keeping that
inside the worker means the extension's main thread never installs a global
`unhandledRejection` handler, so unrelated errors stay visible. The worker's
diagnostics are reported through `recentGuestRejections()`.

### auto mode env vars

| Variable | Default | Meaning |
|---|---|---|
| `ZCODE_CAPTCHA_POOL_MIN` / `_MAX` | `5` / `20` | Token pool size |
| `ZCODE_CAPTCHA_SOLVE_CONCURRENCY` | `2` | Parallel solves |
| `ZCODE_CAPTCHA_SOLVE_TIMEOUT_MS` | `30000` | Per-solve deadline |
| `ZCODE_CAPTCHA_CPU_LIMIT_PCT` | `70` | CPU ceiling, 0 = off |
| `ZCODE_CAPTCHA_SCENE_ID` / `_REGION` / `_PREFIX` | built-in defaults | Aliyun scene override |

## Fixes over workbuddycn (from the interface audit)

1. **Re-enable state machine**: `disable → enable` no longer strands accounts
   in `pending` when a credential exists (workbuddycn bug — such accounts were
   excluded from routing forever).
2. **Login-poll single-flight**: concurrent `GET /v1/accounts/:id` share one
   upstream poll (workbuddycn only single-flights token refresh).
3. **Per-account model cache**: `model_cache` is keyed by `account_id`
   (workbuddycn used a single `'default'` row for all accounts).
4. **DELETE endpoint closes the lifecycle**: deleting via Core removes the
   extension-side row, credential, and caches.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP listen port (matches manifest runtime.port) |
| `DATA_DIR` | `/data` | SQLite + encryption key (named-volume mount) |
| `GATEWAY_EXTENSION_TOKEN` | — | Manager-injected bearer token |
| `EXTENSION_ENCRYPTION_KEY` | auto-generated | AES-256-GCM key material |
| `ZCODE_API_BASE` | `https://zcode.z.ai/api/v1` | Upstream API base (test override) |
| `ZCODE_REQUEST_TIMEOUT_MS` | `120000` | Upstream chat timeout |
| `ZCODE_CAPTCHA_WAIT_MS` | `60000` | How long a challenged chat waits for a human token |
| `ZCODE_CAPTCHA_MODE` | `auto` | `auto` / `manual` / `off` (see the captcha section) |
| `ZCODE_APP_VERSION` | `3.19.1` | Client version reported upstream (bump without a rebuild) |
| `ZCODE_AUTO_CLAIM` | `1` | `0` disables automated plan claiming |
| `ZCODE_AUTO_CLAIM_PLAN_ID` | — | Claim only this plan id |
| `ZCODE_AUTO_CLAIM_POLL_MS` | `300000` | Campaign poll interval |
| `ZCODE_AUTO_CLAIM_COOLDOWN_MS` | `600000` | Backoff after a transient claim failure |

Every variable above is declared in `runtime.env` of the manifest, so the
Extension Manager forwards operator overrides into the container. Values are
validated: booleans accept `1/0/true/false/yes/no/on/off`, durations must be
positive integers, and anything unrecognised falls back to the default shown
here rather than to `0`.

## Deploy

Built and published by CI (`.github/workflows/docker.yml` →
`ghcr.io/xiaonan-520/gateway-extension-zcode`), or locally:

```bash
docker compose -f docker-compose.extensions.yml --profile zcode-extension build gateway-extension-zcode-build
# then install via the Console / Extension Manager (install-from-image):
#   image: local/gateway-extension-zcode  tag: 1.0.0
```

## Verify

```bash
npm install
npm test          # 42 tests — multi-account, login flow, error mapping,
                  #             captcha handoff, solver regressions
npm run typecheck # strict, 0 errors
npm run build     # tsc → dist/
```

**Not verified**: a real ZCode account end-to-end (requires real credentials
and network access to zcode.z.ai). The upstream protocol was ported unchanged
from the Core adapter (`src/providers/zcode/`) which is E2E-verified with real
accounts per the Aether README.
