import { randomUUID } from "node:crypto";

import { DatabaseContext, type TransactionQuery } from "../db/database.js";
import type { Account, Tag, TagRef, Transaction, TransactionFilters } from "../types.js";
import { deepMerge, isIsoDate } from "../utils.js";
import { SimplifiClient } from "../simplifi/client.js";
import { SyncService } from "../sync/sync-service.js";
import { ReferenceDataService } from "./reference-data-service.js";

export interface ListTransactionsInput extends TransactionFilters {
  limit?: number;
  cursor?: string;
  refresh?: boolean;
}

export interface SearchTransactionsInput extends TransactionFilters {
  query: string;
  limit?: number;
  cursor?: string;
  refresh?: boolean;
}

export interface GetTransactionInput {
  transactionId: string;
  refreshOnMiss?: boolean;
}

export interface UpdateTransactionInput {
  transactionId: string;
  patch: Record<string, unknown>;
}

export class TransactionToolService {
  public constructor(
    private readonly db: DatabaseContext,
    private readonly syncService: SyncService,
    private readonly simplifiClient: SimplifiClient,
    private readonly referenceDataService: ReferenceDataService,
    private readonly maxStaleMs: number,
  ) {}

  public async listTransactions(input: ListTransactionsInput): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead(input.refresh);

    const page = this.db.listTransactions(this.toQuery(input));
    return {
      total: page.total,
      nextCursor: page.nextCursor,
      items: await this.withAccountNames(page.items),
      ...warning,
    };
  }

  public async searchTransactions(input: SearchTransactionsInput): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead(input.refresh);

    const page = this.db.searchTransactions({
      ...this.toQuery(input),
      searchTerm: input.query,
    });

    return {
      total: page.total,
      nextCursor: page.nextCursor,
      items: await this.withAccountNames(page.items),
      ...warning,
    };
  }

  public async getTransaction(input: GetTransactionInput): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead();

    let transaction = this.db.getTransactionById(input.transactionId);
    if (!transaction && (input.refreshOnMiss ?? true)) {
      await this.syncService.syncIncremental();
      transaction = this.db.getTransactionById(input.transactionId);
    }

    if (!transaction) {
      throw new Error(`Transaction ${input.transactionId} not found in cache`);
    }

    return { transaction: (await this.withAccountNames([transaction]))[0], ...warning };
  }

  public async updateTransaction(input: UpdateTransactionInput): Promise<Record<string, unknown>> {
    await this.syncService.ensureFresh(this.maxStaleMs);

    const current = this.db.getTransactionById(input.transactionId);
    if (!current) {
      await this.syncService.syncIncremental();
    }

    const baseline = this.db.getTransactionById(input.transactionId);
    if (!baseline) {
      throw new Error(`Transaction ${input.transactionId} not found in cache; cannot update`);
    }

    const merged = deepMerge<Transaction>(baseline, input.patch);
    this.assertUpsertRequiredFields(merged);

    const mutation = await this.simplifiClient.updateTransaction(input.transactionId, merged);

    // Write the merged state directly to cache rather than triggering a full
    // incremental sync — avoids N concurrent syncs when bulk-tagging transactions.
    this.db.upsertTransactions([merged]);

    return {
      mutation,
      transaction: (await this.withAccountNames([merged]))[0],
    };
  }

  public async createTransaction(input: {
    accountId: string;
    date: string;
    amount: number;
    payee: string;
    memo?: string;
    categoryId?: string;
  }): Promise<Record<string, unknown>> {
    if (!isIsoDate(input.date)) {
      throw new Error("date must be a real date in YYYY-MM-DD format");
    }

    const accounts = await this.loadAccounts();
    if (!accounts.some((a) => a.id === input.accountId)) {
      throw new Error(`Account ${input.accountId} not found; use list_accounts to find a valid account id`);
    }

    const clientId = randomUUID();
    const transaction: Transaction = {
      id: clientId,
      clientId,
      accountId: input.accountId,
      postedOn: input.date,
      payee: input.payee,
      amount: input.amount,
      memo: input.memo ?? "",
      coa: input.categoryId ? { type: "CATEGORY", id: input.categoryId } : { type: "UNCATEGORIZED", id: "0" },
      // Values Simplifi itself uses for manually entered transactions.
      source: "USER_ENTERED",
      state: "CLEARED",
      matchState: "NOT_MATCHED",
      type: "CASH_FLOW",
      tags: [],
      isDeleted: false,
    };
    this.assertUpsertRequiredFields(transaction);

    // Simplifi assigns transaction ids itself (numeric) and rejects a
    // client-generated UUID in the `id` field with 400 QCS-0400-8
    // ("Invalid id ... for parameter id"). Send the create without `id`:
    // the UUID stays in `clientId`, and the server-assigned id comes
    // back on the mutation response.
    const { id: _localId, ...createPayload } = transaction;
    const mutation = await this.simplifiClient.createTransaction(createPayload);
    const id = mutation.id ?? clientId;
    const created = { ...transaction, id };
    this.db.upsertTransactions([created]);

    return { transactionId: id, mutation, transaction: created };
  }

  public async getAccount(input: { accountId?: string; name?: string; refresh?: boolean }): Promise<Record<string, unknown>> {
    if (!input.accountId && !input.name) {
      throw new Error("Either accountId or name is required");
    }
    const accounts = await this.loadAccounts(input.refresh);
    let matches: Account[];
    if (input.accountId) {
      matches = accounts.filter((a) => a.id === input.accountId);
    } else {
      const wanted = input.name!.trim().toLowerCase();
      matches = accounts.filter((a) => a.name?.trim().toLowerCase() === wanted);
      if (matches.length === 0) {
        matches = accounts.filter((a) => a.name?.toLowerCase().includes(wanted));
      }
    }
    if (matches.length === 0) {
      throw new Error(`Account not found: ${input.accountId ?? input.name}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `Multiple accounts match: ${matches.map((a) => `${a.name} (${a.id})`).join(", ")}. Use accountId.`,
      );
    }
    return { account: this.summarizeAccount(matches[0]!), raw: matches[0] };
  }

  private async loadAccounts(refresh = false): Promise<Account[]> {
    if (refresh) {
      await this.referenceDataService.syncAccounts();
    } else {
      await this.referenceDataService.ensureAccountsFresh(this.maxStaleMs);
    }
    return this.db.listAccounts({}).filter((a) => !a.isDeleted);
  }

  // Connected accounts report `onlineBalance` (from the bank); manual ones only have
  // `currentBalanceAsOf`, which despite its name is an amount, dated by `currentBalanceAsOfOn`.
  // `balanceAsOf`/`balanceAsOfOn` are always 0/1970-01-01 in practice, so they are ignored.
  private summarizeAccount(account: Account): Record<string, unknown> {
    const isOnline = typeof account.onlineBalance === "number";
    return {
      id: account.id,
      name: account.name,
      type: account.type,
      balance: isOnline ? account.onlineBalance : account.currentBalanceAsOf,
      balanceAsOf: isOnline ? account.onlineBalanceAt : account.currentBalanceAsOfOn,
      currency: account.currency,
      ...(account.isClosed ? { isClosed: true } : {}),
    };
  }

  public async categorizeTransaction(input: { transactionId: string; categoryId: string }): Promise<Record<string, unknown>> {
    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: {
        coa: { type: "CATEGORY", id: input.categoryId },
      },
    });
  }

  public async listUncategorizedTransactions(input: ListTransactionsInput): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead(input.refresh);

    const page = this.db.listUncategorizedTransactions(this.toQuery(input));
    return {
      total: page.total,
      nextCursor: page.nextCursor,
      items: await this.withAccountNames(page.items),
      ...warning,
    };
  }

  public async searchMerchants(input: { query: string; limit?: number; includeDeleted?: boolean }): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead();
    const merchants = this.db.searchMerchants({ q: input.query, limit: input.limit, includeDeleted: input.includeDeleted });
    return { merchants, ...warning };
  }

  public async listCategories(input?: { refresh?: boolean; limit?: number }): Promise<Record<string, unknown>> {
    if (input?.refresh) {
      await this.referenceDataService.syncCategories();
    } else {
      await this.referenceDataService.ensureCategoriesFresh(this.maxStaleMs);
    }

    const categories = this.db.listCategories({ limit: input?.limit });
    return { categories };
  }

  public async searchCategories(input: { query: string; limit?: number; refresh?: boolean }): Promise<Record<string, unknown>> {
    if (input.refresh) {
      await this.referenceDataService.syncCategories();
    } else {
      await this.referenceDataService.ensureCategoriesFresh(this.maxStaleMs);
    }

    const categories = this.db.listCategories({ search: input.query, limit: input.limit });
    return { categories };
  }

  public async createTag(input: { name: string }): Promise<Record<string, unknown>> {
    const tag = await this.simplifiClient.createTag(input.name.trim());
    // Persist to local cache so it's immediately available for tagging tools.
    this.db.upsertTags([tag]);
    return { tag };
  }

  public async listAccounts(input?: { refresh?: boolean; limit?: number }): Promise<Record<string, unknown>> {
    const accounts = (await this.loadAccounts(input?.refresh))
      .slice(0, input?.limit)
      .map((a) => this.summarizeAccount(a));
    return { accounts };
  }

  public async listTags(input?: { refresh?: boolean; limit?: number }): Promise<Record<string, unknown>> {
    if (input?.refresh) {
      await this.referenceDataService.syncTags();
    } else {
      await this.referenceDataService.ensureTagsFresh(this.maxStaleMs);
    }

    const tags = this.db.listTags({ limit: input?.limit });
    return { tags };
  }

  public async searchTags(input: { query: string; limit?: number; refresh?: boolean }): Promise<Record<string, unknown>> {
    if (input.refresh) {
      await this.referenceDataService.syncTags();
    } else {
      await this.referenceDataService.ensureTagsFresh(this.maxStaleMs);
    }

    const tags = this.db.listTags({ search: input.query, limit: input.limit });
    return { tags };
  }

  public async tagTransaction(input: { transactionId: string; tagIds: string[] }): Promise<Record<string, unknown>> {
    await this.syncService.ensureFresh(this.maxStaleMs);

    const current = this.db.getTransactionById(input.transactionId);
    if (!current) {
      throw new Error(`Transaction ${input.transactionId} not found in cache`);
    }

    const existingIds = new Set((current.tags ?? []).map((t: TagRef) => t.id));
    const newTagRefs = await this.resolveTagRefs(input.tagIds.filter((id) => !existingIds.has(id)));

    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: { tags: [...(current.tags ?? []), ...newTagRefs] },
    });
  }

  public async untagTransaction(input: { transactionId: string; tagIds: string[] }): Promise<Record<string, unknown>> {
    await this.syncService.ensureFresh(this.maxStaleMs);

    const current = this.db.getTransactionById(input.transactionId);
    if (!current) {
      throw new Error(`Transaction ${input.transactionId} not found in cache`);
    }

    const removeSet = new Set(input.tagIds);
    const updatedTags = (current.tags ?? []).filter((t: TagRef) => !removeSet.has(t.id));

    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: { tags: updatedTags },
    });
  }

  public async setTransactionTags(input: { transactionId: string; tagIds: string[] }): Promise<Record<string, unknown>> {
    const tagRefs = await this.resolveTagRefs(input.tagIds);

    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: { tags: tagRefs },
    });
  }

  /** Look up tag names for ids, re-syncing once before rejecting ids that do not exist. */
  private async resolveTagRefs(tagIds: string[]): Promise<TagRef[]> {
    const ids = [...new Set(tagIds)];
    if (ids.length === 0) return [];

    const loadTags = () => new Map<string, Tag>(this.db.listTags({}).map((t) => [t.id!, t]));
    await this.referenceDataService.ensureTagsFresh(this.maxStaleMs);
    let tags = loadTags();
    if (ids.some((id) => !tags.has(id))) {
      await this.referenceDataService.syncTags();
      tags = loadTags();
    }

    const unknown = ids.filter((id) => !tags.has(id));
    if (unknown.length > 0) {
      throw new Error(`Unknown tag id(s): ${unknown.join(", ")}; use list_tags to find valid ids`);
    }
    return ids.map((id) => ({ id, name: tags.get(id)!.name }));
  }

  public async setTransactionMemo(input: { transactionId: string; memo: string }): Promise<Record<string, unknown>> {
    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: { memo: input.memo },
    });
  }

  public async listTransactionsByTag(
    input: { tagId?: string; tagName?: string } & ListTransactionsInput,
  ): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead(input.refresh);
    await this.referenceDataService.ensureTagsFresh(this.maxStaleMs);

    let resolvedTagId = input.tagId;
    if (!resolvedTagId && input.tagName) {
      const requestedName = input.tagName.trim().toLowerCase();
      const matches = this.db.listTags({}).filter((tag) => tag.name?.trim().toLowerCase() === requestedName);
      if (matches.length === 0) {
        throw new Error(`Tag not found: ${input.tagName}`);
      }
      if (matches.length > 1) {
        throw new Error(`Multiple tags match the name: ${input.tagName}`);
      }
      if (!matches[0]!.id) {
        throw new Error(`Tag not found: ${input.tagName}`);
      }
      resolvedTagId = matches[0]!.id;
    }

    if (!resolvedTagId) {
      throw new Error("Either tagId or tagName is required");
    }

    const page = this.db.listTransactionsByTag({ ...this.toQuery(input), tagId: resolvedTagId });
    return {
      total: page.total,
      nextCursor: page.nextCursor,
      items: await this.withAccountNames(page.items),
      ...warning,
    };
  }

  public async suggestCategoriesForMerchant(input: {
    merchant: string;
    limit?: number;
    matchMode?: "exact" | "contains";
    refreshCategories?: boolean;
  }): Promise<Record<string, unknown>> {
    if (input.refreshCategories) {
      await this.referenceDataService.syncCategories();
    } else {
      await this.referenceDataService.ensureCategoriesFresh(this.maxStaleMs);
    }

    const warning = await this.refreshForRead();
    const suggestions = this.db.suggestCategoriesForMerchant({
      merchant: input.merchant,
      limit: input.limit,
      matchMode: input.matchMode,
    });

    return { suggestions, ...warning };
  }

  /**
   * Return copies of the transactions with a read-only `accountName` added, looked up from the
   * cached accounts. Never mutates the originals: they are merged and sent back to Simplifi on
   * update, and must not carry this derived field. A failed account sync must not break the
   * transaction tools, so fall back to whatever is already cached.
   */
  private async withAccountNames(items: Transaction[]): Promise<Transaction[]> {
    try {
      await this.referenceDataService.ensureAccountsFresh(this.maxStaleMs);
    } catch {
      // Already logged by the reference data service.
    }

    const names = new Map<string, string>();
    for (const account of this.db.listAccounts({})) {
      if (typeof account.id === "string" && typeof account.name === "string") {
        names.set(account.id, account.name);
      }
    }

    return items.map((item) => {
      const name = typeof item.accountId === "string" ? names.get(item.accountId) : undefined;
      return name ? { ...item, accountName: name } : item;
    });
  }

  /**
   * Sync before a read. If Simplifi is unreachable but there is a complete cache, serve it with an
   * explicit warning; with no complete cache, fail rather than return misleadingly empty results.
   * Writes call ensureFresh directly, since they must not be based on stale data.
   */
  private async refreshForRead(force = false): Promise<{ warning?: string }> {
    try {
      if (force) {
        await this.syncService.syncIncremental();
      } else {
        await this.syncService.ensureFresh(this.maxStaleMs);
      }
      return {};
    } catch (error) {
      const { lastFullSyncAt, lastSyncAt } = this.db.getSyncState();
      if (!lastFullSyncAt) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      return { warning: `Sync failed; showing cached data last synced at ${lastSyncAt}. Reason: ${reason}` };
    }
  }

  private toQuery(input: {
    limit?: number;
    cursor?: string;
    accountId?: string;
    dateFrom?: string;
    dateTo?: string;
    minAmount?: number;
    maxAmount?: number;
    includeDeleted?: boolean;
    includeScheduled?: boolean;
  }): TransactionQuery {
    return {
      limit: Math.min(Math.max(input.limit ?? 50, 1), 200),
      cursor: input.cursor,
      accountId: input.accountId,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      minAmount: input.minAmount,
      maxAmount: input.maxAmount,
      includeDeleted: input.includeDeleted,
      includeScheduled: input.includeScheduled,
    };
  }

  private assertUpsertRequiredFields(transaction: Transaction): void {
    const requiredKeys = [
      "id",
      "accountId",
      "postedOn",
      "payee",
      "coa",
      "amount",
      "state",
      "matchState",
      "source",
      "type",
    ] as const;

    for (const key of requiredKeys) {
      const value = transaction[key];
      if (value === undefined || value === null || value === "") {
        throw new Error(`Updated transaction is missing required upsert field: ${key}`);
      }
    }

    const coa = transaction.coa;
    if (!coa || typeof coa !== "object" || typeof coa.type !== "string" || typeof coa.id !== "string") {
      throw new Error("Updated transaction has invalid coa object");
    }
  }
}
