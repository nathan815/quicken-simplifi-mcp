import fs from "node:fs";
import path from "node:path";

import BetterSqlite3 from "better-sqlite3";

import type {
  Account,
  Category,
  SimplifiTokenRow,
  SimplifiTokenSet,
  SyncState,
  Tag,
  Transaction,
  TransactionFilters,
  TransactionPage,
} from "../types.js";
import { decodeCursor, encodeCursor, likeContains, nowIso, sha256Base64Url } from "../utils.js";

// Upcoming bills/subscriptions Simplifi projects from a schedule (up to a year ahead). Once one
// really posts, its source becomes SCHEDULED_TRANSACTION, which must stay visible.
const NOT_PENDING_SCHEDULED =
  "COALESCE(json_extract(raw_json, '$.source'), '') <> 'SCHEDULED_TRANSACTION_PENDING'";

// The name shown for a transaction; must match displayPayee() in services/compact-transaction.ts.
const MERCHANT = "COALESCE(NULLIF(renamed_payee,''), NULLIF(payee,''), NULLIF(ml_inferred_payee,''))";

export interface TransactionQuery extends TransactionFilters {
  cursor?: string;
  limit: number;
}

export interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  expiresAt: string;
}

export interface AuthorizationCodeRow {
  codeHash: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  expiresAt: string;
  consumedAt?: string;
  createdAt: string;
}

export interface RefreshTokenRecord {
  token: string;
  clientId: string;
  scope?: string;
  expiresAt: string;
}

export interface RefreshTokenRow {
  tokenHash: string;
  clientId: string;
  scope?: string;
  expiresAt: string;
  revokedAt?: string;
  createdAt: string;
}

interface RawJsonRow {
  raw_json: string;
}

interface CountRow {
  count: number;
}

interface MerchantRow {
  merchant: string;
  count: number;
}

interface CoaSuggestionRow {
  coa_type: string | null;
  coa_id: string | null;
  count: number;
  category_name: string | null;
}

export interface ReferenceSyncState {
  id: number;
  categoriesLastAsOf?: string;
  categoriesLastSyncAt?: string;
  tagsLastAsOf?: string;
  tagsLastSyncAt?: string;
  lastError?: string;
}

export class DatabaseContext {
  private readonly db: any;

  public constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new BetterSqlite3(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.migrate();
  }

  public close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS simplifi_tokens (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        access_token TEXT NOT NULL,
        access_token_expires_at TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        refresh_token_expires_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        date_on_after TEXT,
        last_as_of TEXT,
        last_full_sync_at TEXT,
        last_sync_at TEXT,
        sync_status TEXT,
        last_error TEXT
      );

      INSERT OR IGNORE INTO sync_state (id) VALUES (1);

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        posted_on TEXT,
        modified_at TEXT,
        user_modified_at TEXT,
        account_id TEXT,
        payee TEXT,
        renamed_payee TEXT,
        memo TEXT,
        ml_inferred_payee TEXT,
        amount REAL,
        state TEXT,
        known_category_id TEXT,
        coa_type TEXT,
        coa_id TEXT,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_posted_on ON transactions (posted_on DESC);
      CREATE INDEX IF NOT EXISTS idx_transactions_modified_at ON transactions (modified_at DESC);
      CREATE INDEX IF NOT EXISTS idx_transactions_account_id ON transactions (account_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_payee ON transactions (payee);
      CREATE INDEX IF NOT EXISTS idx_transactions_amount ON transactions (amount);

      CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT,
        code_challenge TEXT,
        code_challenge_method TEXT,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scope TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT,
        category_type TEXT,
        usage_type TEXT,
        modified_at TEXT,
        raw_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_categories_name ON categories (name);
      CREATE INDEX IF NOT EXISTS idx_categories_parent_id ON categories (parent_id);

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT,
        type TEXT,
        modified_at TEXT,
        raw_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tags_name ON tags (name);

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT,
        type TEXT,
        modified_at TEXT,
        raw_json TEXT NOT NULL,
        cached_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_accounts_name ON accounts (name);

      CREATE TABLE IF NOT EXISTS simplifi_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reference_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        categories_last_as_of TEXT,
        categories_last_sync_at TEXT,
        tags_last_as_of TEXT,
        tags_last_sync_at TEXT,
        last_error TEXT
      );
      INSERT OR IGNORE INTO reference_sync_state (id) VALUES (1);
    `);
  }

  public getSimplifiTokens(): SimplifiTokenRow | null {
    const row = this.db
      .prepare(
        `
          SELECT
            access_token,
            access_token_expires_at,
            refresh_token,
            refresh_token_expires_at,
            updated_at
          FROM simplifi_tokens
          WHERE id = 1
        `,
      )
      .get() as
      | {
          access_token: string;
          access_token_expires_at: string;
          refresh_token: string;
          refresh_token_expires_at: string | null;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      accessToken: row.access_token,
      accessTokenExpiresAt: row.access_token_expires_at,
      refreshToken: row.refresh_token,
      refreshTokenExpiresAt: row.refresh_token_expires_at ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  public deleteSimplifiTokens(): void {
    this.db.prepare("DELETE FROM simplifi_tokens WHERE id = 1").run();
  }

  public saveSimplifiTokens(tokens: SimplifiTokenSet): void {
    this.db
      .prepare(
        `
          INSERT INTO simplifi_tokens (
            id,
            access_token,
            access_token_expires_at,
            refresh_token,
            refresh_token_expires_at,
            updated_at
          ) VALUES (1, @accessToken, @accessTokenExpiresAt, @refreshToken, @refreshTokenExpiresAt, @updatedAt)
          ON CONFLICT(id) DO UPDATE SET
            access_token = excluded.access_token,
            access_token_expires_at = excluded.access_token_expires_at,
            refresh_token = excluded.refresh_token,
            refresh_token_expires_at = excluded.refresh_token_expires_at,
            updated_at = excluded.updated_at
        `,
      )
      .run({
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: tokens.accessTokenExpiresAt,
        refreshToken: tokens.refreshToken,
        refreshTokenExpiresAt: tokens.refreshTokenExpiresAt ?? null,
        updatedAt: nowIso(),
      });
  }

  public getDatasetId(): string | null {
    const row = this.db.prepare(`SELECT value FROM simplifi_config WHERE key = 'dataset_id'`).get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  public getAccountFingerprint(): string | null {
    const row = this.db.prepare(`SELECT value FROM simplifi_config WHERE key = 'account_fingerprint'`).get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  public saveAccountFingerprint(fingerprint: string): void {
    this.db.prepare(`INSERT INTO simplifi_config (key, value) VALUES ('account_fingerprint', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(fingerprint);
  }

  public hasCachedData(): boolean {
    return this.db.prepare(`SELECT 1 FROM transactions LIMIT 1`).get() !== undefined;
  }

  /**
   * Drop everything cached from a Simplifi account (data, sync cursors, dataset id) so it can be
   * re-synced. Keeps Simplifi tokens and OAuth state.
   */
  public resetAccountData(): void {
    const run = this.db.transaction(() => {
      this.db.exec(`
        DELETE FROM transactions;
        DELETE FROM categories;
        DELETE FROM tags;
        DELETE FROM accounts;
        DELETE FROM simplifi_config WHERE key IN ('dataset_id', 'accounts_last_sync_at');
        UPDATE sync_state SET date_on_after = NULL, last_as_of = NULL, last_full_sync_at = NULL,
          last_sync_at = NULL, sync_status = NULL, last_error = NULL WHERE id = 1;
        UPDATE reference_sync_state SET categories_last_as_of = NULL, categories_last_sync_at = NULL,
          tags_last_as_of = NULL, tags_last_sync_at = NULL, last_error = NULL WHERE id = 1;
      `);
    });
    run();
  }

  public clearDatasetId(): void {
    this.db.prepare(`DELETE FROM simplifi_config WHERE key = 'dataset_id'`).run();
  }

  public saveDatasetId(id: string): void {
    this.db.prepare(`INSERT INTO simplifi_config (key, value) VALUES ('dataset_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(id);
  }

  public getSyncState(): SyncState {
    const row = this.db
      .prepare(
        `
          SELECT
            id,
            date_on_after,
            last_as_of,
            last_full_sync_at,
            last_sync_at,
            sync_status,
            last_error
          FROM sync_state
          WHERE id = 1
        `,
      )
      .get() as
      | {
          id: number;
          date_on_after: string | null;
          last_as_of: string | null;
          last_full_sync_at: string | null;
          last_sync_at: string | null;
          sync_status: string | null;
          last_error: string | null;
        }
      | undefined;

    if (!row) {
      return { id: 1 };
    }

    return {
      id: row.id,
      dateOnAfter: row.date_on_after ?? undefined,
      lastAsOf: row.last_as_of ?? undefined,
      lastFullSyncAt: row.last_full_sync_at ?? undefined,
      lastSyncAt: row.last_sync_at ?? undefined,
      syncStatus: row.sync_status ?? undefined,
      lastError: row.last_error ?? undefined,
    };
  }

  public updateSyncState(patch: Partial<SyncState>): void {
    const current = this.getSyncState();
    const next: SyncState = {
      ...current,
      ...patch,
      id: 1,
    };

    this.db
      .prepare(
        `
          UPDATE sync_state
          SET
            date_on_after = @dateOnAfter,
            last_as_of = @lastAsOf,
            last_full_sync_at = @lastFullSyncAt,
            last_sync_at = @lastSyncAt,
            sync_status = @syncStatus,
            last_error = @lastError
          WHERE id = 1
        `,
      )
      .run({
        dateOnAfter: next.dateOnAfter ?? null,
        lastAsOf: next.lastAsOf ?? null,
        lastFullSyncAt: next.lastFullSyncAt ?? null,
        lastSyncAt: next.lastSyncAt ?? null,
        syncStatus: next.syncStatus ?? null,
        lastError: next.lastError ?? null,
      });
  }

  public upsertTransactions(transactions: Transaction[]): void {
    if (transactions.length === 0) {
      return;
    }

    const statement = this.db.prepare(`
      INSERT INTO transactions (
        id,
        posted_on,
        modified_at,
        user_modified_at,
        account_id,
        payee,
        renamed_payee,
        memo,
        ml_inferred_payee,
        amount,
        state,
        known_category_id,
        coa_type,
        coa_id,
        is_deleted,
        raw_json,
        cached_at
      ) VALUES (
        @id,
        @postedOn,
        @modifiedAt,
        @userModifiedAt,
        @accountId,
        @payee,
        @renamedPayee,
        @memo,
        @mlInferredPayee,
        @amount,
        @state,
        @knownCategoryId,
        @coaType,
        @coaId,
        @isDeleted,
        @rawJson,
        @cachedAt
      )
      ON CONFLICT(id) DO UPDATE SET
        posted_on = excluded.posted_on,
        modified_at = excluded.modified_at,
        user_modified_at = excluded.user_modified_at,
        account_id = excluded.account_id,
        payee = excluded.payee,
        renamed_payee = excluded.renamed_payee,
        memo = excluded.memo,
        ml_inferred_payee = excluded.ml_inferred_payee,
        amount = excluded.amount,
        state = excluded.state,
        known_category_id = excluded.known_category_id,
        coa_type = excluded.coa_type,
        coa_id = excluded.coa_id,
        is_deleted = excluded.is_deleted,
        raw_json = excluded.raw_json,
        cached_at = excluded.cached_at
    `);

    const run = this.db.transaction((items: Transaction[]) => {
      const cachedAt = nowIso();
      for (const item of items) {
        statement.run({
          id: item.id,
          postedOn: typeof item.postedOn === "string" ? item.postedOn : null,
          modifiedAt: typeof item.modifiedAt === "string" ? item.modifiedAt : null,
          userModifiedAt: typeof item.userModifiedAt === "string" ? item.userModifiedAt : null,
          accountId: typeof item.accountId === "string" ? item.accountId : null,
          payee: typeof item.payee === "string" ? item.payee : null,
          renamedPayee: typeof item.renamedPayee === "string" ? item.renamedPayee : null,
          memo: typeof item.memo === "string" ? item.memo : null,
          mlInferredPayee: typeof item.mlInferredPayee === "string" ? item.mlInferredPayee : null,
          amount: typeof item.amount === "number" ? item.amount : null,
          state: typeof item.state === "string" ? item.state : null,
          knownCategoryId: typeof item.knownCategoryId === "string" ? item.knownCategoryId : null,
          coaType: typeof item.coa?.type === "string" ? item.coa.type : null,
          coaId: typeof item.coa?.id === "string" ? item.coa.id : null,
          isDeleted: item.isDeleted ? 1 : 0,
          rawJson: JSON.stringify(item),
          cachedAt,
        });
      }
    });

    run(transactions);
  }

  public getTransactionById(id: string): Transaction | null {
    const row = this.db.prepare(`SELECT raw_json FROM transactions WHERE id = ?`).get(id) as RawJsonRow | undefined;
    if (!row) {
      return null;
    }

    return JSON.parse(row.raw_json) as Transaction;
  }

  public listTransactions(query: TransactionQuery): TransactionPage {
    return this.queryTransactions(query);
  }

  public listUncategorizedTransactions(query: TransactionQuery): TransactionPage {
    return this.queryTransactions(query, [
      "(coa_type IS NULL OR UPPER(coa_type) = 'UNCATEGORIZED' OR coa_id = '0')",
      // Dividends, trades etc. are never categorized in Simplifi.
      "COALESCE(json_extract(raw_json, '$.type'), '') <> 'INVESTMENT'",
    ]);
  }

  public searchTransactions(query: TransactionQuery & { searchTerm: string }): TransactionPage {
    return this.queryTransactions(query);
  }

  private queryTransactions(query: TransactionQuery & { searchTerm?: string }, extraWhere: string[] = []): TransactionPage {
    const offset = decodeCursor(query.cursor);
    const limit = Math.min(Math.max(query.limit, 1), 200);

    const where: string[] = [...extraWhere];
    const values: unknown[] = [];
    const add = (condition: string, ...params: unknown[]) => {
      where.push(condition);
      values.push(...params);
    };

    const accountIds = [...(query.accountIds ?? []), ...(query.accountId ? [query.accountId] : [])];
    if (accountIds.length > 0) add(`account_id IN (${accountIds.map(() => "?").join(", ")})`, ...accountIds);
    if (query.dateFrom) add("posted_on >= ?", query.dateFrom);
    if (query.dateTo) add("posted_on <= ?", query.dateTo);
    if (typeof query.minAmount === "number") add("amount >= ?", query.minAmount);
    if (typeof query.maxAmount === "number") add("amount <= ?", query.maxAmount);
    if (query.state) add("state = ? COLLATE NOCASE", query.state);
    if (query.merchant) add(`${MERCHANT} LIKE ? ESCAPE '\\'`, likeContains(query.merchant));
    if (query.categoryId) {
      // coa_id is only a category id for CATEGORY rows; transfers hold an account id there.
      add(
        query.includeSubcategories
          ? `coa_type = 'CATEGORY' AND coa_id IN (
              WITH RECURSIVE tree(id) AS (
                SELECT ? UNION SELECT categories.id FROM categories JOIN tree ON categories.parent_id = tree.id
              ) SELECT id FROM tree
            )`
          : "coa_type = 'CATEGORY' AND coa_id = ?",
        query.categoryId,
      );
    }
    if (query.tagId) {
      add(
        `EXISTS (
          SELECT 1 FROM json_each(transactions.raw_json, '$.tags') AS tag_item
          WHERE json_extract(tag_item.value, '$.id') = ?
        )`,
        query.tagId,
      );
    }
    if (!query.includeDeleted) add("is_deleted = 0");
    if (!query.includeScheduled) add(NOT_PENDING_SCHEDULED);

    const searchTerm = query.searchTerm;
    if (searchTerm && searchTerm.trim().length > 0) {
      const columns = ["payee", "renamed_payee", "memo", "ml_inferred_payee"];
      add(
        `(${columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`,
        ...columns.map(() => likeContains(searchTerm)),
      );
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const total = (this.db.prepare(`SELECT COUNT(*) AS count FROM transactions ${whereClause}`).get(...values) as CountRow)
      .count;

    const sql = `
      SELECT raw_json
      FROM transactions
      ${whereClause}
      ORDER BY posted_on DESC, id DESC
      LIMIT ? OFFSET ?
    `;

    const rows = this.db.prepare(sql).all(...values, limit + 1, offset) as RawJsonRow[];
    const hasNext = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => JSON.parse(row.raw_json) as Transaction);

    return {
      items,
      total,
      nextCursor: hasNext ? encodeCursor(offset + limit) : undefined,
    };
  }

  public saveAuthorizationCode(record: AuthorizationCodeRecord): void {
    this.db
      .prepare(
        `
          INSERT INTO oauth_authorization_codes (
            code_hash,
            client_id,
            redirect_uri,
            scope,
            code_challenge,
            code_challenge_method,
            expires_at,
            consumed_at,
            created_at
          ) VALUES (
            @codeHash,
            @clientId,
            @redirectUri,
            @scope,
            @codeChallenge,
            @codeChallengeMethod,
            @expiresAt,
            NULL,
            @createdAt
          )
        `,
      )
      .run({
        codeHash: sha256Base64Url(record.code),
        clientId: record.clientId,
        redirectUri: record.redirectUri,
        scope: record.scope ?? null,
        codeChallenge: record.codeChallenge ?? null,
        codeChallengeMethod: record.codeChallengeMethod ?? null,
        expiresAt: record.expiresAt,
        createdAt: nowIso(),
      });
  }

  public consumeAuthorizationCode(code: string): AuthorizationCodeRow | null {
    const codeHash = sha256Base64Url(code);

    const row = this.db
      .prepare(
        `
          SELECT
            code_hash,
            client_id,
            redirect_uri,
            scope,
            code_challenge,
            code_challenge_method,
            expires_at,
            consumed_at,
            created_at
          FROM oauth_authorization_codes
          WHERE code_hash = ?
        `,
      )
      .get(codeHash) as
      | {
          code_hash: string;
          client_id: string;
          redirect_uri: string;
          scope: string | null;
          code_challenge: string | null;
          code_challenge_method: string | null;
          expires_at: string;
          consumed_at: string | null;
          created_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    if (row.consumed_at !== null) {
      return null;
    }

    this.db
      .prepare(`UPDATE oauth_authorization_codes SET consumed_at = ? WHERE code_hash = ?`)
      .run(nowIso(), codeHash);

    return {
      codeHash: row.code_hash,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      scope: row.scope ?? undefined,
      codeChallenge: row.code_challenge ?? undefined,
      codeChallengeMethod: row.code_challenge_method ?? undefined,
      expiresAt: row.expires_at,
      consumedAt: undefined,
      createdAt: row.created_at,
    };
  }

  public saveRefreshToken(record: RefreshTokenRecord): void {
    this.db
      .prepare(
        `
          INSERT INTO oauth_refresh_tokens (
            token_hash,
            client_id,
            scope,
            expires_at,
            revoked_at,
            created_at
          ) VALUES (
            @tokenHash,
            @clientId,
            @scope,
            @expiresAt,
            NULL,
            @createdAt
          )
        `,
      )
      .run({
        tokenHash: sha256Base64Url(record.token),
        clientId: record.clientId,
        scope: record.scope ?? null,
        expiresAt: record.expiresAt,
        createdAt: nowIso(),
      });
  }

  public getRefreshToken(token: string): RefreshTokenRow | null {
    const row = this.db
      .prepare(
        `
          SELECT
            token_hash,
            client_id,
            scope,
            expires_at,
            revoked_at,
            created_at
          FROM oauth_refresh_tokens
          WHERE token_hash = ?
        `,
      )
      .get(sha256Base64Url(token)) as
      | {
          token_hash: string;
          client_id: string;
          scope: string | null;
          expires_at: string;
          revoked_at: string | null;
          created_at: string;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      tokenHash: row.token_hash,
      clientId: row.client_id,
      scope: row.scope ?? undefined,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at ?? undefined,
      createdAt: row.created_at,
    };
  }

  public revokeRefreshToken(token: string): void {
    this.db
      .prepare(`UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ?`)
      .run(nowIso(), sha256Base64Url(token));
  }

  public revokeAllOAuthRefreshTokens(): void {
    this.db
      .prepare(`UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE revoked_at IS NULL`)
      .run(nowIso());
  }

  public getReferenceSyncState(): ReferenceSyncState {
    const row = this.db
      .prepare(
        `
          SELECT
            id,
            categories_last_as_of,
            categories_last_sync_at,
            tags_last_as_of,
            tags_last_sync_at,
            last_error
          FROM reference_sync_state
          WHERE id = 1
        `,
      )
      .get() as
      | {
          id: number;
          categories_last_as_of: string | null;
          categories_last_sync_at: string | null;
          tags_last_as_of: string | null;
          tags_last_sync_at: string | null;
          last_error: string | null;
        }
      | undefined;

    if (!row) {
      return { id: 1 };
    }

    return {
      id: row.id,
      categoriesLastAsOf: row.categories_last_as_of ?? undefined,
      categoriesLastSyncAt: row.categories_last_sync_at ?? undefined,
      tagsLastAsOf: row.tags_last_as_of ?? undefined,
      tagsLastSyncAt: row.tags_last_sync_at ?? undefined,
      lastError: row.last_error ?? undefined,
    };
  }

  public updateReferenceSyncState(patch: Partial<ReferenceSyncState>): void {
    const current = this.getReferenceSyncState();
    const next: ReferenceSyncState = { ...current, ...patch, id: 1 };

    this.db
      .prepare(
        `
          UPDATE reference_sync_state
          SET
            categories_last_as_of = @categoriesLastAsOf,
            categories_last_sync_at = @categoriesLastSyncAt,
            tags_last_as_of = @tagsLastAsOf,
            tags_last_sync_at = @tagsLastSyncAt,
            last_error = @lastError
          WHERE id = 1
        `,
      )
      .run({
        categoriesLastAsOf: next.categoriesLastAsOf ?? null,
        categoriesLastSyncAt: next.categoriesLastSyncAt ?? null,
        tagsLastAsOf: next.tagsLastAsOf ?? null,
        tagsLastSyncAt: next.tagsLastSyncAt ?? null,
        lastError: next.lastError ?? null,
      });
  }

  public upsertCategories(categories: Category[]): void {
    if (categories.length === 0) {
      return;
    }

    const statement = this.db.prepare(`
      INSERT INTO categories (
        id,
        parent_id,
        name,
        category_type,
        usage_type,
        modified_at,
        raw_json,
        cached_at
      ) VALUES (
        @id,
        @parentId,
        @name,
        @categoryType,
        @usageType,
        @modifiedAt,
        @rawJson,
        @cachedAt
      )
      ON CONFLICT(id) DO UPDATE SET
        parent_id = excluded.parent_id,
        name = excluded.name,
        category_type = excluded.category_type,
        usage_type = excluded.usage_type,
        modified_at = excluded.modified_at,
        raw_json = excluded.raw_json,
        cached_at = excluded.cached_at
    `);

    const run = this.db.transaction((items: Category[]) => {
      const cachedAt = nowIso();
      for (const item of items) {
        const id = typeof item.id === "string" ? item.id : "";
        if (!id) {
          continue;
        }

        statement.run({
          id,
          parentId: typeof item.parentId === "string" ? item.parentId : null,
          name: typeof item.name === "string" ? item.name : null,
          categoryType: typeof item.categoryType === "string" ? item.categoryType : null,
          usageType: typeof item.usageType === "string" ? item.usageType : null,
          modifiedAt: typeof item.modifiedAt === "string" ? item.modifiedAt : null,
          rawJson: JSON.stringify(item),
          cachedAt,
        });
      }
    });

    run(categories);
  }

  public listCategories(query?: { search?: string; limit?: number }): Category[] {
    return this.listReference<Category>("categories", query);
  }

  private listReference<T>(table: "categories" | "tags" | "accounts", query?: { search?: string; limit?: number }): T[] {
    const limit = Math.min(Math.max(query?.limit ?? 5000, 1), 5000);
    const search = query?.search?.trim();

    const rows = this.db
      .prepare(`SELECT raw_json FROM ${table} ${search ? "WHERE name LIKE ? ESCAPE '\\'" : ""} ORDER BY name ASC LIMIT ?`)
      .all(...(search ? [likeContains(search)] : []), limit) as RawJsonRow[];
    return rows.map((row) => JSON.parse(row.raw_json) as T);
  }

  public getCategoryById(id: string): Category | null {
    const row = this.db.prepare(`SELECT raw_json FROM categories WHERE id = ?`).get(id) as RawJsonRow | undefined;
    return row ? (JSON.parse(row.raw_json) as Category) : null;
  }

  public upsertTags(tags: Tag[]): void {
    if (tags.length === 0) {
      return;
    }

    const statement = this.db.prepare(`
      INSERT INTO tags (
        id,
        name,
        type,
        modified_at,
        raw_json,
        cached_at
      ) VALUES (
        @id,
        @name,
        @type,
        @modifiedAt,
        @rawJson,
        @cachedAt
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        type = excluded.type,
        modified_at = excluded.modified_at,
        raw_json = excluded.raw_json,
        cached_at = excluded.cached_at
    `);

    const run = this.db.transaction((items: Tag[]) => {
      const cachedAt = nowIso();
      for (const item of items) {
        const id = typeof item.id === "string" ? item.id : "";
        if (!id) {
          continue;
        }

        statement.run({
          id,
          name: typeof item.name === "string" ? item.name : null,
          type: typeof item.type === "string" ? item.type : null,
          modifiedAt: typeof item.modifiedAt === "string" ? item.modifiedAt : null,
          rawJson: JSON.stringify(item),
          cachedAt,
        });
      }
    });

    run(tags);
  }

  public listTags(query?: { search?: string; limit?: number }): Tag[] {
    return this.listReference<Tag>("tags", query);
  }

  public getAccountsLastSyncAt(): string | null {
    const row = this.db.prepare(`SELECT value FROM simplifi_config WHERE key = 'accounts_last_sync_at'`).get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  public saveAccountsLastSyncAt(timestamp: string): void {
    this.db.prepare(`INSERT INTO simplifi_config (key, value) VALUES ('accounts_last_sync_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(timestamp);
  }

  public upsertAccounts(accounts: Account[]): void {
    if (accounts.length === 0) {
      return;
    }

    const statement = this.db.prepare(`
      INSERT INTO accounts (id, name, type, modified_at, raw_json, cached_at)
      VALUES (@id, @name, @type, @modifiedAt, @rawJson, @cachedAt)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        type = excluded.type,
        modified_at = excluded.modified_at,
        raw_json = excluded.raw_json,
        cached_at = excluded.cached_at
    `);

    const run = this.db.transaction((items: Account[]) => {
      const cachedAt = nowIso();
      for (const item of items) {
        const id = typeof item.id === "string" ? item.id : "";
        if (!id) {
          continue;
        }

        statement.run({
          id,
          name: typeof item.name === "string" ? item.name : null,
          type: typeof item.type === "string" ? item.type : typeof item.accountType === "string" ? item.accountType : null,
          modifiedAt: typeof item.modifiedAt === "string" ? item.modifiedAt : null,
          rawJson: JSON.stringify(item),
          cachedAt,
        });
      }
    });

    run(accounts);
  }

  public listAccounts(query?: { limit?: number }): Account[] {
    return this.listReference<Account>("accounts", query);
  }

  public searchMerchants(query: { q: string; limit?: number; includeDeleted?: boolean }): Array<{ merchant: string; count: number }> {
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 200);

    const values: unknown[] = [];
    const where: string[] = [
      "merchant IS NOT NULL",
      "merchant <> ''",
      "merchant LIKE ? ESCAPE '\\'",
    ];
    values.push(likeContains(query.q.trim()));

    if (!query.includeDeleted) {
      where.push("is_deleted = 0");
    }

    const sql = `
      WITH base AS (
        SELECT
          ${MERCHANT} AS merchant,
          is_deleted
        FROM transactions
        WHERE ${NOT_PENDING_SCHEDULED}
      )
      SELECT merchant, COUNT(*) AS count
      FROM base
      WHERE ${where.join(" AND ")}
      GROUP BY merchant
      ORDER BY count DESC, merchant ASC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...values, limit) as MerchantRow[];
    return rows.map((row) => ({ merchant: row.merchant, count: row.count }));
  }

  public suggestCategoriesForMerchant(input: {
    merchant: string;
    limit?: number;
    matchMode?: "exact" | "contains";
    includeDeleted?: boolean;
  }): Array<{ coaType: string; coaId: string; count: number; categoryName?: string }> {
    const merchant = input.merchant.trim();
    const limit = Math.min(Math.max(input.limit ?? 5, 1), 20);
    const matchMode = input.matchMode ?? "exact";

    const predicate =
      matchMode === "contains"
        ? "merchant LIKE ? ESCAPE '\\'"
        : "merchant = ? COLLATE NOCASE";

    const value = matchMode === "contains" ? likeContains(merchant) : merchant;

    const where: string[] = [
      "merchant IS NOT NULL",
      "merchant <> ''",
      predicate,
      "UPPER(coa_type) <> 'UNCATEGORIZED'",
      "coa_id <> '0'",
    ];

    if (!input.includeDeleted) {
      where.push("is_deleted = 0");
    }

    const sql = `
      WITH base AS (
        SELECT
          ${MERCHANT} AS merchant,
          coa_type,
          coa_id,
          is_deleted
        FROM transactions
        WHERE ${NOT_PENDING_SCHEDULED}
      ),
      grouped AS (
        SELECT coa_type, coa_id, COUNT(*) AS count
        FROM base
        WHERE ${where.join(" AND ")}
        GROUP BY coa_type, coa_id
      )
      SELECT
        grouped.coa_type,
        grouped.coa_id,
        grouped.count,
        categories.name AS category_name
      FROM grouped
      LEFT JOIN categories ON categories.id = grouped.coa_id
      ORDER BY grouped.count DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(value, limit) as CoaSuggestionRow[];
    return rows
      .filter((row) => typeof row.coa_type === "string" && typeof row.coa_id === "string")
      .map((row) => ({
        coaType: row.coa_type as string,
        coaId: row.coa_id as string,
        count: row.count,
        categoryName: row.category_name ?? undefined,
      }));
  }
}
