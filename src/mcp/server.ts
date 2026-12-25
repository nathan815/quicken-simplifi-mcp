import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { isIsoDate } from "../utils.js";
import { MAX_BULK_UPDATE, TransactionToolService } from "../services/transaction-tool-service.js";

function toToolResponse(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

const isoDate = z.string().refine(isIsoDate, "Must be a real date in YYYY-MM-DD format").describe("YYYY-MM-DD");

const verbose = z
  .boolean()
  .optional()
  .describe("Return the full raw Simplifi payload instead of the compact form (default false; much larger).");

const refresh = z
  .boolean()
  .optional()
  .describe("Sync from Simplifi first even if the cache is recent (default false).");

const transactionId = z.string().min(1).describe("Transaction id, as returned by the list and search tools.");

const referenceLimit = z.coerce.number().int().min(1).max(5000).optional().describe("Maximum results (default all).");

/** Filters shared by every tool that lists transactions. */
const listFilters = {
  limit: z.coerce.number().int().min(1).max(200).optional().describe("Page size (default 50)."),
  cursor: z.string().optional().describe("nextCursor from the previous page; keep the other filters the same."),
  accountId: z.string().optional().describe("Only this account (see list_accounts)."),
  accountIds: z.array(z.string().min(1)).min(1).max(200).optional().describe("Only these accounts (any of them)."),
  tagId: z.string().optional().describe("Only transactions with this tag (see list_tags)."),
  tagName: z.string().optional().describe("Like tagId, by exact tag name (case-insensitive). Ignored if tagId is set."),
  merchant: z.string().trim().min(1).optional().describe("Only payees containing this text (case-insensitive)."),
  state: z.string().trim().min(1).optional().describe("Only this state, e.g. CLEARED or PENDING."),
  dateFrom: isoDate.optional().describe("Earliest date, inclusive (YYYY-MM-DD)."),
  dateTo: isoDate.optional().describe("Latest date, inclusive (YYYY-MM-DD)."),
  minAmount: z.number().optional().describe("Lowest signed amount, inclusive. Money out is negative: -100 excludes larger expenses."),
  maxAmount: z.number().optional().describe("Highest signed amount, inclusive. Use 0 for money out only."),
  includeDeleted: z.boolean().optional().describe("Include deleted transactions (default false)."),
  includeScheduled: z
    .boolean()
    .optional()
    .describe("Include upcoming scheduled bills/subscriptions that have not happened yet (default false)."),
  refresh,
  verbose,
};

const categoryFilters = {
  categoryId: z.string().min(1).optional().describe("Only this category (see search_categories). Does not look inside splits."),
  includeSubcategories: z.boolean().optional().describe("With categoryId, also match its child categories at any depth (default false)."),
};

// MCP annotations. "Destructive" means existing data is overwritten or removed.
const READ = { readOnlyHint: true };
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
const OVERWRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true };

export function createMcpServer(
  toolService: TransactionToolService,
  notifyActivity: () => void,
): McpServer {
  const server = new McpServer({
    name: "quicken-simplifi-mcp",
    version: "0.1.0",
  });
  const mcp = server as any;

  function tool(name: string, description: string, schema: object, handler: (input: any) => Promise<unknown>, annotations: object = {}) {
    mcp.tool(name, description, schema, annotations, async (input: any) => {
      notifyActivity();
      return toToolResponse(await handler(input));
    });
  }

  tool(
    "list_transactions",
    "List locally cached Simplifi transactions, newest first, with optional filters and pagination. Returns compact transactions; transfers and uncategorized ones have a bracketed categoryName such as [Transfer].",
    {
      ...listFilters,
      ...categoryFilters,
    },
    (input) => toolService.listTransactions(input),
    READ,
  );

  tool(
    "search_transactions",
    "Search locally cached Simplifi transactions by text in the payee or memo, with optional filters. Returns compact transactions.",
    {
      query: z.string().min(1).describe("Text to find in the payee or memo (case-insensitive)."),
      ...listFilters,
      ...categoryFilters,
    },
    (input) => toolService.searchTransactions(input),
    READ,
  );

  tool(
    "get_transaction",
    "Get a single transaction by id from local cache (with sync-on-miss).",
    {
      transactionId,
      refreshOnMiss: z.boolean().optional().describe("Sync once if the id is not cached (default true)."),
      verbose,
    },
    (input) => toolService.getTransaction(input),
    READ,
  );

  tool(
    "update_transaction",
    "Update a Simplifi transaction by sending a full upsert payload merged from cache + patch. Prefer the specific tools for category, tags and memo.",
    {
      transactionId,
      patch: z.preprocess((v) => (typeof v === "string" ? JSON.parse(v) : v), z.record(z.any()))
        .describe("Raw Simplifi fields to change, e.g. {\"payee\": \"New name\"}. Compact fields such as categoryName are rejected; see get_transaction with verbose=true."),
      verbose,
    },
    (input) => toolService.updateTransaction(input),
    OVERWRITE,
  );

  tool(
    "create_transaction",
    "Create a new transaction in a Simplifi account (e.g. a manual account). Amount is signed (negative = money out). Returns the new transaction id.",
    {
      accountId: z.string().min(1).describe("Account to post to (see list_accounts)."),
      date: isoDate,
      amount: z.number().describe("Signed amount; negative = money out."),
      payee: z.string().trim().min(1).describe("Payee name."),
      memo: z.string().optional().describe("Optional note."),
      categoryId: z.string().optional().describe("Category id (see search_categories); uncategorized if omitted."),
      verbose,
    },
    (input) => toolService.createTransaction(input),
    CREATE,
  );

  tool(
    "get_account",
    "Get one account by accountId or name (exact, then substring match), including balance, as-of date and the raw payload.",
    {
      accountId: z.string().optional().describe("Account id. One of accountId or name is required."),
      name: z.string().optional().describe("Account name, or part of it."),
      refresh,
    },
    (input) => toolService.getAccount(input),
    READ,
  );

  tool(
    "categorize_transaction",
    "Convenience wrapper to set a transaction category (sets coa.type=CATEGORY and coa.id=<categoryId>). For several transactions use bulk_update_transactions.",
    {
      transactionId,
      categoryId: z.string().min(1).describe("Category id (see search_categories)."),
      verbose,
    },
    (input) => toolService.categorizeTransaction(input),
    OVERWRITE,
  );

  tool(
    "list_uncategorized_transactions",
    "List transactions that look uncategorized (coa.type=UNCATEGORIZED or coa.id=0). Investment activity is excluded. Returns compact transactions.",
    {
      ...listFilters,
    },
    (input) => toolService.listUncategorizedTransactions(input),
    READ,
  );

  tool(
    "search_merchants",
    "Search merchants (payee names) from the cached transaction DB and return frequency counts.",
    {
      query: z.string().min(1).describe("Part of the merchant name (case-insensitive)."),
      limit: z.coerce.number().int().min(1).max(200).optional().describe("Maximum results (default 20)."),
      includeDeleted: z.boolean().optional().describe("Count deleted transactions too (default false)."),
    },
    (input) => toolService.searchMerchants(input),
    READ,
  );

  tool(
    "list_accounts",
    "List Simplifi accounts (id, name, type, current balance, balance as-of date) so accountId values map to names (synced and cached locally; pass refresh for a live balance).",
    {
      refresh,
      limit: referenceLimit,
    },
    (input) => toolService.listAccounts(input),
    READ,
  );

  tool(
    "list_categories",
    "List Simplifi categories (synced and cached locally).",
    {
      refresh,
      limit: referenceLimit,
    },
    (input) => toolService.listCategories(input),
    READ,
  );

  tool(
    "search_categories",
    "Search Simplifi categories by name (synced and cached locally).",
    {
      query: z.string().min(1).describe("Part of the category name (case-insensitive)."),
      refresh,
      limit: referenceLimit,
    },
    (input) => toolService.searchCategories(input),
    READ,
  );

  tool(
    "create_tag",
    "Create a new tag in Simplifi and add it to the local cache.",
    {
      name: z.string().trim().min(1).describe("Name of the new tag."),
    },
    (input) => toolService.createTag(input),
    CREATE,
  );

  tool(
    "list_tags",
    "List Simplifi tags (synced and cached locally).",
    {
      refresh,
      limit: referenceLimit,
    },
    (input) => toolService.listTags(input),
    READ,
  );

  tool(
    "search_tags",
    "Search Simplifi tags by name (synced and cached locally).",
    {
      query: z.string().min(1).describe("Part of the tag name (case-insensitive)."),
      refresh,
      limit: referenceLimit,
    },
    (input) => toolService.searchTags(input),
    READ,
  );

  tool(
    "tag_transaction",
    "Add one or more tags to a transaction (merges with existing tags, does not remove others).",
    {
      transactionId,
      tagIds: z.array(z.string().trim().min(1)).min(1).describe("Tag ids to add (see list_tags)."),
      verbose,
    },
    (input) => toolService.tagTransaction(input),
    ADD,
  );

  tool(
    "untag_transaction",
    "Remove one or more tags from a transaction by their tag IDs.",
    {
      transactionId,
      tagIds: z.array(z.string().trim().min(1)).min(1).describe("Tag ids to remove."),
      verbose,
    },
    (input) => toolService.untagTransaction(input),
    OVERWRITE,
  );

  tool(
    "set_transaction_tags",
    "Replace all tags on a transaction with exactly the provided tag IDs (overwrites existing tags).",
    {
      transactionId,
      tagIds: z.array(z.string().trim().min(1)).describe("The exact tags to keep; [] removes all tags."),
      verbose,
    },
    (input) => toolService.setTransactionTags(input),
    OVERWRITE,
  );

  tool(
    "set_transaction_memo",
    "Set the memo/note text on a transaction. Pass an empty string to clear the memo.",
    {
      transactionId,
      memo: z.string().describe("New memo; an empty string clears it."),
      verbose,
    },
    (input) => toolService.setTransactionMemo(input),
    OVERWRITE,
  );

  tool(
    "bulk_update_transactions",
    `Set the category, add or remove tags, and/or set the memo on up to ${MAX_BULK_UPDATE} transactions listed by id. ` +
      "By default this is a dry run that returns a before/after preview and writes nothing: show it to the user, " +
      "then repeat the call with apply=true. If any id is invalid nothing is written. Rows that would not change " +
      "are skipped, and results are reported per transaction, so repeating a partly failed call is safe.",
    {
      transactionIds: z
        .array(z.string().trim().min(1))
        .min(1)
        .max(MAX_BULK_UPDATE)
        .describe("Explicit transaction ids to change. Filters are not accepted."),
      categoryId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Category to set (see search_categories). Transfers, balance adjustments and splits are rejected."),
      addTagIds: z.array(z.string().trim().min(1)).optional().describe("Tag ids to add; other tags are kept."),
      removeTagIds: z.array(z.string().trim().min(1)).optional().describe("Tag ids to remove, where present."),
      memo: z.string().optional().describe("Memo to set on every transaction, replacing any existing one; an empty string clears it."),
      apply: z.boolean().optional().describe("Set to true to write the changes. Omitted or false = preview only."),
    },
    (input) => toolService.bulkUpdateTransactions(input),
    OVERWRITE,
  );

  tool(
    "list_transactions_by_tag",
    "List transactions that have a specific tag applied, identified by tagId or tagName.",
    {
      ...listFilters,
      ...categoryFilters,
    },
    (input) => toolService.listTransactionsByTag(input),
    READ,
  );

  tool(
    "suggest_categories_for_merchant",
    "Suggest likely categories for a merchant based on your historical transactions in the local cache.",
    {
      merchant: z.string().min(1).describe("Merchant name (see search_merchants)."),
      limit: z.coerce.number().int().min(1).max(20).optional().describe("Maximum suggestions (default 5)."),
      matchMode: z.enum(["exact", "contains"]).optional().describe("How to match the merchant name (default exact)."),
      refreshCategories: z.boolean().optional().describe("Sync categories from Simplifi first (default false)."),
    },
    (input) => toolService.suggestCategoriesForMerchant(input),
    READ,
  );

  return server;
}
