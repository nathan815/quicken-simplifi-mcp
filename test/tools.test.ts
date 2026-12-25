import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { DatabaseContext } from "../src/db/database.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ReferenceDataService } from "../src/services/reference-data-service.js";
import { TransactionToolService } from "../src/services/transaction-tool-service.js";
import { SimplifiAuthService } from "../src/simplifi/auth-service.js";
import { SyncService } from "../src/sync/sync-service.js";
import { isIsoDate } from "../src/utils.js";

const MAX_STALE_MS = 120_000;

const tx = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  accountId: "card",
  postedOn: "2026-12-01",
  payee: "Store",
  coa: { type: "CATEGORY", id: "groceries" },
  amount: -5,
  state: "CLEARED",
  matchState: "NOT_MATCHED",
  source: "QCS_REFRESH",
  type: "CASH_FLOW",
  ...extra,
});

const scheduled = (id: string, extra: Record<string, unknown> = {}) =>
  tx(id, { source: "SCHEDULED_TRANSACTION_PENDING", state: "PENDING", postedOn: "2028-01-21", ...extra });

let dir: string;
let db: DatabaseContext;
let tools: TransactionToolService;
let offline: boolean;
let transactions: any[];
let accounts: any[];
let tags: any[];
let categories: any[];
let sent: any[];
let onUpdate: (id: string, payload: any) => Promise<any>;

const page = (get: () => any[]) => async () => {
  if (offline) throw new Error("offline");
  return { metaData: { asOf: "2026-12-24T00:00:00Z" }, resources: get() };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "simplifi-test-"));
  db = new DatabaseContext(path.join(dir, "cache.db"));
  offline = false;
  transactions = [];
  accounts = [{ id: "card", name: "Card", type: "CREDIT" }];
  tags = [{ id: "t1", name: "Vacation" }];
  categories = [{ id: "groceries", name: "Groceries" }];
  sent = [];
  onUpdate = async (id) => ({ id });
  const client = {
    getEarliestDateOn: async () => {
      if (offline) throw new Error("offline");
      return { dateOn: "2020-01-01" };
    },
    listTransactions: page(() => transactions),
    listAccounts: page(() => accounts),
    listTags: page(() => tags),
    listCategories: page(() => categories),
    createTransaction: async (payload: any) => (sent.push(payload), { id: "999" }),
    updateTransaction: async (id: string, payload: any) => (sent.push(payload), onUpdate(id, payload)),
  } as any;
  const config = { pageLimit: 5000 } as any;
  tools = new TransactionToolService(
    db,
    new SyncService(config, db, client),
    client,
    new ReferenceDataService(config, db, client),
    MAX_STALE_MS,
  );
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ids = (result: any) => result.items.map((t: any) => t.id);
const expireCache = () =>
  db.updateSyncState({ lastSyncAt: new Date(Date.now() - 2 * MAX_STALE_MS).toISOString() });

test("account balances: connected, manual, zero, closed and deleted", async () => {
  const empty = { type: "BANK", balanceAsOf: 0, balanceAsOfOn: "1970-01-01" };
  accounts = [
    { ...empty, id: "a", name: "A", onlineBalance: -100.25, onlineBalanceAt: "2026-12-24T09:00:00Z", currentBalanceAsOf: -110.5, currentBalanceAsOfOn: "2026-12-24" },
    { ...empty, id: "b", name: "B", currentBalanceAsOf: 5000, currentBalanceAsOfOn: "2026-12-24" },
    { ...empty, id: "c", name: "C", currentBalanceAsOf: 0, currentBalanceAsOfOn: "2025-01-03", isClosed: true },
    { ...empty, id: "d", name: "D", isDeleted: true },
  ];
  const result = ((await tools.listAccounts()) as any).accounts;
  assert.deepEqual(
    result.map((a: any) => [a.id, a.balance, a.balanceAsOf, a.isClosed]),
    [
      ["a", -100.25, "2026-12-24T09:00:00Z", undefined],
      ["b", 5000, "2026-12-24", undefined],
      ["c", 0, "2025-01-03", true],
    ],
  );
});

test("create_transaction never copies a scheduled entry", async () => {
  transactions = [scheduled("s1")];
  await tools.listTransactions({});
  await tools.createTransaction({ accountId: "card", date: "2026-12-24", amount: -5, payee: "Cafe" });
  const { source, state, matchState, type } = sent[0];
  assert.deepEqual(
    { source, state, matchState, type },
    { source: "USER_ENTERED", state: "CLEARED", matchState: "NOT_MATCHED", type: "CASH_FLOW" },
  );
  assert.ok(!("id" in sent[0]));
});

test("pending scheduled entries are hidden by default, posted ones are not", async () => {
  const tagged = { tags: [{ id: "t1" }] };
  transactions = [scheduled("s1", tagged), tx("posted", { source: "SCHEDULED_TRANSACTION", ...tagged }), tx("bank", tagged)];
  for (const list of [
    (x: object) => tools.listTransactions(x),
    (x: object) => tools.searchTransactions({ query: "store", ...x }),
    (x: object) => tools.listTransactionsByTag({ tagId: "t1", ...x }),
  ]) {
    assert.deepEqual(ids(await list({})).sort(), ["bank", "posted"]);
    assert.equal(ids(await list({ includeScheduled: true })).length, 3);
  }
  assert.equal(((await tools.searchMerchants({ query: "store" })) as any).merchants[0].count, 2);
});

test("uncategorized list skips investment and scheduled activity", async () => {
  const none = { coa: { type: "UNCATEGORIZED", id: "0" } };
  transactions = [tx("spend", none), tx("dividend", { ...none, type: "INVESTMENT" }), scheduled("s1", none), tx("done")];
  assert.deepEqual(ids(await tools.listUncategorizedTransactions({})), ["spend"]);
});

test("category suggestions never include uncategorized", async () => {
  transactions = [tx("1", { coa: { type: "UNCATEGORIZED", id: "0" } }), tx("2", { coa: { type: "UNCATEGORIZED", id: "0" } }), tx("3")];
  const result = (await tools.suggestCategoriesForMerchant({ merchant: "Store" })) as any;
  assert.deepEqual(result.suggestions.map((s: any) => s.categoryName), ["Groceries"]);
});

test("a failed first sync keeps erroring instead of returning no transactions", async () => {
  offline = true;
  await assert.rejects(tools.listTransactions({}), /offline/);
  await assert.rejects(tools.listTransactions({}), /offline/);
  offline = false;
  transactions = [tx("1")];
  assert.deepEqual(ids(await tools.listTransactions({})), ["1"]);
});

test("a later sync failure serves cached reads with a warning, blocks writes, then recovers", async () => {
  transactions = [tx("1")];
  await tools.listTransactions({});
  expireCache();
  offline = true;
  for (let i = 0; i < 2; i++) {
    const result = (await tools.listTransactions({})) as any;
    assert.deepEqual(ids(result), ["1"]);
    assert.match(result.warning, /offline/);
  }
  await assert.rejects(tools.setTransactionMemo({ transactionId: "1", memo: "x" }), /offline/);
  assert.equal(sent.length, 0);
  offline = false;
  assert.equal(((await tools.listTransactions({})) as any).warning, undefined);
});

test("tagging loads tag names, picks up new tags and rejects unknown ids", async () => {
  transactions = [tx("1")];
  await tools.tagTransaction({ transactionId: "1", tagIds: ["t1"] });
  assert.deepEqual(sent[0].tags, [{ id: "t1", name: "Vacation" }]);

  tags.push({ id: "t2", name: "Work" });
  await tools.tagTransaction({ transactionId: "1", tagIds: ["t1", "t2"] });
  assert.deepEqual(sent[1].tags.map((t: any) => t.name), ["Vacation", "Work"]);

  await assert.rejects(tools.tagTransaction({ transactionId: "1", tagIds: ["nope"] }), /Unknown tag id/);
  await assert.rejects(tools.setTransactionTags({ transactionId: "1", tagIds: ["nope"] }), /Unknown tag id/);
  assert.equal(sent.length, 2);
});

test("MCP tools reject bad dates and expose includeScheduled", async () => {
  assert.ok(isIsoDate("2028-02-29"));
  for (const bad of ["2026-02-29", "2026-1-5", "12/24/2026", "2026-13-01"]) assert.ok(!isIsoDate(bad), bad);

  transactions = [scheduled("s1")];
  const server = createMcpServer(tools, () => {});
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: object) => {
    try {
      return (await client.callTool({ name: "list_transactions", arguments: { ...args } })) as any;
    } catch (error) {
      return { isError: true, content: [{ text: String(error) }] };
    }
  };

  const rejected = await call({ dateFrom: "2026-1-5" });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /YYYY-MM-DD/);
  assert.equal(JSON.parse((await call({ includeScheduled: true })).content[0].text).total, 1);
  assert.equal(JSON.parse((await call({})).content[0].text).total, 0);
  await client.close();
});

const uncategorized = { coa: { type: "UNCATEGORIZED", id: "0" } };

test("results are compact by default and raw with verbose", async () => {
  accounts.push({ id: "bank", name: "Bank", type: "BANK" });
  transactions = [
    tx("plain", { mlInferredPayee: "noise", cpData: { id: "x" }, memo: "", tags: [] }),
    tx("full", { renamedPayee: "Shop", memo: "Note", tags: [{ id: "t1" }] }),
    tx("transfer", { coa: { type: "ACCOUNT", id: "bank" } }),
    tx("none", uncategorized),
    tx("adjust", { coa: { type: "BALANCE_ADJUSTMENT", id: "2" } }),
    tx("gone", { coa: { type: "CATEGORY", id: "missing" }, split: { items: [1] } }),
    scheduled("s1"),
  ];
  const result = (await tools.listTransactions({ includeScheduled: true })) as any;
  const byId = JSON.parse(JSON.stringify(Object.fromEntries(result.items.map((t: any) => [t.id, t]))));
  const plain = {
    id: "plain", date: "2026-12-01", payee: "Store", amount: -5, accountId: "card", accountName: "Card",
    categoryId: "groceries", categoryName: "Groceries", state: "CLEARED",
  };
  assert.deepEqual(byId.plain, plain);
  assert.deepEqual(byId.full, { ...plain, id: "full", payee: "Shop", memo: "Note", tags: [{ id: "t1", name: "Vacation" }] });
  assert.equal(byId.transfer.categoryName, "[Transfer]");
  assert.equal(byId.transfer.transferAccountName, "Bank");
  assert.ok(!("categoryId" in byId.transfer));
  assert.equal(byId.none.categoryName, "[Uncategorized]");
  assert.equal(byId.adjust.categoryName, "[Balance adjustment]");
  assert.equal(byId.gone.categoryName, "[Unknown category]");
  assert.equal(byId.gone.split, true);
  assert.equal(byId.s1.scheduled, true);

  const raw = (await tools.getTransaction({ transactionId: "plain", verbose: true })) as any;
  assert.deepEqual(raw.transaction, transactions[0]);
});

test("updates send only raw fields and reject compact ones", async () => {
  transactions = [tx("1", { cpData: { id: "x" } })];
  const result = (await tools.updateTransaction({ transactionId: "1", patch: { memo: "Hi" } })) as any;
  assert.deepEqual(sent, [{ ...transactions[0], memo: "Hi" }]);
  assert.equal(result.transaction.accountName, "Card");
  await assert.rejects(
    tools.updateTransaction({ transactionId: "1", patch: { categoryName: "Dining", accountName: "Card" } }),
    /read-only fields.*accountName, categoryName/,
  );
  assert.equal(sent.length, 1);
});

test("filters: accounts, category tree, tag, merchant and state", async () => {
  categories = [
    { id: "food", name: "Food" },
    { id: "dining", name: "Dining", parentId: "food" },
    { id: "cafes", name: "Cafes", parentId: "dining" },
  ];
  transactions = [
    tx("a", { accountId: "a1", coa: { type: "CATEGORY", id: "food" } }),
    tx("b", { accountId: "a2", coa: { type: "CATEGORY", id: "cafes" }, state: "PENDING" }),
    // A transfer whose account id happens to equal a category id.
    tx("c", { accountId: "a3", coa: { type: "ACCOUNT", id: "food" }, renamedPayee: "Corner Shop", tags: [{ id: "t1" }] }),
  ];
  const cases: Array<[object, string[]]> = [
    [{ accountIds: ["a1", "a2"] }, ["a", "b"]],
    [{ accountId: "a3", accountIds: ["a1"] }, ["a", "c"]],
    [{ accountId: "a1" }, ["a"]],
    [{ categoryId: "food" }, ["a"]],
    [{ categoryId: "food", includeSubcategories: true }, ["a", "b"]],
    [{ tagId: "t1" }, ["c"]],
    [{ tagName: "vacation" }, ["c"]],
    [{ merchant: "corner" }, ["c"]],
    [{ merchant: "store" }, ["a", "b"]],
    [{ state: "pending" }, ["b"]],
    [{ state: "PENDING", accountId: "a1" }, []],
  ];
  for (const [filter, expected] of cases) {
    const label = JSON.stringify(filter);
    assert.deepEqual(ids(await tools.listTransactions(filter)).sort(), expected, label);
    assert.deepEqual(ids(await tools.searchTransactions({ query: "store", ...filter })).sort(), expected, label);
  }
  await assert.rejects(tools.listTransactions({ categoryId: "nope" }), /Unknown category id/);
  await assert.rejects(tools.listTransactionsByTag({}), /tagId or tagName/);
  assert.deepEqual(ids(await tools.listTransactionsByTag({ tagName: "Vacation" })), ["c"]);

  transactions = transactions.map((t) => ({ ...t, ...uncategorized }));
  const uncat = await tools.listUncategorizedTransactions({ accountIds: ["a1", "a2"], state: "PENDING", refresh: true });
  assert.deepEqual(ids(uncat), ["b"]);
});

test("text searches treat % and _ literally", async () => {
  transactions = [tx("1", { payee: "50% Off_Shop" }), tx("2", { payee: "500 OffXShop" }), tx("3", { payee: "Back\\slash" })];
  tags.push({ id: "t2", name: "a_b" }, { id: "t3", name: "axb" });
  assert.deepEqual(ids(await tools.searchTransactions({ query: "50% off" })), ["1"]);
  assert.deepEqual(ids(await tools.searchTransactions({ query: "k\\s" })), ["3"]);
  assert.deepEqual(ids(await tools.listTransactions({ merchant: "off_s" })), ["1"]);
  assert.equal(((await tools.searchMerchants({ query: "_" })) as any).merchants.length, 1);
  assert.deepEqual(((await tools.searchTags({ query: "a_b" })) as any).tags.map((t: any) => t.id), ["t2"]);
});

test("bulk update: dry run previews without writing, then apply writes and skips unchanged rows", async () => {
  categories.push({ id: "dining", name: "Dining" });
  tags.push({ id: "t2", name: "Work" });
  transactions = [
    tx("1", { ...uncategorized, tags: [{ id: "t1", name: "Vacation" }], cpData: { id: "x" } }),
    tx("2", { coa: { type: "CATEGORY", id: "dining" }, tags: [{ id: "t2", name: "Work" }], memo: "Lunch" }),
  ];
  const input = { transactionIds: ["1", "2", "1"], categoryId: "dining", addTagIds: ["t2"], removeTagIds: ["t1"], memo: "Lunch" };

  const preview = (await tools.bulkUpdateTransactions(input)) as any;
  assert.equal(sent.length, 0);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.summary, { requested: 2, wouldChange: 1, unchanged: 1 });
  assert.deepEqual(preview.unchangedIds, ["2"]);
  assert.deepEqual(preview.changes[0].before, {
    categoryName: "[Uncategorized]", tags: [{ id: "t1", name: "Vacation" }], memo: "",
  });
  assert.deepEqual(preview.changes[0].after, {
    categoryId: "dining", categoryName: "Dining", tags: [{ id: "t2", name: "Work" }], memo: "Lunch",
  });

  const applied = (await tools.bulkUpdateTransactions({ ...input, apply: true })) as any;
  assert.deepEqual(applied.results.map((r: any) => r.status), ["updated", "unchanged"]);
  assert.deepEqual(sent, [
    { ...transactions[0], coa: { type: "CATEGORY", id: "dining" }, tags: [{ id: "t2", name: "Work" }], memo: "Lunch" },
  ]);

  await tools.bulkUpdateTransactions({ ...input, apply: true });
  assert.equal(sent.length, 1);
});

test("bulk update validates everything before writing", async () => {
  categories.push({ id: "system", name: "System", isNotUserAssignable: true });
  transactions = [
    tx("ok"),
    tx("deleted", { isDeleted: true }),
    tx("transfer", { coa: { type: "ACCOUNT", id: "card" } }),
    tx("split", { split: { items: [1] } }),
    tx("broken", { payee: "" }),
    scheduled("s1"),
  ];
  const bulk = (transactionIds: string[], change: object) =>
    tools.bulkUpdateTransactions({ transactionIds, apply: true, ...change });
  const groceries = { categoryId: "groceries" };

  await assert.rejects(bulk(["ok", "nope", "deleted", "s1"], { categoryId: "bad", addTagIds: ["badtag"] }), (error: Error) => {
    for (const part of [/transaction id\(s\): nope/, /deleted.*: deleted/, /scheduled.*: s1/, /category id.*: bad/, /tag id.*badtag/]) {
      assert.match(error.message, part);
    }
    return true;
  });
  await assert.rejects(bulk(["ok"], { categoryId: "system" }), /cannot be assigned/);
  await assert.rejects(bulk(["ok", "transfer"], groceries), /transfers.*: transfer/);
  await assert.rejects(bulk(["ok", "split"], groceries), /split.*: split/);
  await assert.rejects(bulk(["ok", "broken"], { memo: "x" }), /payee: broken/);
  await assert.rejects(bulk(["ok"], { addTagIds: ["t1"], removeTagIds: ["t1"] }), /both/);
  await assert.rejects(bulk(["ok"], { removeTagIds: ["badtag"] }), /unknown tag/);
  await assert.rejects(bulk(["ok"], {}), /Nothing to change/);
  await assert.rejects(bulk([], { memo: "x" }), /at least one/);
  await assert.rejects(bulk(Array.from({ length: 101 }, (_, i) => String(i)), { memo: "x" }), /At most 100/);
  assert.equal(sent.length, 0);
});

test("bulk update reports partial failures per row and can be retried", async () => {
  transactions = ["1", "2", "3"].map((id) => tx(id));
  onUpdate = async (id) => {
    if (id === "2") throw new Error("status=500");
    return id === "3" ? { id, status: "ODD", explanation: "not saved" } : { id };
  };
  const input = { transactionIds: ["1", "2", "3"], memo: "x", apply: true };
  const first = (await tools.bulkUpdateTransactions(input)) as any;
  assert.deepEqual(first.results.map((r: any) => r.status), ["updated", "failed", "unconfirmed"]);
  assert.match(first.results[1].error, /500/);
  assert.equal(first.results[2].response.explanation, "not saved");
  assert.deepEqual(first.retryIds, ["2", "3"]);

  sent = [];
  onUpdate = async (id) => ({ id });
  const second = (await tools.bulkUpdateTransactions(input)) as any;
  assert.deepEqual(second.results.map((r: any) => r.status), ["unchanged", "updated", "updated"]);
  assert.deepEqual(sent.map((t) => t.id).sort(), ["2", "3"]);
  assert.equal(second.retryIds, undefined);
});

test("bulk update limits concurrency and stops when every write fails", async () => {
  transactions = Array.from({ length: 30 }, (_, i) => tx(String(i)));
  const transactionIds = transactions.map((t) => t.id);
  let active = 0;
  let peak = 0;
  onUpdate = async (id) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    return { id };
  };
  await tools.bulkUpdateTransactions({ transactionIds, memo: "x", apply: true });
  assert.equal(sent.length, 30);
  assert.equal(peak, 4);

  sent = [];
  onUpdate = async () => {
    throw new Error("down");
  };
  const { summary } = (await tools.bulkUpdateTransactions({ transactionIds, memo: "y", apply: true })) as any;
  assert.ok(sent.length < 10);
  assert.equal(summary.failed, sent.length);
  assert.equal(summary.failed + summary.notAttempted, 30);
});

test("concurrent requests share one token refresh", async () => {
  const past = new Date(0).toISOString();
  db.saveSimplifiTokens({ accessToken: "old", accessTokenExpiresAt: past, refreshToken: "r1" });
  const auth = new SimplifiAuthService({} as any, db) as any;
  let refreshes = 0;
  auth.refreshToken = async () => {
    refreshes += 1;
    return { accessToken: "new", accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: "r2" };
  };
  assert.deepEqual(await Promise.all([auth.getAccessToken(), auth.getAccessToken()]), ["new", "new"]);
  assert.equal(refreshes, 1);
});

test("MCP: annotations on every tool, single-line JSON, bulk defaults to a dry run", async () => {
  transactions = [tx("1")];
  const server = createMcpServer(tools, () => {});
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  const listed = (await client.listTools()).tools;
  for (const { name, annotations, inputSchema } of listed) {
    assert.equal(typeof annotations?.readOnlyHint, "boolean", name);
    if (!annotations!.readOnlyHint) {
      assert.equal(typeof annotations!.destructiveHint, "boolean", name);
      assert.equal(typeof annotations!.idempotentHint, "boolean", name);
    }
    for (const [param, schema] of Object.entries(inputSchema.properties ?? {})) {
      assert.ok((schema as any).description, `${name}.${param}`);
    }
  }

  const result = (await client.callTool({
    name: "bulk_update_transactions",
    arguments: { transactionIds: ["1"], memo: "x" },
  })) as any;
  const text = result.content[0].text;
  assert.ok(!text.includes("\n"));
  assert.equal(JSON.parse(text).dryRun, true);
  assert.equal(sent.length, 0);
  await client.close();
});
