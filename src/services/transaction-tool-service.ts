import { randomUUID } from "node:crypto";

import { DatabaseContext, type TransactionQuery } from "../db/database.js";
import type {
  Account,
  Tag,
  TagRef,
  Transaction,
  TransactionFilters,
  TransactionMutationResponse,
  TransactionPage,
} from "../types.js";
import { deepMerge, isIsoDate, mapWithConcurrency } from "../utils.js";
import { SimplifiClient } from "../simplifi/client.js";
import { SyncService } from "../sync/sync-service.js";
import {
  assertNoDerivedFields,
  compactTransaction,
  describeCategory,
  describeTags,
  isPendingScheduled,
  isSplit,
  toNameMap,
  type TransactionNames,
} from "./compact-transaction.js";
import { ReferenceDataService } from "./reference-data-service.js";

export const MAX_BULK_UPDATE = 100;
const BULK_CONCURRENCY = 4;
/** Stop a batch after this many failures in a row: Simplifi is probably down or rejecting everything. */
const BULK_MAX_CONSECUTIVE_FAILURES = 5;

export interface VerboseInput {
  /** Return the full raw Simplifi payload instead of the compact form. */
  verbose?: boolean;
}

export interface ListTransactionsInput extends TransactionFilters, VerboseInput {
  tagName?: string;
  limit?: number;
  cursor?: string;
  refresh?: boolean;
}

export interface SearchTransactionsInput extends ListTransactionsInput {
  query: string;
}

export interface GetTransactionInput extends VerboseInput {
  transactionId: string;
  refreshOnMiss?: boolean;
}

export interface UpdateTransactionInput extends VerboseInput {
  transactionId: string;
  patch: Record<string, unknown>;
}

export interface BulkUpdateInput {
  transactionIds: string[];
  categoryId?: string;
  addTagIds?: string[];
  removeTagIds?: string[];
  memo?: string;
  /** Nothing is written unless this is true. */
  apply?: boolean;
}

interface BulkChanges {
  categoryId?: string;
  addTags: TagRef[];
  removeTagIds: Set<string>;
  memo?: string;
}

interface BulkRowResult {
  id: string;
  status: "updated" | "unchanged" | "unconfirmed" | "failed" | "not_attempted";
  [key: string]: unknown;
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
    return this.listPage(input, (query) => this.db.listTransactions(query));
  }

  public async searchTransactions(input: SearchTransactionsInput): Promise<Record<string, unknown>> {
    return this.listPage(input, (query) => this.db.searchTransactions({ ...query, searchTerm: input.query }));
  }

  private async listPage(
    input: ListTransactionsInput,
    run: (query: TransactionQuery) => TransactionPage,
  ): Promise<Record<string, unknown>> {
    const warning = await this.refreshForRead(input.refresh);
    const tagId = input.tagId || (input.tagName ? await this.findTagIdByName(input.tagName) : undefined);
    if (input.categoryId) await this.assertCategoryKnown(input.categoryId);

    const page = run({ ...input, tagId, limit: Math.min(Math.max(input.limit ?? 50, 1), 200) });
    return {
      total: page.total,
      nextCursor: page.nextCursor,
      items: await this.present(page.items, input.verbose),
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

    return { transaction: (await this.present([transaction], input.verbose))[0], ...warning };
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

    assertNoDerivedFields(input.patch, baseline);
    const merged = deepMerge<Transaction>(baseline, input.patch);
    this.assertUpsertRequiredFields(merged);

    const mutation = await this.simplifiClient.updateTransaction(input.transactionId, merged);

    // Write the merged state directly to cache rather than triggering a full
    // incremental sync — avoids N concurrent syncs when bulk-tagging transactions.
    this.db.upsertTransactions([merged]);

    return {
      mutation,
      transaction: (await this.present([merged], input.verbose))[0],
    };
  }

  public async createTransaction(input: {
    accountId: string;
    date: string;
    amount: number;
    payee: string;
    memo?: string;
    categoryId?: string;
    verbose?: boolean;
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

    return { transactionId: id, mutation, transaction: (await this.present([created], input.verbose))[0] };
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

  public async categorizeTransaction(input: { transactionId: string; categoryId: string } & VerboseInput): Promise<Record<string, unknown>> {
    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: {
        coa: { type: "CATEGORY", id: input.categoryId },
      },
      verbose: input.verbose,
    });
  }

  public async listUncategorizedTransactions(input: ListTransactionsInput): Promise<Record<string, unknown>> {
    return this.listPage(input, (query) => this.db.listUncategorizedTransactions(query));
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

  public async tagTransaction(input: { transactionId: string; tagIds: string[] } & VerboseInput): Promise<Record<string, unknown>> {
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
      verbose: input.verbose,
    });
  }

  public async untagTransaction(input: { transactionId: string; tagIds: string[] } & VerboseInput): Promise<Record<string, unknown>> {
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
      verbose: input.verbose,
    });
  }

  public async setTransactionTags(input: { transactionId: string; tagIds: string[] } & VerboseInput): Promise<Record<string, unknown>> {
    const tagRefs = await this.resolveTagRefs(input.tagIds);

    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: { tags: tagRefs },
      verbose: input.verbose,
    });
  }

  /** Look up tag names for ids, re-syncing once before rejecting ids that do not exist. */
  private async resolveTagRefs(tagIds: string[]): Promise<TagRef[]> {
    const { refs, unknown } = await this.lookUpTags(tagIds);
    if (unknown.length > 0) {
      throw new Error(`Unknown tag id(s): ${unknown.join(", ")}; use list_tags to find valid ids`);
    }
    return refs;
  }

  private async lookUpTags(tagIds: string[]): Promise<{ refs: TagRef[]; unknown: string[] }> {
    const ids = [...new Set(tagIds)];
    if (ids.length === 0) return { refs: [], unknown: [] };

    const loadTags = () => new Map<string, Tag>(this.db.listTags({}).map((t) => [t.id!, t]));
    await this.referenceDataService.ensureTagsFresh(this.maxStaleMs);
    let tags = loadTags();
    if (ids.some((id) => !tags.has(id))) {
      await this.referenceDataService.syncTags();
      tags = loadTags();
    }

    return {
      refs: ids.filter((id) => tags.has(id)).map((id) => ({ id, name: tags.get(id)!.name })),
      unknown: ids.filter((id) => !tags.has(id)),
    };
  }

  public async setTransactionMemo(input: { transactionId: string; memo: string } & VerboseInput): Promise<Record<string, unknown>> {
    return this.updateTransaction({
      transactionId: input.transactionId,
      patch: { memo: input.memo },
      verbose: input.verbose,
    });
  }

  public async listTransactionsByTag(input: ListTransactionsInput): Promise<Record<string, unknown>> {
    if (!input.tagId && !input.tagName) {
      throw new Error("Either tagId or tagName is required");
    }
    return this.listTransactions(input);
  }

  private async findTagIdByName(tagName: string): Promise<string> {
    const syncError = await this.referenceDataService.ensureTagsFresh(this.maxStaleMs).then(
      () => undefined,
      (error: unknown) => error,
    );

    const requestedName = tagName.trim().toLowerCase();
    const matches = this.db.listTags({}).filter((tag) => tag.name?.trim().toLowerCase() === requestedName);
    if (matches.length > 1) {
      throw new Error(`Multiple tags match the name: ${tagName}`);
    }
    const id = matches[0]?.id;
    if (!id) {
      // A tag missing from a cache that could not be refreshed may still exist.
      throw syncError ?? new Error(`Tag not found: ${tagName}`);
    }
    return id;
  }

  private async assertCategoryKnown(categoryId: string): Promise<void> {
    if (this.db.getCategoryById(categoryId)) return;
    await this.referenceDataService.syncCategories();
    if (!this.db.getCategoryById(categoryId)) {
      throw new Error(`Unknown category id: ${categoryId}; use search_categories to find a valid id`);
    }
  }

  /**
   * Set category, tags and/or memo on an explicit list of transactions. Every id is validated before
   * anything is written. Re-running the same call is safe: rows already in the wanted state are skipped.
   */
  public async bulkUpdateTransactions(input: BulkUpdateInput): Promise<Record<string, unknown>> {
    const ids = [...new Set(input.transactionIds)];
    const addTagIds = input.addTagIds ?? [];
    const removeTagIds = input.removeTagIds ?? [];
    if (ids.length === 0) throw new Error("transactionIds must contain at least one id");
    if (ids.length > MAX_BULK_UPDATE) {
      throw new Error(`At most ${MAX_BULK_UPDATE} transactions per call; got ${ids.length}. Split them into batches.`);
    }
    if (!input.categoryId && input.memo === undefined && addTagIds.length + removeTagIds.length === 0) {
      throw new Error("Nothing to change: pass categoryId, addTagIds, removeTagIds and/or memo");
    }

    await this.syncService.ensureFresh(this.maxStaleMs);
    if (ids.some((id) => !this.db.getTransactionById(id))) {
      await this.syncService.syncIncremental();
    }

    const { rows, changes } = await this.validateBulkUpdate(ids, input);
    const names = await this.loadNames();
    const planned = rows.map((row) => ({ row, merged: this.applyBulkChanges(row, changes) }));
    const summary = { requested: ids.length };

    if (!input.apply) {
      const toChange = planned.flatMap(({ row, merged }) => (merged ? [{ row, merged }] : []));
      return {
        dryRun: true,
        summary: { ...summary, wouldChange: toChange.length, unchanged: ids.length - toChange.length },
        changes: toChange.map(({ row, merged }) => {
          const { id, date, payee, amount, accountName } = compactTransaction(row, names);
          return { id, date, payee, amount, accountName, ...this.describeBulkChange(row, merged, names) };
        }),
        unchangedIds: planned.filter(({ merged }) => !merged).map(({ row }) => row.id),
        next: "Nothing was written. To write these changes, repeat the call with apply=true.",
      };
    }

    let consecutiveFailures = 0;
    const results = await mapWithConcurrency(ids, BULK_CONCURRENCY, async (id): Promise<BulkRowResult> => {
      if (consecutiveFailures >= BULK_MAX_CONSECUTIVE_FAILURES) return { id, status: "not_attempted" };

      let change: Record<string, unknown> = {};
      try {
        // Re-read just before writing: a background sync may have refreshed the row since validation.
        const current = this.db.getTransactionById(id)!;
        const merged = this.applyBulkChanges(current, changes);
        if (!merged) return { id, status: "unchanged" };
        change = this.describeBulkChange(current, merged, names);

        const mutation = await this.simplifiClient.updateTransaction(id, merged);
        consecutiveFailures = 0;
        if (this.looksRejected(mutation)) {
          // Leave the cache alone so a retry sends the row again and the next sync shows the truth.
          return { id, status: "unconfirmed", ...change, response: this.mutationOutcome(mutation) };
        }
        this.db.upsertTransactions([merged]);
        return { id, status: "updated", ...change, response: this.mutationOutcome(mutation) };
      } catch (error) {
        consecutiveFailures += 1;
        const message = error instanceof Error ? error.message : String(error);
        return { id, status: "failed", ...change, error: message.slice(0, 500) };
      }
    });

    const withStatus = (...statuses: BulkRowResult["status"][]) =>
      results.filter((r) => statuses.includes(r.status)).map((r) => r.id);
    const retryIds = withStatus("unconfirmed", "failed", "not_attempted");
    return {
      dryRun: false,
      summary: {
        ...summary,
        updated: withStatus("updated").length,
        unchanged: withStatus("unchanged").length,
        unconfirmed: withStatus("unconfirmed").length,
        failed: withStatus("failed").length,
        notAttempted: withStatus("not_attempted").length,
      },
      results,
      ...(retryIds.length > 0
        ? { retryIds, next: "Some rows were not confirmed as updated. It is safe to repeat the call with retryIds." }
        : {}),
    };
  }

  /** Check everything first and report every problem at once, so a bad batch writes nothing. */
  private async validateBulkUpdate(
    ids: string[],
    input: BulkUpdateInput,
  ): Promise<{ rows: Transaction[]; changes: BulkChanges }> {
    const problems: string[] = [];
    const report = (problem: string, badIds: string[]) => {
      if (badIds.length > 0) problems.push(`${problem}: ${badIds.join(", ")}`);
    };

    const found = ids.map((id) => ({ id, row: this.db.getTransactionById(id) }));
    const rows = found.flatMap(({ row }) => (row ? [row] : []));
    const rowIds = (matches: (row: Transaction) => boolean) => rows.filter(matches).map((row) => row.id);
    report("unknown transaction id(s)", found.filter(({ row }) => !row).map(({ id }) => id));
    report("deleted transaction(s)", rowIds((row) => row.isDeleted === true));
    report("scheduled transaction(s) that have not happened yet", rowIds(isPendingScheduled));

    if (input.categoryId) {
      await this.referenceDataService.ensureCategoriesFresh(this.maxStaleMs);
      if (!this.db.getCategoryById(input.categoryId)) await this.referenceDataService.syncCategories();
      const category = this.db.getCategoryById(input.categoryId);
      if (!category || category.isDeleted) {
        report("unknown category id (use search_categories)", [input.categoryId]);
      } else if (category.isNotUserAssignable) {
        report("category cannot be assigned to transactions", [input.categoryId]);
      }
      report(
        "transfers or balance adjustments, which cannot be given a category in bulk",
        rowIds((row) => ["ACCOUNT", "BALANCE_ADJUSTMENT"].includes(row.coa?.type ?? "")),
      );
      report("split transaction(s), which cannot be given a category in bulk", rowIds(isSplit));
    }

    const addTagIds = [...new Set(input.addTagIds)];
    const removeTagIds = new Set(input.removeTagIds);
    report("tag id(s) in both addTagIds and removeTagIds", addTagIds.filter((id) => removeTagIds.has(id)));
    const added = await this.lookUpTags(addTagIds);
    // A tag deleted from Simplifi can still be on a transaction, and removing it is fine.
    const tagsInUse = new Set(rows.flatMap((row) => (row.tags ?? []).map((tag) => tag.id)));
    const removed = await this.lookUpTags([...removeTagIds].filter((id) => !tagsInUse.has(id)));
    report("unknown tag id(s) (use list_tags)", [...added.unknown, ...removed.unknown]);

    const changes: BulkChanges = {
      categoryId: input.categoryId,
      addTags: added.refs,
      removeTagIds,
      memo: input.memo,
    };
    for (const row of rows) {
      const merged = this.applyBulkChanges(row, changes);
      if (!merged) continue;
      try {
        this.assertUpsertRequiredFields(merged);
      } catch (error) {
        report(error instanceof Error ? error.message : String(error), [row.id]);
      }
    }

    if (problems.length > 0) {
      throw new Error(`Nothing was written. Fix these problems and try again: ${problems.join("; ")}`);
    }
    return { rows, changes };
  }

  /** The full transaction to send, or null if the row already matches. */
  private applyBulkChanges(row: Transaction, changes: BulkChanges): Transaction | null {
    const patch: Partial<Transaction> = {};

    if (changes.categoryId && (row.coa?.type !== "CATEGORY" || row.coa.id !== changes.categoryId)) {
      patch.coa = { type: "CATEGORY", id: changes.categoryId };
    }
    if (changes.memo !== undefined && changes.memo !== (row.memo ?? "")) {
      patch.memo = changes.memo;
    }

    const tags = row.tags ?? [];
    const kept = tags.filter((tag) => !changes.removeTagIds.has(tag.id));
    const missing = changes.addTags.filter((tag) => !tags.some((existing) => existing.id === tag.id));
    if (missing.length > 0 || kept.length < tags.length) {
      patch.tags = [...kept, ...missing];
    }

    return Object.keys(patch).length > 0 ? deepMerge<Transaction>(row, patch) : null;
  }

  /** Before and after values of only the fields that differ. */
  private describeBulkChange(row: Transaction, merged: Transaction, names: TransactionNames): Record<string, unknown> {
    const describe = (transaction: Transaction) => ({
      ...(row.coa !== merged.coa ? describeCategory(transaction, names) : {}),
      ...(row.tags !== merged.tags ? { tags: describeTags(transaction, names) } : {}),
      ...(row.memo !== merged.memo ? { memo: transaction.memo ?? "" } : {}),
    });
    return { before: describe(row), after: describe(merged) };
  }

  /**
   * Simplifi can answer 2xx with a `status` and `explanation`, but its failure values are unknown.
   * Treat any explanation, or a status that reads like a failure, as not confirmed.
   */
  private looksRejected(mutation: TransactionMutationResponse | undefined): boolean {
    return Boolean(mutation?.explanation) || /fail|error|reject|invalid|denied|conflict/i.test(String(mutation?.status ?? ""));
  }

  private mutationOutcome(mutation: TransactionMutationResponse | undefined): Record<string, unknown> | undefined {
    const { status, explanation } = mutation ?? {};
    return status || explanation ? { status, explanation } : undefined;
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

  /** Shape transactions for a tool response: compact by default, or the untouched raw payloads. */
  private async present(items: Transaction[], verbose = false): Promise<unknown[]> {
    if (verbose) return items;
    const names = await this.loadNames();
    return items.map((item) => compactTransaction(item, names));
  }

  /** Names are only labels, so a failed reference sync falls back to whatever is already cached. */
  private async loadNames(): Promise<TransactionNames> {
    await Promise.allSettled([
      this.referenceDataService.ensureAccountsFresh(this.maxStaleMs),
      this.referenceDataService.ensureCategoriesFresh(this.maxStaleMs),
      this.referenceDataService.ensureTagsFresh(this.maxStaleMs),
    ]);
    return {
      accounts: toNameMap(this.db.listAccounts({})),
      categories: toNameMap(this.db.listCategories({})),
      tags: toNameMap(this.db.listTags({})),
    };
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
