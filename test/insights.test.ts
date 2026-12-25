import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { DatabaseContext } from "../src/db/database.js";
import { createMcpServer } from "../src/mcp/server.js";
import { inferCadence, previousPeriod } from "../src/services/insights-dates.js";
import { InsightsService } from "../src/services/insights-service.js";
import { ReferenceDataService } from "../src/services/reference-data-service.js";
import { TransactionToolService } from "../src/services/transaction-tool-service.js";
import { SyncService } from "../src/sync/sync-service.js";

// All data here is made up.
const MAX_STALE_MS = 120_000;
const NOW = new Date(2026, 5, 15, 12); // 15 June 2026, local time

let nextId = 0;
const tx = (postedOn: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id: `t${++nextId}`,
  accountId: "card",
  postedOn,
  payee: "Shop",
  coa: { type: "CATEGORY", id: "food" },
  amount,
  state: "CLEARED",
  source: "QCS_REFRESH",
  type: "CASH_FLOW",
  ...extra,
});
const due = (stDueOn: string, amount: number, series: string, extra: Record<string, unknown> = {}) =>
  tx(stDueOn, amount, { source: "SCHEDULED_TRANSACTION_PENDING", state: "PENDING", stModelId: series, stDueOn, ...extra });
const category = (id: string) => ({ coa: { type: "CATEGORY", id } });

let dir: string;
let db: DatabaseContext;
let client: Client;
let offline: boolean;
let requests: number;
let activity: number;
let transactions: any[];
let accounts: any[];
let categories: any[];

const page = (get: () => any[]) => async () => {
  requests += 1;
  if (offline) throw new Error("offline");
  return { metaData: { asOf: "2026-06-15T00:00:00Z" }, resources: get() };
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "simplifi-insights-"));
  db = new DatabaseContext(path.join(dir, "cache.db"));
  offline = false;
  requests = 0;
  activity = 0;
  transactions = [];
  accounts = [
    { id: "card", name: "Card", type: "CREDIT", currency: "USD" },
    { id: "bank", name: "Bank", type: "BANK", currency: "USD" },
  ];
  categories = [
    { id: "food", name: "Food", parentId: "0", categoryType: "EXPENSE" },
    { id: "cafes", name: "Cafes", parentId: "food", categoryType: "EXPENSE" },
    { id: "fun", name: "Fun", parentId: "0", categoryType: "EXPENSE" },
    { id: "pay", name: "Pay", parentId: "0", categoryType: "INCOME" },
    { id: "hidden", name: "Hidden", parentId: "0", categoryType: "EXPENSE", isExcludedFromReports: true },
  ];
  const simplifi = {
    getEarliestDateOn: async () => {
      requests += 1;
      if (offline) throw new Error("offline");
      return { dateOn: "2020-01-01" };
    },
    listTransactions: page(() => transactions),
    listAccounts: page(() => accounts),
    listCategories: page(() => categories),
    listTags: page(() => []),
  } as any;
  const config = { pageLimit: 5000 } as any;
  const reference = new ReferenceDataService(config, db, simplifi);
  const tools = new TransactionToolService(db, new SyncService(config, db, simplifi), simplifi, reference, MAX_STALE_MS);
  const insights = new InsightsService(db, tools, reference, MAX_STALE_MS, () => NOW);
  const server = createMcpServer(tools, () => void (activity += 1), insights);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});

afterEach(async () => {
  await client.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const raw = (name: string, args: object = {}) => client.callTool({ name, arguments: { ...args } }) as Promise<any>;
const call = async (name: string, args: object = {}) => {
  const result = await raw(name, args);
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const expireCache = () => {
  const old = new Date(Date.now() - 2 * MAX_STALE_MS).toISOString();
  db.updateSyncState({ lastSyncAt: old });
  db.updateReferenceSyncState({ categoriesLastSyncAt: old });
  db.saveAccountsLastSyncAt(old);
};
const nets = (result: any) => Object.fromEntries(result.groups.map((g: any) => [g.name, g.net]));

const DATA_TOOLS = ["spending_summary", "list_upcoming", "list_subscriptions", "net_worth", "credit_card_status", "find_anomalies"];

test("all insight tools are registered as read-only", async () => {
  const { tools } = await client.listTools();
  for (const name of [...DATA_TOOLS, "sync_status"]) {
    const found = tools.find((tool) => tool.name === name);
    assert.equal(found?.annotations?.readOnlyHint, true, name);
  }
});

test("spending_summary excludes non-spending, reports it, and keeps refunds and income apart", async () => {
  accounts.push({ id: "gone", name: "Gone", type: "BANK", isDeleted: true });
  transactions = [
    tx("2026-06-01", -100),
    tx("2026-06-02", -20.1, category("cafes")),
    tx("2026-06-02", -0.2, category("cafes")),
    tx("2026-06-03", 30), // refund
    tx("2026-06-04", 2000, category("pay")),
    tx("2026-06-04", 15, { coa: { type: "UNCATEGORIZED", id: "0" } }),
    tx("2026-06-05", -7, { coa: { type: "UNCATEGORIZED", id: "0" }, source: "QCS_REFRESH_BANK_PENDING", state: "PENDING" }),
    tx("2026-06-05", -8, { source: "SCHEDULED_TRANSACTION" }), // really posted
    // Everything below must not count.
    tx("2026-06-06", -1000, { isDeleted: true }),
    due("2026-06-07", -1000, "s"),
    tx("2026-06-08", -1000, { coa: { type: "ACCOUNT", id: "bank" }, isExcludedFromReports: true }),
    tx("2026-06-08", -1000, { coa: { type: "BALANCE_ADJUSTMENT", id: "1" } }),
    tx("2026-06-08", -1000, { type: "INVESTMENT" }),
    tx("2026-06-08", -1000, { isExcludedFromReports: true }),
    tx("2026-06-08", -500, category("hidden")),
    tx("2026-06-08", -1000, { accountId: "gone" }),
    tx("2026-05-31", -1000),
    tx("2026-06-16", -1000),
  ];
  const result = await call("spending_summary");
  assert.deepEqual([result.dateFrom, result.dateTo], ["2026-06-01", "2026-06-15"]);
  assert.deepEqual(result.totals, {
    spending: 135.3,
    refunds: 30,
    net: 105.3,
    chargeCount: 5,
    refundCount: 1,
    income: 2000,
    incomeCount: 1,
    uncategorizedInflow: { count: 1, amount: 15 },
    bankPendingIncluded: { count: 1, net: 7 },
  });
  assert.deepEqual(nets(result), { Food: 78, "Food: Cafes": 20.3, "(uncategorized)": 7 });
  assert.deepEqual(Object.fromEntries(result.excluded.map((e: any) => [e.reason, e.count])), {
    deleted: 1,
    pendingScheduled: 1,
    transfer: 1,
    balanceAdjustment: 1,
    investmentActivity: 1,
    excludedFromReports: 2,
    deletedOrIgnoredAccount: 1,
  });

  assert.deepEqual(nets(await call("spending_summary", { rollUpCategories: true })), { Food: 98.3, "(uncategorized)": 7 });
  const all = await call("spending_summary", { includeExcludedFromReports: true });
  assert.equal(all.totals.net, 1605.3); // still no transfer
});

test("spending_summary aggregates every row, not one page", async () => {
  transactions = Array.from({ length: 1234 }, () => tx("2026-06-02", -1));
  const result = await call("spending_summary", { groupBy: "merchant" });
  assert.equal(result.totals.net, 1234);
  assert.equal(result.groups[0].chargeCount, 1234);
});

test("spending_summary groups by month, account, merchant and tag; filters accounts", async () => {
  const a = { id: "a", name: "Trip" };
  const b = { id: "b", name: "Work" };
  transactions = [
    tx("2026-05-10", -10, { tags: [a, b] }),
    tx("2026-06-10", -5, { payee: "SHOP", accountId: "bank", tags: [a] }),
    tx("2026-06-11", -1),
    tx("2026-06-12", 100, category("pay")),
  ];
  const range = { dateFrom: "2026-05-01" };
  const months = await call("spending_summary", { groupBy: "month", ...range });
  assert.deepEqual(months.groups.map((g: any) => [g.name, g.net, g.income]), [["2026-05", 10, 0], ["2026-06", 6, 100]]);
  assert.deepEqual(nets(await call("spending_summary", { groupBy: "account", ...range })), { Card: 11, Bank: 5 });
  assert.deepEqual(nets(await call("spending_summary", { groupBy: "merchant", ...range })), { Shop: 16 });

  const tags = await call("spending_summary", { groupBy: "tag", ...range });
  assert.deepEqual(nets(tags), { Trip: 15, Work: 10, "(untagged)": 1 });
  assert.equal(tags.totals.net, 16);
  assert.deepEqual(tags.multiTagged, { count: 1, net: 10 });
  assert.match(tags.notes.join(" "), /several tags/);

  const limited = await call("spending_summary", { groupBy: "tag", limit: 1, ...range });
  assert.deepEqual(limited.otherGroups, { count: 2, net: 11 });

  assert.equal((await call("spending_summary", { accountIds: ["bank"], ...range })).totals.net, 5);
  for (const bad of [{ accountIds: ["nope"] }, { dateFrom: "2026-06-10", dateTo: "2026-06-01" }]) {
    assert.equal((await raw("spending_summary", bad)).isError, true);
  }
});

test("spending_summary compares with the previous period, including groups that disappeared", async () => {
  transactions = [
    tx("2026-04-01", -1),
    tx("2026-05-01", -40),
    tx("2026-05-15", -10, category("fun")),
    tx("2026-05-16", -999), // after the matching days of May
    tx("2026-06-15", -60),
  ];
  const result = await call("spending_summary", { compareToPrevious: true });
  assert.deepEqual([result.comparison.dateFrom, result.comparison.dateTo], ["2026-05-01", "2026-05-15"]);
  assert.deepEqual(result.comparison.net, { previousNet: 50, change: 10, changePercent: 20 });
  assert.equal(result.comparison.note, undefined);
  assert.deepEqual(
    result.groups.map((g: any) => [g.name, g.net, g.previousNet, g.change, g.changePercent]),
    [["Food", 60, 40, 20, 50], ["Fun", 0, 10, -10, -100]],
  );

  const early = await call("spending_summary", { dateFrom: "2026-04-01", dateTo: "2026-04-30", compareToPrevious: true });
  assert.match(early.comparison.note, /incomplete/);
  assert.equal(early.comparison.net.changePercent, null);
});

test("previousPeriod and inferCadence", () => {
  const previous = (from: string, to: string) => Object.values(previousPeriod(from, to));
  assert.deepEqual(previous("2026-03-01", "2026-03-31"), ["2026-02-01", "2026-02-28"]);
  assert.deepEqual(previous("2026-02-01", "2026-02-28"), ["2026-01-01", "2026-01-31"]);
  assert.deepEqual(previous("2026-03-01", "2026-03-30"), ["2026-02-01", "2026-02-28"]);
  assert.deepEqual(previous("2026-01-01", "2026-06-15"), ["2025-07-01", "2025-12-15"]);
  assert.deepEqual(previous("2026-01-05", "2026-01-11"), ["2025-12-29", "2026-01-04"]);

  const cadence = (...dates: string[]) => inferCadence(dates)?.label;
  assert.equal(cadence("2026-01-31", "2026-02-28", "2026-03-31"), "monthly");
  assert.equal(cadence("2026-01-01", "2026-01-15", "2026-01-29", "2026-02-12"), "every 2 weeks");
  assert.equal(cadence("2026-01-01", "2026-01-15", "2026-02-01", "2026-02-15", "2026-03-01"), "twice a month");
  assert.equal(cadence("2026-01-01", "2026-04-01"), "quarterly");
  assert.equal(cadence("2025-06-20", "2026-06-20"), "yearly");
  assert.equal(cadence("2026-01-01"), undefined);
});

test("list_upcoming windows, flags overdue entries and separates transfers", async () => {
  transactions = [
    due("2026-06-10", -25, "late", { isBill: true }),
    due("2026-06-15", -50, "today"),
    due("2026-07-01", 1000, "pay", category("pay")),
    due("2026-07-02", -300, "move", { coa: { type: "ACCOUNT", id: "bank" } }),
    due("2026-07-20", -99, "later"),
    due("2026-06-20", -99, "deleted", { isDeleted: true }),
    tx("2026-06-20", -99, { source: "SCHEDULED_TRANSACTION" }),
  ];
  const result = await call("list_upcoming");
  assert.deepEqual(
    result.items.map((i: any) => [i.dueOn, i.kind, i.amount, i.overdueDays]),
    [["2026-06-10", "bill", -25, 5], ["2026-06-15", "bill", -50, undefined], ["2026-07-01", "income", 1000, undefined], ["2026-07-02", "transfer", -300, undefined]],
  );
  assert.deepEqual(result.totals, {
    bills: { count: 1, amount: -50 },
    income: { count: 1, amount: 1000 },
    net: 950,
    transfers: { count: 1, amount: -300 },
  });
  assert.equal(result.overdueTotals.bills.amount, -25);

  const cut = await call("list_upcoming", { days: 60, limit: 1 });
  assert.deepEqual([cut.count, cut.items.length, cut.totals.bills.amount], [5, 1, -149]);
});

test("list_subscriptions returns one row per series with cadence and cost", async () => {
  const sub = { isSubscription: true };
  transactions = [
    due("2026-07-01", -10, "music", { payee: "Music", ...sub }),
    due("2026-08-01", -10, "music", { payee: "Music", ...sub }),
    due("2026-09-01", -10, "music", { payee: "Music", ...sub }),
    due("2027-03-01", -120, "yearly", { payee: "Storage", ...sub }),
    tx("2026-03-01", -115, { payee: "Storage" }),
    due("2026-08-08", -5, "mystery", { payee: "Mystery", ...sub }),
    due("2026-07-01", -80, "power", { payee: "Power", isBill: true }),
    due("2026-08-01", -80, "power", { payee: "Power", isBill: true }),
    due("2026-07-01", 1000, "pay", category("pay")),
  ];
  const result = await call("list_subscriptions");
  assert.deepEqual(
    result.items.map((i: any) => [i.name, i.cadence, i.amount, i.estimatedMonthlyCost, i.estimatedYearlyCost, i.nextDueOn]),
    [
      ["Music", "monthly", 10, 10, 120, "2026-07-01"],
      ["Storage", "yearly", 120, 10, 120, "2027-03-01"],
      ["Mystery", "unknown", 5, null, null, "2026-08-08"],
    ],
  );
  assert.deepEqual(result.totals, { estimatedMonthlyCost: 20, estimatedYearlyCost: 240, withoutEstimate: 1 });
  assert.deepEqual(result.notListed, { income: 1, transfers: 0, otherRecurring: 1 });
  assert.deepEqual((await call("list_subscriptions", { kind: "bills" })).items.map((i: any) => i.name), ["Power"]);
  assert.equal((await call("list_subscriptions", { kind: "all" })).count, 4);
});

test("net_worth splits assets and liabilities, flags bad balances and keeps currencies apart", async () => {
  const fresh = { currency: "USD", currentBalanceAsOfOn: "2026-06-15" };
  accounts = [
    { id: "a", type: "BANK", currency: "USD", isConnected: true, onlineBalance: 1000.5, onlineBalanceAt: "2026-06-15T09:00:00Z", lastSuccessfulRefreshAt: "2026-06-15T09:00:00Z", currentBalanceAsOf: 1, balanceAsOf: 0 },
    { id: "b", type: "CREDIT", ...fresh, currentBalanceAsOf: -200 },
    { id: "c", type: "LOAN", ...fresh, currentBalanceAsOf: 50 },
    { id: "d", type: "REAL_ESTATE", ...fresh, currentBalanceAsOf: 5000, currentBalanceAsOfOn: "2026-01-01" },
    { id: "e", type: "BANK", currency: "USD", balanceAsOf: 0 },
    { id: "f", type: "BANK", ...fresh, currency: "EUR", currentBalanceAsOf: 70 },
    { id: "g", type: "BANK", ...fresh, currentBalanceAsOf: 9999, isClosed: true },
    { id: "h", type: "BANK", ...fresh, currentBalanceAsOf: 9999, isDeleted: true },
  ];
  const result = await call("net_worth");
  assert.deepEqual(result.totals, [
    { currency: "USD", assets: 6000.5, liabilities: 150, netWorth: 5850.5 },
    { currency: "EUR", assets: 70, liabilities: 0, netWorth: 70 },
  ]);
  assert.deepEqual(result.excludedAccounts, { deleted: 1, closed: 1, ignored: 0 });
  const flags = Object.fromEntries(result.accounts.map((a: any) => [a.id, a.flags?.join() ?? ""]));
  assert.deepEqual([flags.a, flags.b, flags.f], ["", "", ""]);
  assert.match(flags.c, /positive balance/);
  assert.match(flags.d, /165 days old/);
  assert.match(flags.e, /missing balance/);
  assert.match(result.notes.join(" "), /Mixed currencies/);
  assert.equal(result.byType.find((t: any) => t.type === "REAL_ESTATE").oldestBalanceAsOf, "2026-01-01");
});

test("credit_card_status reports utilization, statement status and connection problems", async () => {
  const card = (id: string, extra: object) => ({
    id,
    name: id, // accounts come back ordered by name
    type: "CREDIT",
    currency: "USD",
    isConnected: true,
    onlineBalance: -250,
    onlineBalanceAt: "2026-06-15T09:00:00Z",
    creditLimit: 1000,
    lastSuccessfulRefreshAt: "2026-06-15T09:00:00Z",
    statementCloseAt: "2026-05-28T12:00:00Z",
    statementDueAt: "2026-06-20T12:00:00Z",
    statementDueAmount: -100,
    statementMinPayment: 25,
    cpData: { aggregators: [{ aggStatus: "OK" }] },
    ...extra,
  });
  accounts = [
    card("due", { statementLastPaymentAt: "2026-05-20T12:00:00Z", statementLastPaymentAmount: 100 }),
    card("paid", { statementDueAt: "2026-06-10T12:00:00Z", statementLastPaymentAt: "2026-06-09T12:00:00Z", statementLastPaymentAmount: 100 }),
    card("part", { statementLastPaymentAt: "2026-06-09T12:00:00Z", statementLastPaymentAmount: 40, cpData: { aggregators: [{ aggStatus: "LOGIN_FAILED" }] } }),
    card("late", { statementDueAt: "2026-06-10T12:00:00Z", lastSuccessfulRefreshAt: "2026-06-01T09:00:00Z" }),
    { id: "manual", name: "manual", type: "CREDIT", currency: "USD", currentBalanceAsOf: 10, currentBalanceAsOfOn: "2026-06-15" },
    card("closed", { isClosed: true }),
    { id: "bank", type: "BANK" },
  ];
  const result = await call("credit_card_status");
  assert.deepEqual(
    result.cards.map((c: any) => [c.id, c.balanceOwed, c.utilizationPercent, c.statement?.status, c.statement?.daysUntilDue, c.connection.status]),
    [
      ["due", 250, 25, "due", 5, "ok"],
      ["late", 250, 25, "due_date_passed", -5, "stale"],
      ["manual", -10, null, undefined, undefined, "manual"],
      ["paid", 250, 25, "paid", -5, "ok"],
      ["part", 250, 25, "payment_made", 5, "error"],
    ],
  );
  assert.equal(result.cards[0].statement.amount, 100);
  assert.deepEqual(result.totals, [
    { currency: "USD", balanceOwed: 990, creditLimit: 4000, utilizationPercent: 25, cardsWithoutUtilization: 1 },
  ]);
});

test("find_anomalies: duplicates", async () => {
  transactions = [
    tx("2026-06-01", -42, { payee: "Gym" }),
    tx("2026-06-03", -42, { payee: "Gym", source: "QCS_REFRESH_BANK_PENDING" }),
    tx("2026-06-01", -30, { payee: "Other" }),
    tx("2026-06-01", -30, { payee: "Other", accountId: "bank" }), // different account
    tx("2026-06-05", -30, { payee: "Other" }), // outside the window
    tx("2026-06-01", -500, { payee: "Move", coa: { type: "ACCOUNT", id: "bank" } }),
    tx("2026-06-01", -500, { payee: "Move", coa: { type: "ACCOUNT", id: "bank" } }),
    ...["01", "02", "03", "04", "05", "06"].map((day) => tx(`2026-06-${day}`, -50, { payee: "Bus" })),
  ];
  const { possibleDuplicates } = await call("find_anomalies");
  assert.deepEqual(possibleDuplicates.items.map((i: any) => [i.merchant, i.chargeCount]), [["Gym", 2], ["Bus", 6]]);
  assert.match(possibleDuplicates.items[0].reason, /pending at the bank/);
  assert.match(possibleDuplicates.items[1].reason, /may be normal/);
});

test("find_anomalies: price increases", async () => {
  const monthly = (payee: string, amounts: number[], extra: object = {}) =>
    amounts.map((amount, i) => tx(`2026-0${i + 2}-05`, -amount, { payee, ...extra }));
  transactions = [
    ...monthly("Video", [10, 10, 10, 10, 12]),
    ...monthly("Power", [80, 95, 60, 110, 130]), // always varies
    ...monthly("Once", [10, 10, 10, 15, 10]), // went back down
    ...monthly("Music", [5, 5, 5, 5, 5], { stModelId: "music" }),
    due("2026-07-05", -6, "music", { payee: "Music" }),
    ...["2026-06-01", "2026-06-02", "2026-06-05"].map((d) => tx(d, -3, { payee: "Cafe" })),
    tx("2026-06-14", -4, { payee: "Cafe" }), // not regular
  ];
  const { priceIncreases } = await call("find_anomalies");
  assert.deepEqual(
    priceIncreases.items.map((i: any) => [i.merchant, i.previousAmount, i.newAmount, i.increasePercent, i.yearlyDifference, i.isUpcoming]),
    [["Video", 10, 12, 20, 24, undefined], ["Music", 5, 6, 20, 12, true]],
  );
});

test("find_anomalies: large charges", async () => {
  transactions = [
    ...Array.from({ length: 10 }, (_, i) => tx(`2026-04-${10 + i}`, -20 - i)),
    tx("2026-06-01", -400),
    tx("2026-06-02", -90), // below the minimum
    tx("2026-06-03", -300, { payee: "New place" }), // compared with its category
    tx("2026-06-04", -900, { payee: "First sofa", ...category("fun") }), // nothing to compare with
    tx("2026-06-05", 900), // refund
  ];
  const { largeCharges } = await call("find_anomalies");
  assert.deepEqual(largeCharges.items.map((i: any) => [i.merchant, i.amount]), [["Shop", 400]]);
  assert.match(largeCharges.items[0].reason, /this merchant/);

  transactions = [tx("2026-06-06", -500, { payee: "New place" })];
  const again = await call("find_anomalies", { refresh: true });
  assert.match(again.largeCharges.items[0].reason, /category Food/);
});

test("every tool handles an account with no data", async () => {
  accounts = [];
  categories = [];
  const summary = await call("spending_summary", { compareToPrevious: true });
  assert.deepEqual([summary.totals.net, summary.groups, summary.excluded], [0, [], []]);
  assert.equal((await call("list_upcoming")).count, 0);
  assert.equal((await call("list_subscriptions")).count, 0);
  assert.deepEqual((await call("net_worth")).totals, []);
  assert.equal((await call("credit_card_status")).count, 0);
  assert.equal((await call("find_anomalies")).possibleDuplicates.count, 0);
  assert.equal((await call("sync_status")).cache.earliestTransactionOn, null);
});

test("sync failure: error without a cache, cached data with a warning otherwise", async () => {
  offline = true;
  for (const name of DATA_TOOLS) {
    const result = await raw(name);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /offline/);
  }

  offline = false;
  transactions = [tx("2026-06-01", -5)];
  for (const name of DATA_TOOLS) assert.equal((await call(name)).warning, undefined, name);

  expireCache();
  offline = true;
  for (const name of DATA_TOOLS) assert.match((await call(name)).warning, /cached data last synced at .*offline/, name);
  assert.equal((await call("spending_summary")).totals.net, 5);
});

test("sync_status never contacts Simplifi and reports errors, counts and age", async () => {
  const before = await call("sync_status");
  assert.equal(before.health, "never_synced");
  assert.deepEqual([requests, activity], [0, 0]);

  transactions = [tx("2026-06-01", -5), tx("2026-06-02", -5, { isDeleted: true }), due("2026-07-01", -5, "s")];
  await call("spending_summary");
  assert.equal((await call("sync_status")).health, "ok");

  expireCache();
  offline = true;
  await call("spending_summary");
  const seen = requests;
  const status = await call("sync_status");
  assert.equal(requests, seen);
  assert.equal(status.health, "last_sync_failed");
  assert.match(status.transactions.lastError, /offline/);
  assert.ok(status.transactions.lastSuccessfulSyncAt);
  assert.ok(status.referenceData.accounts.lastSyncAt);
  assert.equal(status.referenceData.tags.lastSyncAt, null);
  assert.deepEqual(status.cache, {
    transactions: 3,
    deletedTransactions: 1,
    pendingScheduledTransactions: 1,
    accounts: 2,
    categories: 5,
    tags: 0,
    earliestTransactionOn: "2026-06-01",
    latestTransactionOn: "2026-06-01",
  });
});
