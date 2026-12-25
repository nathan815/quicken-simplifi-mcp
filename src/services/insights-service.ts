import type { DatabaseContext } from "../db/database.js";
import {
  PENDING_SCHEDULED,
  selectCacheCounts,
  selectPendingScheduled,
  selectTransactions,
  type InsightRow,
} from "../db/insights-queries.js";
import type { Account, Category } from "../types.js";
import {
  addDays,
  daysBetween,
  inferCadence,
  localDate,
  median,
  monthStart,
  previousPeriod,
  type Cadence,
} from "./insights-dates.js";
import type { ReferenceDataService } from "./reference-data-service.js";
import type { TransactionToolService } from "./transaction-tool-service.js";

export type SpendingGroupBy = "category" | "merchant" | "month" | "account" | "tag";

export interface SpendingSummaryInput {
  groupBy?: SpendingGroupBy;
  dateFrom?: string;
  dateTo?: string;
  accountIds?: string[];
  rollUpCategories?: boolean;
  compareToPrevious?: boolean;
  includeExcludedFromReports?: boolean;
  limit?: number;
  refresh?: boolean;
}

export interface FindAnomaliesInput {
  dateFrom?: string;
  dateTo?: string;
  accountIds?: string[];
  duplicateWindowDays?: number;
  minIncreasePercent?: number;
  minLargeCharge?: number;
  limit?: number;
  refresh?: boolean;
}

type ExclusionReason =
  | "deleted"
  | "pendingScheduled"
  | "investmentActivity"
  | "transfer"
  | "balanceAdjustment"
  | "excludedFromReports"
  | "deletedOrIgnoredAccount"
  | "missingAmount";

type Flow = "spending" | "refund" | "income" | "uncategorizedInflow";

interface Reference {
  accounts: Map<string, Account>;
  categories: Map<string, Category>;
}

interface Bucket {
  key: string;
  id: string | null;
  name: string;
  spending: number;
  refunds: number;
  income: number;
  chargeCount: number;
  refundCount: number;
}

const BANK_PENDING = "QCS_REFRESH_BANK_PENDING";
/** Baseline history for anomalies: long enough to contain a full year of a recurring charge. */
const HISTORY_DAYS = 400;

const round = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100 || 0;
const sum = (values: number[]): number => round(values.reduce((a, b) => a + b, 0));
const percent = (value: number): number => Math.round(value * 1000) / 10;
const merchantKey = (row: InsightRow): string => (row.merchant ?? "").toLowerCase().replace(/\s+/g, " ");
const usd = (value: number): string => value.toFixed(2);

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

/** Read-only summaries computed from the local cache. */
export class InsightsService {
  public constructor(
    private readonly db: DatabaseContext,
    private readonly reader: Pick<TransactionToolService, "refreshForRead">,
    private readonly referenceData: ReferenceDataService,
    private readonly maxStaleMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // ---------------------------------------------------------------- spending_summary

  public async spendingSummary(input: SpendingSummaryInput): Promise<Record<string, unknown>> {
    const by = input.groupBy ?? "category";
    const dateTo = input.dateTo ?? localDate(this.now());
    const dateFrom = input.dateFrom ?? monthStart(dateTo);
    this.assertRange(dateFrom, dateTo);

    const warning = await this.refreshAll(input.refresh);
    const reference = this.loadReference();
    this.assertAccounts(input.accountIds, reference);

    const current = this.summarize(dateFrom, dateTo, by, input, reference);
    const notes = [
      "Amounts are positive. net = spending - refunds. Income is reported only in totals (and per month) and never reduces spending.",
    ];
    if (by === "tag") {
      notes.push(
        "A transaction with several tags counts in full under each of them, so tag groups can add up to more than totals. Totals count every transaction once.",
      );
    }
    if (current.currencies.length > 1) {
      notes.push(`Accounts use several currencies (${current.currencies.join(", ")}); amounts are added without conversion.`);
    }

    const limit = input.limit ?? 50;
    let groups = current.groups.map((bucket) => this.presentBucket(bucket, by));
    let comparison: Record<string, unknown> | undefined;

    if (input.compareToPrevious) {
      const range = previousPeriod(dateFrom, dateTo);
      const previous = this.summarize(range.dateFrom, range.dateTo, by, input, reference);
      const change = (now: number, before: number) => ({
        previousNet: round(before),
        change: round(now - before),
        changePercent: before > 0 ? percent((now - before) / before) : null,
      });
      const net = (bucket: Bucket) => bucket.spending - bucket.refunds;

      if (by === "month") {
        notes.push("Months are not compared one by one; see comparison for the period totals.");
      } else {
        const before = new Map(previous.groups.map((bucket) => [bucket.key, bucket]));
        groups = current.groups.map((bucket) => {
          const match = before.get(bucket.key);
          before.delete(bucket.key);
          return { ...this.presentBucket(bucket, by), ...change(net(bucket), match ? net(match) : 0) };
        });
        // Groups that had spending before and none now are often the most interesting change.
        for (const gone of before.values()) {
          const empty = { ...gone, spending: 0, refunds: 0, income: 0, chargeCount: 0, refundCount: 0 };
          groups.push({ ...this.presentBucket(empty, by), ...change(0, net(gone)) });
        }
      }

      const { earliestTransactionOn } = selectCacheCounts(this.db);
      comparison = {
        ...range,
        totals: previous.totals,
        net: change(current.totals.net, previous.totals.net),
        excluded: previous.excluded,
        ...(!earliestTransactionOn || range.dateFrom < earliestTransactionOn
          ? { note: `Cached transactions start at ${earliestTransactionOn ?? "no date"}; the previous period may be incomplete.` }
          : {}),
      };
    }

    const shown = groups.slice(0, limit);
    const rest = groups.slice(limit);
    return {
      dateFrom,
      dateTo,
      groupBy: by,
      ...(input.accountIds?.length ? { accountIds: input.accountIds } : {}),
      totals: current.totals,
      groupCount: groups.length,
      groups: shown,
      ...(rest.length ? { otherGroups: { count: rest.length, net: sum(rest.map((group) => group.net)) } } : {}),
      ...(by === "tag" ? { multiTagged: current.multiTagged } : {}),
      ...(comparison ? { comparison } : {}),
      excluded: current.excluded,
      notes,
      ...warning,
    };
  }

  private summarize(dateFrom: string, dateTo: string, by: SpendingGroupBy, input: SpendingSummaryInput, reference: Reference) {
    const wanted = input.accountIds?.length ? new Set(input.accountIds) : null;
    const rows = selectTransactions(this.db, dateFrom, dateTo).filter((row) => !wanted || wanted.has(row.accountId ?? ""));

    const excluded = new Map<ExclusionReason, { count: number; amount: number }>();
    const buckets = new Map<string, Bucket>();
    const currencies = new Set<string>();
    const total: Bucket = { key: "", id: null, name: "total", spending: 0, refunds: 0, income: 0, chargeCount: 0, refundCount: 0 };
    let incomeCount = 0;
    let inflow = { count: 0, amount: 0 };
    let bankPending = { count: 0, net: 0 };
    let multiTagged = { count: 0, net: 0 };

    for (const row of rows) {
      const reason = this.exclusionReason(row, reference, input.includeExcludedFromReports);
      if (reason) {
        const entry = excluded.get(reason) ?? { count: 0, amount: 0 };
        excluded.set(reason, { count: entry.count + 1, amount: entry.amount + (row.amount ?? 0) });
        continue;
      }

      const amount = row.amount!;
      const flow = this.flowOf(row, reference);
      const currency = reference.accounts.get(row.accountId ?? "")?.currency;
      if (typeof currency === "string") currencies.add(currency);

      if (flow === "uncategorizedInflow") {
        inflow = { count: inflow.count + 1, amount: inflow.amount + amount };
        continue;
      }
      if (flow === "income") {
        incomeCount += 1;
        total.income += amount;
        // Months show income next to spending; other groupings are about spending only.
        if (by !== "month") continue;
      } else {
        if (row.source === BANK_PENDING) bankPending = { count: bankPending.count + 1, net: bankPending.net - amount };
        if (row.tags.length > 1) multiTagged = { count: multiTagged.count + 1, net: multiTagged.net - amount };
        this.addSpending(total, flow, amount);
      }

      for (const { key, id, name } of this.groupKeys(row, by, reference, input.rollUpCategories)) {
        const bucket = buckets.get(key) ?? { key, id, name, spending: 0, refunds: 0, income: 0, chargeCount: 0, refundCount: 0 };
        buckets.set(key, bucket);
        if (flow === "income") bucket.income += amount;
        else this.addSpending(bucket, flow, amount);
      }
    }

    const groups = [...buckets.values()].sort((a, b) =>
      by === "month"
        ? a.name.localeCompare(b.name)
        : b.spending - b.refunds - (a.spending - a.refunds) || a.name.localeCompare(b.name),
    );
    return {
      totals: {
        spending: round(total.spending),
        refunds: round(total.refunds),
        net: round(total.spending - total.refunds),
        chargeCount: total.chargeCount,
        refundCount: total.refundCount,
        income: round(total.income),
        incomeCount,
        // Money in with no known category could be income or a refund, so it is neither.
        uncategorizedInflow: { count: inflow.count, amount: round(inflow.amount) },
        bankPendingIncluded: { count: bankPending.count, net: round(bankPending.net) },
      },
      groups,
      currencies: [...currencies].sort(),
      multiTagged: { count: multiTagged.count, net: round(multiTagged.net) },
      excluded: [...excluded].map(([reason, entry]) => ({ reason, count: entry.count, signedAmount: round(entry.amount) })),
    };
  }

  private addSpending(bucket: Bucket, flow: Flow, amount: number): void {
    if (flow === "refund") {
      bucket.refunds += amount;
      bucket.refundCount += 1;
    } else {
      bucket.spending -= amount;
      bucket.chargeCount += 1;
    }
  }

  private presentBucket(bucket: Bucket, by: SpendingGroupBy) {
    return {
      ...(by === "month" || by === "merchant" ? {} : { id: bucket.id }),
      name: bucket.name,
      spending: round(bucket.spending),
      refunds: round(bucket.refunds),
      net: round(bucket.spending - bucket.refunds),
      chargeCount: bucket.chargeCount,
      refundCount: bucket.refundCount,
      ...(by === "month" ? { income: round(bucket.income) } : {}),
    };
  }

  private groupKeys(
    row: InsightRow,
    by: SpendingGroupBy,
    reference: Reference,
    rollUp = false,
  ): Array<{ key: string; id: string | null; name: string }> {
    switch (by) {
      case "month": {
        const month = row.date.slice(0, 7);
        return [{ key: month, id: null, name: month }];
      }
      case "merchant":
        return [{ key: merchantKey(row), id: null, name: row.merchant ?? "(no merchant)" }];
      case "account": {
        const name = this.accountName(row, reference) ?? "(unknown account)";
        return [{ key: row.accountId ?? "", id: row.accountId, name }];
      }
      case "tag":
        if (row.tags.length === 0) return [{ key: "", id: null, name: "(untagged)" }];
        return [...new Map(row.tags.map((tag) => [tag.id, tag])).values()].map((tag) => ({
          key: tag.id,
          id: tag.id,
          name: tag.name ?? tag.id,
        }));
      case "category": {
        if (this.isUncategorized(row)) return [{ key: "", id: null, name: "(uncategorized)" }];
        let category = reference.categories.get(row.coaId!);
        const seen = new Set<string>();
        while (rollUp && category?.parentId && !seen.has(category.id!) && reference.categories.has(category.parentId)) {
          seen.add(category.id!);
          category = reference.categories.get(category.parentId);
        }
        const id = category?.id ?? row.coaId!;
        const parent = rollUp ? undefined : reference.categories.get(category?.parentId ?? "")?.name;
        const name = category?.name ?? `(unknown category ${id})`;
        return [{ key: id, id, name: parent ? `${parent}: ${name}` : name }];
      }
    }
  }

  // ------------------------------------------------------------------- list_upcoming

  public async listUpcoming(input: {
    days?: number;
    accountIds?: string[];
    limit?: number;
    refresh?: boolean;
  }): Promise<Record<string, unknown>> {
    const warning = await this.refreshAll(input.refresh);
    const reference = this.loadReference();
    this.assertAccounts(input.accountIds, reference);

    const today = localDate(this.now());
    const until = addDays(today, input.days ?? 30);
    const rows = this.pendingScheduled(reference, input.accountIds).filter((row) => row.date <= until);
    const items = rows.map((row) => {
      const overdueDays = daysBetween(row.date, today);
      return {
        id: row.id,
        seriesId: row.seriesId,
        dueOn: row.date,
        payee: row.merchant,
        amount: row.amount,
        kind: this.upcomingKind(row),
        account: this.accountName(row, reference),
        category: reference.categories.get(row.coaId ?? "")?.name,
        ...(row.isSubscription ? { isSubscription: true } : {}),
        ...(row.isBill ? { isBill: true } : {}),
        ...(overdueDays > 0 ? { isOverdue: true, overdueDays } : {}),
      };
    });

    const totalsOf = (list: typeof items) => {
      const pick = (kind: string) => list.filter((item) => item.kind === kind).map((item) => item.amount ?? 0);
      const bills = pick("bill");
      const income = pick("income");
      const transfers = pick("transfer");
      return {
        bills: { count: bills.length, amount: sum(bills) },
        income: { count: income.length, amount: sum(income) },
        net: sum([...bills, ...income]),
        transfers: { count: transfers.length, amount: sum(transfers) },
      };
    };
    const overdue = items.filter((item) => item.isOverdue);
    const limit = input.limit ?? 100;
    return {
      dateFrom: today,
      dateTo: until,
      totals: totalsOf(items.filter((item) => !item.isOverdue)),
      overdueTotals: totalsOf(overdue),
      count: items.length,
      ...(items.length > limit ? { truncatedTo: limit } : {}),
      items: items.slice(0, limit),
      notes: [
        "Amounts are signed (negative = money out). Transfers are listed but left out of net.",
        ...(overdue.length
          ? ["Overdue entries are not matched to a posted transaction in Simplifi; they may already have been paid."]
          : []),
      ],
      ...warning,
    };
  }

  private upcomingKind(row: InsightRow): "transfer" | "bill" | "income" {
    if (row.coaType === "ACCOUNT") return "transfer";
    return (row.amount ?? 0) > 0 ? "income" : "bill";
  }

  private pendingScheduled(reference: Reference, accountIds?: string[]): InsightRow[] {
    const wanted = accountIds?.length ? new Set(accountIds) : null;
    return selectPendingScheduled(this.db).filter(
      (row) => (!wanted || wanted.has(row.accountId ?? "")) && !this.isHiddenAccount(row, reference),
    );
  }

  // -------------------------------------------------------------- list_subscriptions

  public async listSubscriptions(input: {
    kind?: "subscriptions" | "bills" | "all";
    accountIds?: string[];
    refresh?: boolean;
  }): Promise<Record<string, unknown>> {
    const kind = input.kind ?? "subscriptions";
    const warning = await this.refreshAll(input.refresh);
    const reference = this.loadReference();
    this.assertAccounts(input.accountIds, reference);

    const today = localDate(this.now());
    const pending = this.pendingScheduled(reference, input.accountIds);
    const posted = selectTransactions(this.db, addDays(today, -HISTORY_DAYS), today).filter(
      (row) => !this.exclusionReason(row, reference, true) && row.amount! < 0,
    );
    const postedBySeries = groupBy(posted, (row) => row.seriesId ?? "");
    const postedByMerchant = groupBy(posted, (row) => `${row.accountId}|${merchantKey(row)}`);

    const notListed = { income: 0, transfers: 0, otherRecurring: 0 };
    const items: Array<Record<string, any>> = [];
    for (const rows of groupBy(pending, (row) => row.seriesId ?? `single:${row.id}`).values()) {
      const next = rows.find((row) => row.date >= today) ?? rows.at(-1)!;
      const flow = this.upcomingKind(next);
      if (flow !== "bill") {
        notListed[flow === "income" ? "income" : "transfers"] += 1;
        continue;
      }
      const isSubscription = rows.some((row) => row.isSubscription);
      const isBill = rows.some((row) => row.isBill);
      if ((kind === "subscriptions" && !isSubscription) || (kind === "bills" && !isBill)) {
        notListed.otherRecurring += 1;
        continue;
      }

      const history = next.seriesId ? (postedBySeries.get(next.seriesId) ?? []) : [];
      const merchantHistory = postedByMerchant.get(`${next.accountId}|${merchantKey(next)}`) ?? [];
      const { cadence, basis } = this.cadenceOf(rows, history, merchantHistory);
      const amount = -(next.amount ?? 0);
      items.push({
        seriesId: next.seriesId,
        name: next.merchant,
        account: this.accountName(next, reference),
        category: reference.categories.get(next.coaId ?? "")?.name,
        amount: round(amount),
        cadence: cadence?.label ?? "unknown",
        ...(cadence ? { cadenceBasis: basis } : {}),
        estimatedMonthlyCost: cadence ? round((amount * cadence.perYear) / 12) : null,
        estimatedYearlyCost: cadence ? round(amount * cadence.perYear) : null,
        nextDueOn: next.date >= today ? next.date : null,
        ...(rows[0]!.date < today ? { overdueSince: rows[0]!.date } : {}),
        ...(isSubscription ? { isSubscription } : {}),
        ...(isBill ? { isBill } : {}),
      });
    }
    items.sort((a, b) => (b.estimatedYearlyCost ?? -1) - (a.estimatedYearlyCost ?? -1));

    const estimated = items.filter((item) => item.estimatedYearlyCost !== null);
    return {
      kind,
      count: items.length,
      totals: {
        estimatedMonthlyCost: sum(estimated.map((item) => (item.estimatedYearlyCost as number) / 12)),
        estimatedYearlyCost: sum(estimated.map((item) => item.estimatedYearlyCost as number)),
        withoutEstimate: items.length - estimated.length,
      },
      items,
      notListed,
      notes: [
        "Costs are positive estimates from the next scheduled amount. Simplifi's cached data has no frequency field, so cadence is inferred from the gaps between dates.",
        "Only series with an upcoming or overdue scheduled entry are listed; a subscription Simplifi does not schedule is missing here.",
      ],
      ...warning,
    };
  }

  private cadenceOf(
    pending: InsightRow[],
    history: InsightRow[],
    merchantHistory: InsightRow[],
  ): { cadence: Cadence | null; basis?: string } {
    const dates = (rows: InsightRow[]) => [...new Set(rows.map((row) => row.date))].sort();
    const scheduled = inferCadence(dates(pending)) ?? inferCadence(dates([...history, ...pending]));
    if (scheduled) return { cadence: scheduled, basis: "schedule" };

    // A yearly charge has a single projected entry, so look for its last posted charge.
    const next = pending[0]!;
    const similar = merchantHistory.filter(
      (row) => row.date < next.date && Math.abs(row.amount! - (next.amount ?? 0)) <= Math.abs(next.amount ?? 0) * 0.25,
    );
    const last = similar.at(-1);
    const guess = last ? inferCadence([last.date, next.date]) : null;
    // One odd-length gap is no evidence of a cadence.
    if (!guess || guess.label.startsWith("about")) return { cadence: null };
    return { cadence: guess, basis: "last similar charge" };
  }

  // ----------------------------------------------------------------------- net_worth

  public async netWorth(input: { staleAfterDays?: number; refresh?: boolean }): Promise<Record<string, unknown>> {
    const warning = await this.refreshAccounts(input.refresh);
    const staleAfterDays = input.staleAfterDays ?? 7;
    const { included, excluded } = this.openAccounts();

    const items = included.map((account) => {
      const { balance, asOf, source } = this.balanceOf(account);
      const isLiability = /CREDIT|LOAN|MORTGAGE|DEBT|LIABILIT/i.test(account.type ?? "");
      const ageDays = asOf ? daysBetween(asOf, localDate(this.now())) : null;
      const connection = this.connectionOf(account, staleAfterDays);
      const flags: string[] = [];
      if (balance === null) flags.push("missing balance; left out of totals");
      else if (ageDays === null) flags.push("balance has no as-of date");
      else if (ageDays > staleAfterDays) flags.push(`balance is ${ageDays} days old`);
      if (connection.issue) flags.push(connection.issue);
      if (isLiability && (balance ?? 0) > 0) flags.push("liability with a positive balance; counted as a credit in your favor");
      if (account.isExcludedFromReports) flags.push("excluded from Simplifi reports but counted here");
      return {
        id: account.id,
        name: account.name,
        type: account.type ?? "UNKNOWN",
        class: isLiability ? "liability" : "asset",
        balance,
        balanceAsOf: asOf,
        balanceSource: source,
        currency: typeof account.currency === "string" ? account.currency : "unknown",
        ...(flags.length ? { flags } : {}),
      };
    });

    const priced = items.filter((item) => item.balance !== null);
    const totals = [...groupBy(priced, (item) => item.currency)].map(([currency, list]) => {
      const assets = sum(list.filter((item) => item.class === "asset").map((item) => item.balance!));
      const liabilities = -sum(list.filter((item) => item.class === "liability").map((item) => item.balance!)) || 0;
      return { currency, assets, liabilities, netWorth: round(assets - liabilities) };
    });
    const byType = [...groupBy(priced, (item) => `${item.type}|${item.currency}`).values()].map((list) => {
      const asOf = list.map((item) => item.balanceAsOf).filter((date): date is string => Boolean(date)).sort();
      return {
        type: list[0]!.type,
        class: list[0]!.class,
        currency: list[0]!.currency,
        accountCount: list.length,
        balance: sum(list.map((item) => item.balance!)),
        oldestBalanceAsOf: asOf[0] ?? null,
        newestBalanceAsOf: asOf.at(-1) ?? null,
      };
    });

    return {
      totals,
      byType,
      accounts: items,
      excludedAccounts: excluded,
      notes: [
        "Balances are signed (debts are negative); assets and liabilities in totals are shown as positive amounts.",
        ...(totals.length > 1 ? ["Mixed currencies: totals are kept per currency because no exchange rates are available."] : []),
        ...(items.some((item) => item.flags) ? ["Some balances are missing, old or need a look; see flags on each account."] : []),
      ],
      ...warning,
    };
  }

  // -------------------------------------------------------------- credit_card_status

  public async creditCardStatus(input: { staleAfterDays?: number; refresh?: boolean }): Promise<Record<string, unknown>> {
    const warning = await this.refreshAccounts(input.refresh);
    const staleAfterDays = input.staleAfterDays ?? 3;
    const today = localDate(this.now());

    const cards = this.openAccounts()
      .included.filter((account) => account.type === "CREDIT")
      .map((account) => {
        const { balance, asOf } = this.balanceOf(account);
        const owed = balance === null ? null : round(-balance);
        const limit = this.number(account.creditLimit);
        const hasLimit = limit !== null && limit > 0;
        return {
          id: account.id,
          name: account.name,
          ...(typeof account.subType === "string" ? { subType: account.subType } : {}),
          currency: typeof account.currency === "string" ? account.currency : "unknown",
          balanceOwed: owed,
          balanceAsOf: asOf,
          creditLimit: hasLimit ? limit : null,
          utilizationPercent: hasLimit && owed !== null ? percent(Math.max(owed, 0) / limit) : null,
          interestRate: this.number(account.interestRate),
          statement: this.statementOf(account, today),
          connection: this.connectionOf(account, staleAfterDays),
        };
      });

    const totals = [...groupBy(cards, (card) => card.currency)].map(([currency, list]) => {
      const limited = list.filter((card) => card.creditLimit !== null && card.balanceOwed !== null);
      const limit = sum(limited.map((card) => card.creditLimit!));
      const used = sum(limited.map((card) => Math.max(card.balanceOwed!, 0)));
      return {
        currency,
        balanceOwed: sum(list.map((card) => card.balanceOwed ?? 0)),
        creditLimit: limit,
        utilizationPercent: limit > 0 ? percent(used / limit) : null,
        cardsWithoutUtilization: list.length - limited.length,
      };
    });

    return {
      count: cards.length,
      totals,
      cards,
      notes: [
        "Amounts owed are positive; a negative balanceOwed is a credit in your favor.",
        "Simplifi keeps showing a statement after it is paid. statement.status is worked out from the last payment only, so confirm with the card issuer before relying on it.",
      ],
      ...warning,
    };
  }

  /** Simplifi reports the statement balance as negative when owed, but the minimum payment as positive. */
  private statementOf(account: Account, today: string): Record<string, unknown> | null {
    const dueOn = this.date(account.statementDueAt);
    const dueSigned = this.number(account.statementDueAmount) ?? this.number(account.statementCloseBalance);
    if (!dueOn && dueSigned === null) return null;

    const amount = dueSigned === null ? null : round(-dueSigned);
    const closedOn = this.date(account.statementCloseAt);
    const lastPaymentOn = this.date(account.statementLastPaymentAt);
    const lastPayment = this.number(account.statementLastPaymentAmount);
    const paidSinceClose = Boolean(closedOn && lastPaymentOn && lastPaymentOn > closedOn);
    const daysUntilDue = dueOn ? daysBetween(today, dueOn) : null;

    let status: string;
    if (amount !== null && amount <= 0) status = "nothing_due";
    else if (paidSinceClose && amount !== null && lastPayment !== null && Math.abs(lastPayment) >= amount) status = "paid";
    else if (paidSinceClose) status = "payment_made";
    else if (daysUntilDue === null) status = "unknown";
    else status = daysUntilDue < 0 ? "due_date_passed" : "due";

    const minimum = this.number(account.statementMinPayment);
    const pastDue = this.number(account.statementPastDueAmount);
    return {
      status,
      dueOn,
      daysUntilDue,
      amount,
      minimumPayment: minimum === null ? null : Math.abs(minimum),
      ...(pastDue ? { pastDueAmount: Math.abs(pastDue) } : {}),
      closedOn,
      lastPaymentOn,
      lastPaymentAmount: lastPayment === null ? null : Math.abs(lastPayment),
    };
  }

  // ------------------------------------------------------------------ find_anomalies

  public async findAnomalies(input: FindAnomaliesInput): Promise<Record<string, unknown>> {
    const today = localDate(this.now());
    const dateTo = input.dateTo ?? today;
    const dateFrom = input.dateFrom ?? addDays(dateTo, -90);
    this.assertRange(dateFrom, dateTo);

    const warning = await this.refreshAll(input.refresh);
    const reference = this.loadReference();
    this.assertAccounts(input.accountIds, reference);

    const wanted = input.accountIds?.length ? new Set(input.accountIds) : null;
    const charges = selectTransactions(this.db, addDays(dateFrom, -HISTORY_DAYS), dateTo).filter(
      (row) =>
        (!wanted || wanted.has(row.accountId ?? "")) &&
        !this.exclusionReason(row, reference) &&
        row.amount! < 0 &&
        this.flowOf(row, reference) === "spending",
    );
    const pending = this.pendingScheduled(reference, input.accountIds).filter(
      (row) => row.date >= today && this.upcomingKind(row) === "bill",
    );

    const limit = input.limit ?? 20;
    const section = (items: unknown[]) => ({ count: items.length, items: items.slice(0, limit) });
    return {
      dateFrom,
      dateTo,
      possibleDuplicates: section(this.findDuplicates(charges, dateFrom, input.duplicateWindowDays ?? 3, reference)),
      priceIncreases: section(this.findPriceIncreases(charges, pending, dateFrom, (input.minIncreasePercent ?? 3) / 100, reference)),
      largeCharges: section(this.findLargeCharges(charges, dateFrom, input.minLargeCharge ?? 100, reference)),
      chargesChecked: charges.filter((row) => row.date >= dateFrom).length,
      notes: [
        "These are candidates to review, not confirmed problems. Amounts are positive.",
        `Compared with up to ${HISTORY_DAYS} days of earlier cached charges. Transfers, income, refunds, investment activity and rows excluded from reports are skipped.`,
      ],
      ...warning,
    };
  }

  private findDuplicates(charges: InsightRow[], dateFrom: string, windowDays: number, reference: Reference) {
    const found: Array<{ isCommon: boolean; amount: number; result: Record<string, unknown> }> = [];
    const sameCharge = groupBy(
      charges.filter((row) => row.merchant),
      (row) => `${row.accountId}|${merchantKey(row)}|${row.amount!.toFixed(2)}`,
    );
    for (const rows of sameCharge.values()) {
      const clusters: InsightRow[][] = [];
      for (const row of rows) {
        const cluster = clusters.at(-1);
        if (cluster && daysBetween(cluster.at(-1)!.date, row.date) <= windowDays) cluster.push(row);
        else clusters.push([row]);
      }
      for (const cluster of clusters) {
        if (cluster.length < 2 || cluster.at(-1)!.date < dateFrom) continue;
        const elsewhere = rows.length - cluster.length;
        const isCommon = elsewhere >= 3 || cluster.length > 4;
        const amount = -cluster[0]!.amount!;
        const span = daysBetween(cluster[0]!.date, cluster.at(-1)!.date);
        const when = span === 0 ? "on the same day" : `within ${span} day${span === 1 ? "" : "s"}`;
        const reasons = [`${cluster.length} charges of ${usd(amount)} at the same merchant and account ${when}`];
        if (cluster.some((row) => row.source === BANK_PENDING) && cluster.some((row) => row.source !== BANK_PENDING)) {
          reasons.push("one is still pending at the bank, so it may be the same charge before and after posting");
        }
        if (isCommon) reasons.push("this amount repeats often here, so it may be normal");
        found.push({
          isCommon,
          amount,
          result: {
            merchant: cluster[0]!.merchant,
            account: this.accountName(cluster[0]!, reference),
            amount,
            chargeCount: cluster.length,
            transactions: cluster.slice(0, 10).map((row) => ({ id: row.id, date: row.date })),
            reason: reasons.join("; "),
          },
        });
      }
    }
    return found
      .sort((a, b) => Number(a.isCommon) - Number(b.isCommon) || b.amount - a.amount)
      .map((item) => item.result);
  }

  private findPriceIncreases(
    charges: InsightRow[],
    pending: InsightRow[],
    dateFrom: string,
    minIncrease: number,
    reference: Reference,
  ) {
    const found: Array<Record<string, unknown> & { yearlyDifference: number | null; increase: number }> = [];
    const nextBySeries = new Map<string, InsightRow>();
    for (const row of pending) if (row.seriesId && !nextBySeries.has(row.seriesId)) nextBySeries.set(row.seriesId, row);

    const series = groupBy(
      charges.filter((row) => row.merchant),
      (row) => (row.seriesId ? `series|${row.seriesId}` : `merchant|${row.accountId}|${merchantKey(row)}`),
    );
    for (const posted of series.values()) {
      const seriesId = posted[0]!.seriesId;
      const upcoming = seriesId ? nextBySeries.get(seriesId) : undefined;
      const rows = upcoming ? [...posted, upcoming] : posted;

      for (let i = rows.length - 1; i >= 2; i--) {
        const row = rows[i]!;
        if (row.date < dateFrom) break;
        const before = rows.slice(Math.max(0, i - 3), i).map((r) => -r.amount!);
        const usual = median(before);
        const amount = -row.amount!;
        // Bills that vary every time (utilities) have no price to raise.
        const wasStable = before.every((value) => Math.abs(value - usual) <= usual * 0.02);
        const lasted = rows.slice(i + 1).every((later) => -later.amount! >= amount * 0.98);
        if (!wasStable || !lasted || amount - usual < Math.max(usual * minIncrease, 0.01)) continue;
        if (!seriesId && !this.isRegular(rows.slice(Math.max(0, i - 3), i + 1))) continue;

        const cadence = inferCadence([...new Set(rows.map((r) => r.date))]);
        const increase = round(amount - usual);
        const isUpcoming = row === upcoming;
        found.push({
          merchant: row.merchant,
          account: this.accountName(row, reference),
          previousAmount: round(usual),
          newAmount: round(amount),
          increase,
          increasePercent: percent((amount - usual) / usual),
          cadence: cadence?.label ?? "unknown",
          yearlyDifference: cadence ? round(increase * cadence.perYear) : null,
          transactionId: row.id,
          date: row.date,
          ...(isUpcoming ? { isUpcoming } : {}),
          reason: `${isUpcoming ? "next scheduled charge is" : "recurring charge went"} ${isUpcoming ? "" : "up to "}${usd(amount)} after ${before.length} charges of about ${usd(usual)}`,
        });
        break;
      }
    }
    return found.sort((a, b) => (b.yearlyDifference ?? b.increase) - (a.yearlyDifference ?? a.increase));
  }

  private isRegular(rows: InsightRow[]): boolean {
    const gaps = rows.slice(1).map((row, i) => daysBetween(rows[i]!.date, row.date));
    const typical = median(gaps);
    return typical >= 6 && gaps.every((gap) => Math.abs(gap - typical) <= Math.max(3, typical * 0.15));
  }

  private findLargeCharges(charges: InsightRow[], dateFrom: string, minAmount: number, reference: Reference) {
    const found: Array<Record<string, unknown> & { amount: number }> = [];
    const byMerchant = groupBy(charges, merchantKey);
    const byCategory = groupBy(charges, (row) => (this.isUncategorized(row) ? "" : row.coaId!));

    for (const row of charges) {
      const amount = -row.amount!;
      if (row.date < dateFrom || amount < minAmount) continue;
      const earlier = (rows: InsightRow[]) => rows.filter((r) => r.date < row.date).map((r) => -r.amount!);
      const merchant = row.merchant ? earlier(byMerchant.get(merchantKey(row))!) : [];
      const category = this.isUncategorized(row) ? [] : earlier(byCategory.get(row.coaId!)!);

      // Prefer the merchant's own history; fall back to the category for a new or rare merchant.
      const useMerchant = merchant.length >= 4;
      const baseline = useMerchant ? merchant : category;
      if (!useMerchant && category.length < 10) continue;
      const usual = median(baseline);
      const factor = useMerchant ? 3 : 5;
      const largest = Math.max(...baseline);
      if (amount < usual * factor || amount <= largest) continue;

      const categoryName = reference.categories.get(row.coaId ?? "")?.name;
      const place = useMerchant ? "this merchant" : `category ${categoryName ?? row.coaId}`;
      found.push({
        transactionId: row.id,
        date: row.date,
        merchant: row.merchant,
        account: this.accountName(row, reference),
        category: categoryName,
        amount: round(amount),
        usualAmount: round(usual),
        reason: `${(amount / usual).toFixed(1)}x the usual ${usd(usual)} for ${place}, and more than any of the ${baseline.length} earlier charges (largest ${usd(largest)})`,
      });
    }
    return found.sort((a, b) => b.amount - a.amount);
  }

  // --------------------------------------------------------------------- sync_status

  /** Reads local state only: it must answer when Simplifi is down and must never start a sync. */
  public syncStatus(): Record<string, unknown> {
    const state = this.db.getSyncState();
    const reference = this.db.getReferenceSyncState();
    const age = (at?: string | null) =>
      at ? { lastSyncAt: at, ageMinutes: Math.max(0, Math.round((this.now().getTime() - Date.parse(at)) / 60_000)) } : { lastSyncAt: null, ageMinutes: null };
    const isStale = !state.lastSyncAt || this.now().getTime() - Date.parse(state.lastSyncAt) > this.maxStaleMs;

    let health = "ok";
    if (!state.lastFullSyncAt) health = state.syncStatus === "running" ? "first_sync_running" : "never_synced";
    else if (state.lastError) health = "last_sync_failed";

    return {
      health,
      transactions: {
        lastSuccessfulSyncAt: state.lastSyncAt ?? null,
        ageMinutes: age(state.lastSyncAt).ageMinutes,
        isStale,
        lastFullSyncAt: state.lastFullSyncAt ?? null,
        status: state.syncStatus ?? null,
        lastError: state.lastError ?? null,
      },
      referenceData: {
        accounts: age(this.db.getAccountsLastSyncAt()),
        categories: age(reference.categoriesLastSyncAt),
        tags: age(reference.tagsLastSyncAt),
        lastCategoryOrTagError: reference.lastError ?? null,
      },
      cache: selectCacheCounts(this.db),
      notes: [
        "Read from the local cache without contacting Simplifi. lastError is cleared when a new sync starts, so null while status is \"running\" does not mean the last one worked.",
        `Data older than ${Math.round(this.maxStaleMs / 1000)} seconds is stale; the next data request refreshes it.`,
      ],
    };
  }

  // -------------------------------------------------------------------- shared rules

  /** Why a transaction is not spending or income, or null if it counts. First match wins. */
  private exclusionReason(row: InsightRow, reference: Reference, includeExcluded = false): ExclusionReason | null {
    if (row.isDeleted) return "deleted";
    if (row.source === PENDING_SCHEDULED) return "pendingScheduled";
    if (this.isHiddenAccount(row, reference)) return "deletedOrIgnoredAccount";
    if (row.type === "INVESTMENT") return "investmentActivity";
    if (row.coaType === "ACCOUNT") return "transfer";
    if (row.coaType === "BALANCE_ADJUSTMENT") return "balanceAdjustment";
    if (!includeExcluded) {
      const account = reference.accounts.get(row.accountId ?? "");
      const category = reference.categories.get(row.coaId ?? "");
      if (row.isExcludedFromReports || account?.isExcludedFromReports || category?.isExcludedFromReports) {
        return "excludedFromReports";
      }
    }
    return row.amount === null ? "missingAmount" : null;
  }

  /**
   * Money out is spending unless its category is income (a paycheck correction nets against income).
   * Money in is a refund only when its category is an expense.
   */
  private flowOf(row: InsightRow, reference: Reference): Flow {
    const category = this.isUncategorized(row) ? undefined : reference.categories.get(row.coaId!);
    if (category?.categoryType?.toUpperCase() === "INCOME") return "income";
    if (row.amount! <= 0) return "spending";
    return category?.categoryType ? "refund" : "uncategorizedInflow";
  }

  private isUncategorized(row: InsightRow): boolean {
    return row.coaType !== "CATEGORY" || !row.coaId || row.coaId === "0";
  }

  private isHiddenAccount(row: InsightRow, reference: Reference): boolean {
    const account = reference.accounts.get(row.accountId ?? "");
    return Boolean(account?.isDeleted || account?.isIgnored);
  }

  private accountName(row: InsightRow, reference: Reference): string | undefined {
    return reference.accounts.get(row.accountId ?? "")?.name;
  }

  private openAccounts() {
    const included: Account[] = [];
    const excluded = { deleted: 0, closed: 0, ignored: 0 };
    for (const account of this.db.listAccounts({})) {
      if (account.isDeleted) excluded.deleted += 1;
      else if (account.isClosed) excluded.closed += 1;
      else if (account.isIgnored) excluded.ignored += 1;
      else included.push(account);
    }
    return { included, excluded };
  }

  /** Same rule as list_accounts: the bank's balance if connected, else the manual one. */
  private balanceOf(account: Account): { balance: number | null; asOf: string | null; source: string } {
    const online = this.number(account.onlineBalance);
    if (online !== null) return { balance: online, asOf: this.text(account.onlineBalanceAt), source: "bank" };
    return {
      balance: this.number(account.currentBalanceAsOf),
      asOf: this.text(account.currentBalanceAsOfOn),
      source: "manual",
    };
  }

  private connectionOf(
    account: Account,
    staleAfterDays: number,
  ): { status: string; lastSuccessfulRefreshAt?: string | null; issue?: string } {
    const aggregators = (account.cpData as any)?.aggregators;
    const statuses: string[] = Array.isArray(aggregators)
      ? aggregators.map((item) => item?.aggStatus).filter((status) => typeof status === "string")
      : [];
    const lastSuccessfulRefreshAt = this.text(account.lastSuccessfulRefreshAt);
    if (!account.isConnected && statuses.length === 0 && !lastSuccessfulRefreshAt) {
      return { status: "manual" };
    }

    const bad = statuses.filter((status) => status !== "OK");
    const age = lastSuccessfulRefreshAt ? daysBetween(lastSuccessfulRefreshAt, localDate(this.now())) : null;
    let status = "ok";
    let issue: string | undefined;
    if (!account.isConnected) {
      status = "disconnected";
      issue = "account is no longer connected to the bank";
    } else if (bad.length > 0) {
      status = "error";
      issue = `bank connection reports ${bad.join(", ")}`;
    } else if (age === null || age > staleAfterDays) {
      status = "stale";
      issue = age === null ? "bank connection has never refreshed" : `last bank refresh was ${age} days ago`;
    }
    return { status, lastSuccessfulRefreshAt, ...(issue ? { issue } : {}) };
  }

  private number(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  private text(value: unknown): string | null {
    return typeof value === "string" && value ? value : null;
  }

  private date(value: unknown): string | null {
    return this.text(value)?.slice(0, 10) ?? null;
  }

  private loadReference(): Reference {
    return {
      accounts: new Map(this.db.listAccounts({}).map((account) => [account.id!, account])),
      categories: new Map(this.db.listCategories({}).map((category) => [category.id!, category])),
    };
  }

  private assertRange(dateFrom: string, dateTo: string): void {
    if (dateFrom > dateTo) throw new Error(`dateFrom (${dateFrom}) must not be after dateTo (${dateTo})`);
  }

  private assertAccounts(accountIds: string[] | undefined, reference: Reference): void {
    const unknown = (accountIds ?? []).filter((id) => !reference.accounts.has(id));
    if (unknown.length > 0) {
      throw new Error(`Unknown account id(s): ${unknown.join(", ")}; use list_accounts to find valid ids`);
    }
  }

  /** Transactions, accounts and categories. Categories are required to tell refunds from income. */
  private async refreshAll(refresh = false): Promise<{ warning?: string }> {
    const { warning } = await this.reader.refreshForRead(refresh);
    // If Simplifi just failed, do not wait for two more failures when there is cached data to use.
    const skipIfCached = Boolean(warning);
    const { categoriesLastSyncAt } = this.db.getReferenceSyncState();
    const warnings = [
      warning,
      await this.refreshReference("Account", this.db.getAccountsLastSyncAt(), skipIfCached, () =>
        this.referenceData.ensureAccountsFresh(this.maxStaleMs),
      ),
      await this.refreshReference("Category", categoriesLastSyncAt ?? null, skipIfCached, () =>
        this.referenceData.ensureCategoriesFresh(this.maxStaleMs),
      ),
    ].filter(Boolean);
    return warnings.length ? { warning: warnings.join(" ") } : {};
  }

  private async refreshAccounts(refresh = false): Promise<{ warning?: string }> {
    const warning = await this.refreshReference("Account", this.db.getAccountsLastSyncAt(), false, () =>
      refresh ? this.referenceData.syncAccounts() : this.referenceData.ensureAccountsFresh(this.maxStaleMs),
    );
    return warning ? { warning } : {};
  }

  /** Same contract as refreshForRead: cached data plus a warning, or an error if there is no complete cache. */
  private async refreshReference(
    label: string,
    lastSyncAt: string | null,
    skipIfCached: boolean,
    sync: () => Promise<void>,
  ): Promise<string | undefined> {
    if (skipIfCached && lastSyncAt) return undefined;
    try {
      await sync();
      return undefined;
    } catch (error) {
      if (!lastSyncAt) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      return `${label} sync failed; showing cached data last synced at ${lastSyncAt}. Reason: ${reason}`;
    }
  }
}
