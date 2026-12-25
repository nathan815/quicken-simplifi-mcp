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
- `bulk_update_transactions` — preview, then apply, category/tag/memo changes to a list of transactions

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

All tools carry MCP annotations (`readOnlyHint`, and `destructiveHint` / `idempotentHint` on the ones that write), so clients can tell reads from writes.

### Transaction output

> **Changed default:** tools that return transactions used to return the full raw Simplifi payload, pretty-printed. They now return a compact form, and all tool output is single-line JSON. Pass `verbose: true` for the raw payload. The raw payload is exactly what Simplifi sent, so it no longer includes the added `accountName`.

Compact transactions look like this:

```json
{"id":"1001","date":"2026-01-15","payee":"Example Store","amount":-12.5,"accountId":"a1","accountName":"Example Card","categoryId":"c1","categoryName":"Groceries","tags":[{"id":"t1","name":"Trip"}],"memo":"Snacks","state":"CLEARED"}
```

- Empty fields are left out.
- `payee` is the renamed payee if there is one, otherwise the payee.
- Without a real category, `categoryId` is absent and `categoryName` is a bracketed label: `[Transfer]` (with `transferAccountId` and `transferAccountName` for the other account), `[Uncategorized]`, `[Balance adjustment]` or `[Unknown category]`.
- `scheduled: true` marks an upcoming entry that has not happened yet, `split: true` a split transaction and `isDeleted: true` a deleted one.
- Compact-only fields cannot be written back; `update_transaction` rejects a patch that contains them.

`verbose` is accepted by every tool that returns transactions, except `bulk_update_transactions`, which has its own output.

### `list_transactions`
Inputs (all optional):
- `limit` (1-200, default 50)
- `cursor`
- `accountId`, or `accountIds` for several accounts (if both are given, transactions in any of them match)
- `categoryId`, plus `includeSubcategories` to also match child categories at any depth. Categories inside a split are not matched.
- `tagId` or `tagName`
- `merchant` (part of the payee, case-insensitive)
- `state` (e.g. `CLEARED`, `PENDING`)
- `dateFrom` (`YYYY-MM-DD`)
- `dateTo` (`YYYY-MM-DD`)
- `minAmount` / `maxAmount` (signed; money out is negative)
- `includeDeleted`
- `includeScheduled` (default false; include upcoming scheduled bills/subscriptions that have not happened yet)
- `refresh`
- `verbose` (default false)

If Simplifi cannot be reached, `list_transactions`, `search_transactions`, `get_transaction`, `list_uncategorized_transactions`, `list_transactions_by_tag` and `search_merchants` return cached data with a `warning` field. If the first full sync has never completed, they return an error instead.

### `search_transactions`
Inputs:
- `query` (required)
- same optional filters as `list_transactions`

`%` and `_` are matched literally, here and in the category, tag and merchant searches.

### `get_transaction`
Inputs:
- `transactionId` (required)
- `refreshOnMiss` (optional, default true)

### `update_transaction`
Inputs:
- `transactionId` (required)
- `patch` (required object)

`update_transaction` merges `patch` into the cached transaction, validates required Simplifi upsert fields, sends `PUT /transactions/{transactionId}`, then updates the cached copy.

### `categorize_transaction`
Inputs:
- `transactionId` (required)
- `categoryId` (required)

Sets `coa.type=CATEGORY` and `coa.id=<categoryId>` via `update_transaction`.

### `list_uncategorized_transactions`
Inputs: same as `list_transactions`, except `categoryId` and `includeSubcategories`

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

Returns cached Simplifi accounts (id, name, type, balance, balanceAsOf) so the `accountId` on transactions can be mapped to an account name. Pass `refresh` for a live balance.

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

### `bulk_update_transactions`
Inputs:
- `transactionIds` (required, 1-100 ids; filters are deliberately not accepted)
- `categoryId`, `addTagIds`, `removeTagIds`, `memo` (at least one; `memo: ""` clears the memo)
- `apply` (default false)

Without `apply: true` this is a dry run: it returns `before` and `after` for each row that would change, and writes nothing.

Everything is validated before the first write. The whole call is rejected, listing every problem, if it contains an unknown transaction, category or tag, a deleted transaction, or a scheduled entry that has not happened yet. Setting a category also rejects transfers, balance adjustments and split transactions; use `categorize_transaction` if you really mean to change one.

When applying, up to 4 updates run at once and each row gets a `status`:
- `updated`
- `unchanged`: already in the wanted state, so nothing was sent
- `unconfirmed`: Simplifi accepted the request but its response carried an explanation or a failure-like status
- `failed`: see `error`
- `not_attempted`: the batch stopped after 5 failures in a row

`retryIds` lists the rows in the last three groups. Repeating the call with them is safe.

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
