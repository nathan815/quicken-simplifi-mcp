import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { InsightsService } from "../services/insights-service.js";
import { isIsoDate } from "../utils.js";

const isoDate = z.string().refine(isIsoDate, "Must be a real date in YYYY-MM-DD format");
const accountIds = z.array(z.string().min(1)).optional().describe("Only these accounts (ids from list_accounts). Default: all.");
const refresh = z.boolean().optional().describe("Sync from Simplifi first, even if the cache is fresh.");
const limit = (max: number, fallback: number) =>
  z.coerce.number().int().min(1).max(max).optional().describe(`Default ${fallback}. Totals always cover everything.`);
const staleAfterDays = (fallback: number) =>
  z.coerce.number().int().min(1).max(365).optional().describe(`Flag data older than this many days (default ${fallback}).`);

/** Read-only summary tools. None of them can change anything in Simplifi. */
export function registerInsightTools(server: McpServer, insights: InsightsService, notifyActivity: () => void): void {
  const mcp = server as any;

  function tool(
    name: string,
    title: string,
    description: string,
    inputSchema: object,
    handler: (input: any) => unknown,
    countsAsActivity = true,
  ) {
    const annotations = { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    mcp.registerTool(name, { title, description, inputSchema, annotations }, async (input: any) => {
      if (countsAsActivity) notifyActivity();
      return { content: [{ type: "text", text: JSON.stringify(await handler(input)) }] };
    });
  }

  tool(
    "spending_summary",
    "Spending summary",
    "Total spending over a date range, grouped by category, merchant, month, account or tag, optionally compared with the previous period. Covers every matching transaction, so use it instead of adding up list_transactions pages. Leaves out transfers, balance adjustments, investment activity, upcoming scheduled entries and anything excluded from reports, and says how much was left out. Refunds and income are reported separately.",
    {
      groupBy: z.enum(["category", "merchant", "month", "account", "tag"]).optional().describe("Default category."),
      dateFrom: isoDate.optional().describe("YYYY-MM-DD. Default: first day of dateTo's month."),
      dateTo: isoDate.optional().describe("YYYY-MM-DD, inclusive. Default: today."),
      accountIds,
      rollUpCategories: z.boolean().optional().describe("Group subcategories under their top-level category."),
      compareToPrevious: z
        .boolean()
        .optional()
        .describe("Compare with the previous period: whole months back if dateFrom is the 1st, else the same number of days before."),
      includeExcludedFromReports: z.boolean().optional().describe("Also count rows excluded from Simplifi reports (default false)."),
      limit: limit(500, 50),
      refresh,
    },
    (input) => insights.spendingSummary(input),
  );

  tool(
    "list_upcoming",
    "Upcoming bills and income",
    "Scheduled bills, income and transfers due in the next days, with totals. Also returns overdue entries, flagged.",
    {
      days: z.coerce.number().int().min(1).max(366).optional().describe("Days ahead, default 30."),
      accountIds,
      limit: limit(500, 100),
      refresh,
    },
    (input) => insights.listUpcoming(input),
  );

  tool(
    "list_subscriptions",
    "Subscriptions",
    "Recurring charges, one row per series, with inferred cadence, amount and estimated monthly and yearly cost.",
    {
      kind: z
        .enum(["subscriptions", "bills", "all"])
        .optional()
        .describe("subscriptions (default) and bills use Simplifi's own flags; all = every recurring charge."),
      accountIds,
      refresh,
    },
    (input) => insights.listSubscriptions(input),
  );

  tool(
    "net_worth",
    "Net worth",
    "Assets, liabilities and net worth, with a breakdown by account type and as-of dates. Skips closed, deleted and ignored accounts; flags missing or old balances and keeps currencies apart.",
    { staleAfterDays: staleAfterDays(7), refresh },
    (input) => insights.netWorth(input),
  );

  tool(
    "credit_card_status",
    "Credit card status",
    "Each open credit card's balance, limit, utilization, statement due date and amount, and bank connection problems.",
    { staleAfterDays: staleAfterDays(3), refresh },
    (input) => insights.creditCardStatus(input),
  );

  tool(
    "find_anomalies",
    "Find unusual charges",
    "Look for possible duplicate charges, recurring price increases and unusually large charges. Returns candidates to review, each with a reason; they are not confirmed errors.",
    {
      dateFrom: isoDate.optional().describe("YYYY-MM-DD. Default: 90 days before dateTo."),
      dateTo: isoDate.optional().describe("YYYY-MM-DD, inclusive. Default: today."),
      accountIds,
      duplicateWindowDays: z.coerce.number().int().min(0).max(14).optional().describe("Max days between duplicates, default 3."),
      minIncreasePercent: z.coerce.number().min(0).max(1000).optional().describe("Smallest price increase to report, default 3."),
      minLargeCharge: z.coerce.number().min(0).optional().describe("Ignore large-charge candidates below this amount, default 100."),
      limit: z.coerce.number().int().min(1).max(200).optional().describe("Max items per section, default 20."),
      refresh,
    },
    (input) => insights.findAnomalies(input),
  );

  tool(
    "sync_status",
    "Sync status",
    "Last successful sync, last error, cache counts and age of accounts, categories and tags. Works when Simplifi is unreachable and never starts a sync.",
    {},
    () => insights.syncStatus(),
    // Activity would bring the next background sync forward.
    false,
  );
}
