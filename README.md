# spirit-tracker-api (Cloudflare Workers, KV and D1)

Small hobby API:

- Email + password signup/login
- Long-lived JWT auth (stateless, HS256)
- Shortlists, scores and tasted marks in D1; logins and settings in one KV namespace
- A second worker, `spirit-tracker-mcp`, lets Claude use a person's account (`src/mcp/`)
- UUID account IDs
- `details.public` toggles unauthenticated GET access

## Endpoints

### Public product search
`GET /v1/products`, `/v1/products/<sku>`, `/v1/stores`: no auth, any origin. Code: `src/public_api.ts`. Contract:
`docs/public-api.md` in the spirit-tracker repo, whose site deploy publishes the data. Check:
`node scripts/check_public_api.mjs <site-dir>/data/api/v1`.

### Auth
- `POST /signup` → `{ email, password }` → `{ token, userId }`
- `POST /login` → `{ email, password }` → `{ token, userId }`
- `GET /verify-email?token=` (the emailed link): a page asking for the sign-up password. `POST` with the right one verifies the account.
- `POST /password-reset/request` → `{ email }`, then `POST /password-reset/confirm` → `{ token, password }`. Also how an account made with
  Google or GitHub gets a password.

A password only starts working once its owner has shown they also own the mailbox. The first Google or GitHub sign-in on an unverified
account removes the password, because a stranger may have chosen it.

### Account resources
Route: `.../u/:uuid/:resource`

Resources:
- `details` (object, must include `public: boolean`)
- `favourites` (array of strings)
- `sampled` (array of strings)
- `stores` (array of strings — the user's saved "My Stores" set, i.e. store ids)
- `score` (object map `{ "someKey": number }`)

- `bottles` (GET only): `{ favourites, sampled, score }` in one request

Methods:
- `POST` (`favourites`, `sampled`, `score`): saves only the named bottles, e.g. `{ "sku": true, "sku2": false }`, or `{ "sku": 88, "sku2": null }` for `score`
- `GET`:
  - if `details.public === true` → no JWT required
  - else → requires `Authorization: Bearer <JWT>` with `sub === :uuid`
- `PUT`:
  - always requires JWT with `sub === :uuid`
  - replaces the whole JSON blob

### Connecting apps
`POST /connect/ticket` (signed in): a one-minute proof of identity for the MCP worker, signed with `CONNECT_SECRET`. Answers 503 until that secret is set.

## MCP worker

`src/mcp/`, config `wrangler.mcp.jsonc`, address `https://spirit-tracker-mcp.brennan-a53.workers.dev/mcp`. It is a separate worker so that a
fault in it cannot stop logins, alert emails or the scrape clock. Design and limits: `docs/mcp-plan.md` in the spirit-tracker repo.

- It reads the market from `market.bin`, which the site deploy builds.
- `WRITE_TOOLS` in `wrangler.mcp.jsonc`: `"off"` offers only the reading tools, `"on"` adds the ones that change shortlists and settings.
- `OAUTH_KV` holds connections. `AUTH_KV` and the D1 database are shared with the main worker.

## Tests (local, made-up accounts)

- `node scripts/check_bottles_store.mjs`: the shortlist store, against a local database.
- `node scripts/check_api_bottles.mjs`: the account routes.
- `node scripts/check_auth.mjs`: sign-up, verification, password reset and Google/GitHub sign-in.
- `node scripts/check_fresh.mjs`: listings the fast lane just saved (`/fresh`).
- `node scripts/check_mcp.mjs <site-dir>`: sign-in and every MCP tool, against a site data build.

## D1 layout

`migrations/0001_user_bottles.sql`. A person's lists are copied from KV the first time they are needed. The old KV lists are left alone and are not
kept up to date: before going back to a worker that reads them, run `node scripts/bottles_to_kv.mjs --write`,
and before returning to this one run `node scripts/bottles_from_kv.mjs --write`. The head of each script says exactly when.

## KV layout (single namespace)

- Email index: `auth/email/<normalizedEmail>`
  - value: `{ userId, pwHash, createdAt }`
- Account data:
  - `acct/<uuid>/details`
  - `acct/<uuid>/stores`
  - `acct/<uuid>/favourites`, `sampled`, `score`: copies from before the move to D1

Email normalization: `trim()` + lowercase.

## Local dev

1. Install deps:
   ```bash
   npm install
   ```
2. Create `.dev.vars` from the example:
   ```bash
   cp .dev.vars.example .dev.vars
   ```
3. Ensure KV namespace exists + patch `wrangler.toml` with IDs:
   ```bash
   export CLOUDFLARE_API_TOKEN=...
   export CLOUDFLARE_ACCOUNT_ID=...
   npm run kv:ensure
   ```
4. Run dev server:
   ```bash
   npm run dev
   ```

## GitHub Actions deploy

This repo includes an idempotent deploy workflow:

- installs deps
- ensures the KV namespace exists
- patches `wrangler.toml` with the namespace IDs
- deploys to `*.workers.dev`
- sets the Worker secret `JWT_SECRET`

### GitHub repository secrets

Required:
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `JWT_SECRET` (static; changing it invalidates existing tokens)
- `CONNECT_SECRET` for connecting apps (any long random text; it is set on both workers). Without it the MCP worker is not deployed.

The API token also needs permission to edit D1.

## Notes

- Passwords are salted + PBKDF2-hashed.
- No refresh tokens, no token revocation.
- Rate limits: Google and GitHub sign-in starts (per address), and the MCP worker (per person, per minute and per day).
