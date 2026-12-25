# Quicken Simplifi MCP Server

Single-user MCP server (Node.js + TypeScript) for Quicken Simplifi transactions.

It provides MCP tools:
- `list_transactions`
- `search_transactions`
- `get_transaction`
- `update_transaction`
- `categorize_transaction`
- `list_uncategorized_transactions`
- `search_merchants`
- `list_accounts` / `get_account` — account ids, names, balances and as-of dates
- `create_transaction` — post a new transaction to an account
- `list_categories` / `search_categories`
- `list_tags` / `search_tags`
- `create_tag` — create a Simplifi tag
- `suggest_categories_for_merchant`
- `tag_transaction` — add tags to a transaction (merges, does not remove existing)
- `untag_transaction` — remove specific tags from a transaction
- `set_transaction_tags` — replace all tags on a transaction
- `set_transaction_memo` — set or clear the memo/note on a transaction
- `list_transactions_by_tag` — list transactions filtered by tag ID or name

It includes:
- local transaction cache (SQLite)
- automatic full + incremental sync from Simplifi
- OAuth 2.0 (Authorization Code + PKCE, plus refresh tokens) to protect `/mcp`

## How It Works

### 1) Simplifi upstream auth
This server authenticates to Simplifi with:
- `SIMPLIFI_EMAIL`
- `SIMPLIFI_PASSWORD`

By default it uses the Simplifi web client values observed in HAR traffic:
- `SIMPLIFI_CLIENT_ID=acme_web`
- `SIMPLIFI_CLIENT_SECRET=BCDCxXwdWYcj@bK6`
- `SIMPLIFI_REDIRECT_URI=https://simplifi.quicken.com/login`

Runtime behavior:
1. Login with `/oauth/authorize` + `/oauth/token` to obtain tokens.
2. Persist access/refresh token in local SQLite.
3. Use refresh token automatically when access token expires.

### 2) MCP downstream auth
Your MCP clients authenticate to this server via OAuth 2.0:
- `GET /oauth/authorize`
- `POST /oauth/token`
- bearer access token on `Authorization: Bearer ...` for `/mcp`

This keeps Simplifi credentials/tokens server-side only.

### 3) Local cache and sync
- On first run, it does a full sync from Simplifi transactions.
- Background incremental sync runs every `SIMPLIFI_SYNC_INTERVAL_MS`.
- Tool calls also enforce freshness (`SIMPLIFI_MAX_STALE_MS`) before querying cache.

## Project Layout

- `src/index.ts`: app bootstrap
- `src/http/server.ts`: HTTP server, OAuth endpoints, MCP transport
- `src/mcp/server.ts`: MCP tool definitions
- `src/services/transaction-tool-service.ts`: tool behavior
- `src/simplifi/*`: Simplifi auth + API client
- `src/sync/sync-service.ts`: sync orchestration
- `src/db/database.ts`: SQLite schema + repository methods

## Requirements

- Node.js 20+
- Yarn 1.x

## Setup

1. Install dependencies

```bash
yarn install
```

2. Create env file

```bash
cp .env.example .env
```

3. Fill required variables in `.env`

Required minimum (one of):
- `OAUTH_JWT_SECRET` — for OAuth clients such as Claude.ai. Signing in happens in the browser at `/oauth/authorize` with your Quicken email and password; no Simplifi credentials are stored on disk. Redirects fail closed: with `OAUTH_ALLOWED_REDIRECT_URIS` unset, only `https://claude.ai/api/mcp/auth/callback`, `https://claude.ai/api/mcp/auth_callback`, `claude://claude.ai/mcp-auth-callback/sdk` (Claude desktop), `https://agent.meta.ai/api/hatch/oauth/callback` (Meta Muse) and loopback URLs (`http://localhost`, `127.0.0.1`, `[::1]`, any port) are accepted. Set the allowlist explicitly for any other client.
- `MCP_API_KEY` — a static bearer token for clients that cannot run OAuth. This also enables the `/connect` login page. Keep `HOST` on a private interface.

Optional but recommended:
- `ALLOWED_EMAIL` (only this Quicken account may log in; otherwise any valid Quicken login replaces the stored session)
- `OAUTH_ALLOWED_REDIRECT_URIS` (comma-separated, matched exactly; replaces the defaults above, so include every callback you need)
- `SIMPLIFI_DATASET_ID` (auto-detected after login if unset)
- `PUBLIC_BASE_URL` (optional; URLs are otherwise derived from the request host. Pin it only if a proxy hides the real host or scheme)
- `CACHE_DB_PATH`

4. Run in development

```bash
yarn dev
```

5. Build and run production

```bash
yarn build
yarn start
```

## MCP Endpoint

- MCP URL: `https://<your-host>/mcp`
- OAuth authorize URL: `https://<your-host>/oauth/authorize`
- OAuth token URL: `https://<your-host>/oauth/token`

## Tool Contracts

### `list_transactions`
Inputs (all optional):
- `limit` (1-200, default 50)
- `cursor`
- `accountId`
- `dateFrom` (`YYYY-MM-DD`)
- `dateTo` (`YYYY-MM-DD`)
- `minAmount`
- `maxAmount`
- `includeDeleted`
- `includeScheduled` (default false; include upcoming scheduled bills/subscriptions that have not happened yet)
- `refresh`

If Simplifi cannot be reached, `list_transactions`, `search_transactions`, `get_transaction`, `list_uncategorized_transactions` and `search_merchants` return cached data with a `warning` field. If the first full sync has never completed, they return an error instead.

### `search_transactions`
Inputs:
- `query` (required)
- same optional filters as `list_transactions`

### `get_transaction`
Inputs:
- `transactionId` (required)
- `refreshOnMiss` (optional, default true)

### `update_transaction`
Inputs:
- `transactionId` (required)
- `patch` (required object)

`update_transaction` merges `patch` into the cached transaction, validates required Simplifi upsert fields, sends `PUT /transactions/{transactionId}`, then resyncs.

### `categorize_transaction`
Inputs:
- `transactionId` (required)
- `categoryId` (required)

Sets `coa.type=CATEGORY` and `coa.id=<categoryId>` via `update_transaction`.

### `list_uncategorized_transactions`
Inputs: same as `list_transactions`

Returns transactions that appear uncategorized (typically `coa.type=UNCATEGORIZED` or `coa.id=0`). Investment activity such as dividends is excluded.

### `search_merchants`
Inputs:
- `query` (required)
- `limit` (optional, 1-200)
- `includeDeleted` (optional)

Returns merchant name suggestions derived from cached transactions (grouped and counted).

### `list_accounts`
Inputs:
- `refresh` (optional)
- `limit` (optional, 1-5000)

Returns cached Simplifi accounts (id, name, type, balance, balanceAsOf) so the `accountId` on transactions can be mapped to an account name. Pass `refresh` for a live balance. Transaction results also include a read-only `accountName` field when the account is known.

### `get_account`
Inputs:
- `accountId` or `name` (exact match first, then substring; errors if ambiguous)
- `refresh` (optional)

Returns the account summary plus the raw Simplifi payload.

### `create_transaction`
Inputs:
- `accountId`, `date` (YYYY-MM-DD), `amount` (signed; negative = money out), `payee`
- `memo`, `categoryId` (optional)

Creates the transaction and returns its `transactionId`.

### `list_categories`
Inputs:
- `refresh` (optional)
- `limit` (optional, 1-5000)

### `search_categories`
Inputs:
- `query` (required)
- `refresh` (optional)
- `limit` (optional, 1-5000)

### `list_tags`
Inputs:
- `refresh` (optional)
- `limit` (optional, 1-5000)

### `search_tags`
Inputs:
- `query` (required)
- `refresh` (optional)
- `limit` (optional, 1-5000)

### `create_tag`
Inputs:
- `name` (required)

Creates a new Simplifi tag.

### `suggest_categories_for_merchant`
Inputs:
- `merchant` (required)
- `limit` (optional, 1-20)
- `matchMode` (optional: `exact` or `contains`)
- `refreshCategories` (optional)

Returns the most common categories historically used for that merchant in your cached transactions (joined to category names when available).

### `tag_transaction`
Inputs:
- `transactionId` (required)
- `tagIds` (required string array — list of tag IDs to add; unknown IDs are rejected)

Adds tags to a transaction without removing any existing tags. Use `list_tags` to get tag IDs first.

### `untag_transaction`
Inputs:
- `transactionId` (required)
- `tagIds` (required string array — tag IDs to remove)

### `set_transaction_tags`
Inputs:
- `transactionId` (required)
- `tagIds` (required string array — exact set of tag IDs; pass `[]` to clear all tags)

Replaces all tags on a transaction with the provided list.

### `set_transaction_memo`
Inputs:
- `transactionId` (required)
- `memo` (required string; pass `""` to clear the memo)

### `list_transactions_by_tag`
Inputs:
- `tagId` OR `tagName` (one required)
- same optional filters as `list_transactions`

Returns transactions that have the specified tag applied. Uses SQLite `json_each` to query the tags array in cached JSON.

## Production Deployment

### Option A: systemd (VM/bare-metal)

1. Build app:

```bash
yarn install --frozen-lockfile
yarn build
```

2. Run behind reverse proxy (Nginx/Caddy) with TLS.

3. Store `.env` outside repo and protect file permissions.

4. Use a `systemd` service that runs:

```bash
node /path/to/app/dist/index.js
```

### Option B: Docker

Build image:

```bash
docker build -t simplifi-mcp:latest .
```

Run container:

```bash
docker run -d \
  --name simplifi-mcp \
  --restart unless-stopped \
  -p 8787:8787 \
  --env-file .env \
  -v simplifi_mcp_data:/app/data \
  simplifi-mcp:latest
```

## Security Notes

- Treat `.env` as sensitive.
- Use a strong `OAUTH_JWT_SECRET` (32+ random bytes).
- Set `OAUTH_ALLOWED_REDIRECT_URIS` and `ALLOWED_EMAIL` in production.
- Put the server behind HTTPS.
- Restrict network access (firewall, VPN, or zero-trust access policy).

## Operational Notes

- Health endpoint: `GET /healthz`
- OAuth metadata:
  - `GET /.well-known/oauth-authorization-server`
  - `GET /.well-known/openid-configuration`
- Cache lives in SQLite at `CACHE_DB_PATH`.

## Troubleshooting

- `401 invalid_token` on `/mcp`:
  - token expired/invalid, re-run OAuth flow.
- Simplifi sync errors:
  - verify `SIMPLIFI_EMAIL`, `SIMPLIFI_PASSWORD`, and `SIMPLIFI_DATASET_ID`.
- Empty cache on first start:
  - initial full sync runs in background; wait, then retry tool call.
