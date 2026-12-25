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
let sent: any[];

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
  sent = [];
  const client = {
    getEarliestDateOn: async () => {
      if (offline) throw new Error("offline");
      return { dateOn: "2020-01-01" };
    },
    listTransactions: page(() => transactions),
    listAccounts: page(() => accounts),
    listTags: page(() => tags),
    listCategories: page(() => [{ id: "groceries", name: "Groceries" }]),
    createTransaction: async (payload: any) => (sent.push(payload), { id: "999" }),
    updateTransaction: async (id: string, payload: any) => (sent.push(payload), { id }),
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
