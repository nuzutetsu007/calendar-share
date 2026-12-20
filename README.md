# Family Calendar Backend

Private family calendar backend built as Vercel Serverless Functions (Node.js 22.x, CommonJS). It authenticates a shared 6-digit family passcode, issues a signed HttpOnly session cookie, and serves events expanded from one or more private ICS feeds.

Frontend files are intentionally not included here; the local dev server serves `../public` if that folder exists.

## Features

- Passcode login with timing-safe comparison and a 7-day HMAC-SHA256 signed session cookie
- Per-IP rate limiting: 5 failed attempts / 15 min locks the IP for 30 min; successful logins are capped at 20 / 15 min
- Optional Upstash Redis REST rate limiting, with an in-memory fallback for local/single-instance use
- ICS parsing and RRULE expansion via `ical.js`, timezone-correct windowing via `luxon`
- Rolling window of `now - 30 days` through `now + 180 days`
- Supports `ICS_URL`, comma-separated `ICS_URLS`, and/or encrypted `ICS_URL_ENC`; feed URLs are never returned to clients
- `node:test` test suite and a local dev server on port 3000

## Requirements

- Node.js 22.x

## Setup

```bash
npm install
cp .env.example .env
# Edit .env with real values
```

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `PASSCODE` | One of `PASSCODE`/`PASSCODE_HASH` | Exactly 6 digits. Plaintext shared family login code (development fallback; ignored when `PASSCODE_HASH` is set). |
| `PASSCODE_HASH` | One of `PASSCODE`/`PASSCODE_HASH` | scrypt hash of the 6-digit passcode: `scrypt$<salt_base64url>$<hash_base64url>`. Takes precedence over `PASSCODE`. |
| `AUTH_SECRET` | Yes | Long random secret for signing session cookies. |
| `ICS_URL` | One of `ICS_URL`/`ICS_URLS`/`ICS_URL_ENC` | Private ICS feed URL. |
| `ICS_URLS` | One of `ICS_URL`/`ICS_URLS`/`ICS_URL_ENC` | Comma-separated private ICS feed URLs. |
| `ICS_URL_ENC` | No | Encrypted ICS URL(s): `v1.<iv_base64url>.<tag_base64url>.<ciphertext_base64url>` (AES-256-GCM, key derived from `AUTH_SECRET` via HKDF-SHA256). The encrypted plaintext may contain comma-separated URLs. |
| `CAL_TOKEN` | Yes for GitHub Pages static build | Long random token used to encrypt the static event payload and decrypt it in the browser (`?token=<token>`). Not used by the Vercel API. |
| `UPSTASH_REDIS_REST_URL` | No | Upstash Redis REST endpoint. |
| `UPSTASH_REDIS_REST_TOKEN` | No | Upstash Redis REST token. |
| `PORT` | No | Local dev port (default `3000`). |
| `HOST` | No | Local dev bind host (default `127.0.0.1`). |

When `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are both set, rate-limit keys are stored in Redis via the REST API. Otherwise an in-memory `Map` is used.

### Hashing the passcode

To avoid storing the plaintext 6-digit passcode in Vercel environment variables, store a scrypt hash in `PASSCODE_HASH`:

```bash
node scripts/hash-passcode.js 123456
# prints: scrypt$<salt_base64url>$<hash_base64url>
```

Copy the printed value into `PASSCODE_HASH`. The hash uses scrypt (`N=16384`, `r=8`, `p=1`, key length 32) with a random salt. If `PASSCODE_HASH` is set, it takes precedence over `PASSCODE`; login verifies the 6-digit candidate with scrypt and a timing-safe comparison. A malformed `PASSCODE_HASH` fails closed (no login succeeds). `PASSCODE` remains supported as a plaintext development fallback when `PASSCODE_HASH` is unset.

### Encrypting ICS URLs

To avoid storing the private Google Calendar URL in plaintext in Vercel environment variables, encrypt it with `AUTH_SECRET`:

```bash
AUTH_SECRET='your-auth-secret' node scripts/encrypt-ics.js 'https://example.com/private-family.ics'
# For multiple feeds, pass a comma-separated list as a single argument:
AUTH_SECRET='your-auth-secret' node scripts/encrypt-ics.js 'https://example.com/a.ics,https://example.com/b.ics'
```

Copy the printed `v1....` value into `ICS_URL_ENC`. Decryption uses `AUTH_SECRET`; if `AUTH_SECRET` is missing or decryption fails, the server fails closed and loads no ICS URLs (the events endpoint returns `calendar_not_configured`). `ICS_URL` and `ICS_URLS` continue to work as before.

## API

### `POST /api/login`

Request body: `{ "code": "123456" }`

- `200 { "ok": true }` with `Set-Cookie: famcal_session=...`
- `401 { "error": "invalid" }` on wrong/malformed code (with a 300–500 ms delay)
- `429 { "error": "locked", "retryAfter": <seconds> }` when locked or the success cap is reached

### `POST /api/logout`

- `200 { "ok": true }` and clears the `famcal_session` cookie.

### `GET /api/events`

Requires a valid `famcal_session` cookie.

- `200 { "events": [ ... ] }` sorted by start time, with `Cache-Control: private, max-age=60`
- `401 { "error": "unauthorized" }` without a valid session
- `500 { "error": "calendar_not_configured" }` when no ICS feed URL is configured
- `502 { "error": "calendar_unavailable" }` when all configured feeds fail to load

Each event has the shape:

```json
{
  "id": "unique-id",
  "title": "Event title",
  "start": "2026-01-15T09:00:00.000Z",
  "end": "2026-01-15T09:30:00.000Z",
  "allDay": false,
  "location": "Kitchen",
  "description": "Details",
  "calendar": "Family"
}
```

All-day events use `allDay: true` and `YYYY-MM-DD` values for `start` and `end`.

## Security notes

- Session cookie: `famcal_session` with `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`.
- Token payload is `{ iat, exp }` and expires after 7 days.
- Rate-limit keys:
  - `famcal:rl:lock:<ip>` (TTL 1800s)
  - `famcal:rl:fail:<ip>` (TTL 900s)
  - `famcal:rl:ok:<ip>` (TTL 900s)
- Client IP is the first address in `x-forwarded-for`, falling back to the socket address.
- `PASSCODE`, `PASSCODE_HASH`, `AUTH_SECRET`, Upstash credentials, ICS URLs, and `ICS_URL_ENC` ciphertext/plaintext are never logged or returned. Only the `X-WR-CALNAME` calendar name (or a generic `calendar-N` label) is exposed.
- Security headers are configured in `vercel.json` and API responses are `no-store` except event responses.

## Local development

```bash
npm start
# or
node scripts/local-dev.js
```

The server listens on `http://127.0.0.1:3000` by default, routes `/api/login`, `/api/logout`, and `/api/events`, and serves static files from `../public` when present. It loads `.env` from the repository root if the file exists.

## Tests

```bash
npm test
```

The suite uses Node's built-in test runner and covers authentication/token/cookie behavior, timing-safe passcode checks, rate limiting (in-memory and mocked Upstash REST), ICS parsing, RRULE expansion, TZID/DST handling, all-day events, and API integration.

## GitHub Pages static deployment

The repository can also publish a fully static, encrypted copy of the calendar to GitHub Pages. The workflow in `.github/workflows/pages.yml` runs on pushes to `main`, every 30 minutes, and on manual `workflow_dispatch`.

### How it works

- `scripts/build-gh-pages.js` fetches the private ICS feed(s) from `ICS_URL` (or comma-separated `ICS_URLS`) and expands events over the same rolling window (`now - 30 days` through `now + 180 days`) using `lib/ics.js`.
- It encrypts `{ updated_at, events }` with AES-256-GCM using a key derived from `CAL_TOKEN` via PBKDF2-SHA256 (150000 iterations, 16-byte random salt, 12-byte random IV, 32-byte key). The output envelope is `{ v: 1, kdf: "PBKDF2-SHA256", iterations: 150000, salt, iv, ct }`, with unpadded base64url fields and the 16-byte auth tag appended to `ct`.
- It copies all files from `gh-pages/` (`index.html`, `style.css`, `app.js`) into `dist/` and writes `dist/data.enc.json`. The build fails with a clear message if `CAL_TOKEN`, `ICS_URL`/`ICS_URLS`, or `gh-pages/` is missing.
- The workflow verifies that `dist/data.enc.json` exists and is smaller than 2 MB before uploading `dist/` with `actions/upload-pages-artifact` and deploying with `actions/deploy-pages`.

### Setup

1. Generate a long random token (do not use the 6-digit passcode):
   ```bash
   openssl rand -base64 32
   ```
2. In the GitHub repository, open **Settings → Secrets and variables → Actions** and add:
   - `ICS_URL` — the private ICS feed URL (or comma-separated URLs)
   - `CAL_TOKEN` — the long random token from step 1
3. In **Settings → Pages → Build and deployment**, set **Source** to **GitHub Actions**.
4. Push to `main`, run the workflow manually, or wait for the 30-minute schedule.
5. Open the calendar at:
   ```
   https://<user>.github.io/<repo>/?token=<token>
   ```

### Security warning

The published GitHub Pages site is static: anyone can download the HTML/JS and `data.enc.json` and attempt to guess `CAL_TOKEN` offline. The 6-digit family passcode is far too weak for this threat model and must not be used as `CAL_TOKEN`; use a long random token (for example, 32+ random bytes encoded as base64url/hex). PBKDF2-SHA256 (150000 iterations) only slows guessing — the token's entropy is the primary protection. Treat the `?token=...` URL as a secret: it can appear in browser history, screenshots, and referrer logs. The frontend files are public; only the event payload is encrypted.

### Local static build

```bash
ICS_URL='https://example.com/private-family.ics' \
CAL_TOKEN='your-long-random-token' \
node scripts/build-gh-pages.js
```

This writes `dist/index.html`, `dist/style.css`, `dist/app.js`, and `dist/data.enc.json` and prints the event count, output directory, and encrypted file size without printing the token or ICS URL.

## Deploying to Vercel

1. Set the required environment variables in the Vercel project.
2. Deploy the repository. `api/login.js`, `api/logout.js`, and `api/events.js` are exposed as serverless functions using the Node.js 22.x runtime.
3. Configure Upstash Redis REST credentials if you want rate limits shared across serverless instances.
