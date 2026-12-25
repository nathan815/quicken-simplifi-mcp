import type { Account, Category, Tag, Transaction } from "../types.js";

/** Id-to-name maps used to label transactions. */
export interface TransactionNames {
  accounts: Map<string, string>;
  categories: Map<string, string>;
  tags: Map<string, string>;
}

export interface CategoryLabel {
  categoryId?: string;
  /** The category name, or a bracketed label such as "[Transfer]" when there is no category. */
  categoryName: string;
  transferAccountId?: string;
  transferAccountName?: string;
}

/**
 * Read-only view returned by the tools. It is never merged into a cached transaction or sent to
 * Simplifi; `assertNoDerivedFields` stops it coming back through an update patch.
 */
export interface CompactTransaction extends CategoryLabel {
  id: string;
  date?: string;
  payee?: string;
  amount?: number;
  accountId?: string;
  accountName?: string;
  tags?: Array<{ id: string; name?: string }>;
  memo?: string;
  state?: string;
  scheduled?: true;
  split?: true;
  isDeleted?: true;
}

const DERIVED_FIELDS = [
  "date",
  "accountName",
  "categoryId",
  "categoryName",
  "transferAccountId",
  "transferAccountName",
  "scheduled",
];

export function toNameMap(items: Array<Account | Category | Tag>): Map<string, string> {
  const names = new Map<string, string>();
  for (const { id, name } of items) {
    if (typeof id === "string" && typeof name === "string") names.set(id, name);
  }
  return names;
}

export function isPendingScheduled(transaction: Transaction): boolean {
  return transaction.source === "SCHEDULED_TRANSACTION_PENDING";
}

/** Split payloads have not been observed; the API spec only says `split` is a nullable object. */
export function isSplit(transaction: Transaction): boolean {
  const { split } = transaction;
  return typeof split === "object" && split !== null && Object.keys(split).length > 0;
}

/** Must match MERCHANT in db/database.ts, so the merchant filter matches what is shown. */
function displayPayee(transaction: Transaction): string | undefined {
  return transaction.renamedPayee || transaction.payee || transaction.mlInferredPayee || undefined;
}

export function describeCategory(transaction: Transaction, names: TransactionNames): CategoryLabel {
  const { type, id } = transaction.coa ?? {};
  if (!type || type === "UNCATEGORIZED" || id === "0") return { categoryName: "[Uncategorized]" };
  if (type === "CATEGORY") {
    return { categoryId: id, categoryName: (id && names.categories.get(id)) || "[Unknown category]" };
  }
  if (type === "ACCOUNT") {
    return {
      categoryName: "[Transfer]",
      transferAccountId: id,
      transferAccountName: id ? names.accounts.get(id) : undefined,
    };
  }
  return { categoryName: type === "BALANCE_ADJUSTMENT" ? "[Balance adjustment]" : `[${type}]` };
}

export function describeTags(transaction: Transaction, names: TransactionNames): Array<{ id: string; name?: string }> {
  return (transaction.tags ?? []).map(({ id, name }) => ({ id, name: names.tags.get(id) ?? name }));
}

/** Empty fields are left undefined, which JSON.stringify drops. */
export function compactTransaction(transaction: Transaction, names: TransactionNames): CompactTransaction {
  const { id, accountId } = transaction;
  const tags = describeTags(transaction, names);
  return {
    id,
    date: transaction.postedOn,
    payee: displayPayee(transaction),
    amount: transaction.amount,
    accountId,
    accountName: accountId ? names.accounts.get(accountId) : undefined,
    ...describeCategory(transaction, names),
    tags: tags.length > 0 ? tags : undefined,
    memo: transaction.memo || undefined,
    state: transaction.state,
    scheduled: isPendingScheduled(transaction) || undefined,
    split: isSplit(transaction) || undefined,
    isDeleted: transaction.isDeleted || undefined,
  };
}

/** Reject (rather than silently drop) compact-only fields, so an update never seems to work when it did not. */
export function assertNoDerivedFields(patch: Record<string, unknown>, current: Transaction): void {
  const derived = DERIVED_FIELDS.filter((key) => key in patch && !(key in current));
  if (derived.length > 0) {
    throw new Error(
      `patch contains read-only fields that Simplifi does not use: ${derived.join(", ")}. ` +
        `Use raw field names (see get_transaction with verbose=true), e.g. postedOn for the date or coa for the category.`,
    );
  }
}
