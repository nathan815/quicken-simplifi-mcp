import type { DatabaseContext } from "./database.js";

/** One cached transaction, reduced to what the insight tools need. */
export interface InsightRow {
  id: string;
  /** Posting date, or the due date for a pending scheduled entry. */
  date: string;
  accountId: string | null;
  merchant: string | null;
  amount: number | null;
  coaType: string | null;
  coaId: string | null;
  source: string | null;
  type: string | null;
  isDeleted: boolean;
  isExcludedFromReports: boolean;
  /** Id of the recurring series a scheduled entry belongs to. */
  seriesId: string | null;
  isSubscription: boolean;
  isBill: boolean;
  tags: Array<{ id: string; name?: string }>;
}

export interface CacheCounts {
  transactions: number;
  deletedTransactions: number;
  pendingScheduledTransactions: number;
  accounts: number;
  categories: number;
  tags: number;
  earliestTransactionOn: string | null;
  latestTransactionOn: string | null;
}

export const PENDING_SCHEDULED = "SCHEDULED_TRANSACTION_PENDING";

const SOURCE = "COALESCE(json_extract(raw_json, '$.source'), '')";
const DUE_ON = "COALESCE(json_extract(raw_json, '$.stDueOn'), posted_on)";

const COLUMNS = `
  id,
  account_id AS accountId,
  COALESCE(NULLIF(TRIM(renamed_payee), ''), NULLIF(TRIM(payee), ''), NULLIF(TRIM(ml_inferred_payee), '')) AS merchant,
  amount,
  UPPER(coa_type) AS coaType,
  coa_id AS coaId,
  json_extract(raw_json, '$.source') AS source,
  json_extract(raw_json, '$.type') AS type,
  is_deleted AS isDeleted,
  json_extract(raw_json, '$.isExcludedFromReports') AS isExcludedFromReports,
  json_extract(raw_json, '$.stModelId') AS seriesId,
  json_extract(raw_json, '$.isSubscription') AS isSubscription,
  json_extract(raw_json, '$.isBill') AS isBill,
  json_extract(raw_json, '$.tags') AS tags
`;

function toRow(raw: any): InsightRow {
  const tags = raw.tags ? JSON.parse(raw.tags) : [];
  return {
    ...raw,
    seriesId: raw.seriesId === null ? null : String(raw.seriesId),
    isDeleted: Boolean(raw.isDeleted),
    isExcludedFromReports: Boolean(raw.isExcludedFromReports),
    isSubscription: Boolean(raw.isSubscription),
    isBill: Boolean(raw.isBill),
    tags: Array.isArray(tags) ? tags.filter((t) => typeof t?.id === "string") : [],
  };
}

/** Every cached row in the date range, unfiltered, so callers can report what they leave out. */
export function selectTransactions(db: DatabaseContext, dateFrom: string, dateTo: string): InsightRow[] {
  return db
    .selectAll(
      `SELECT ${COLUMNS}, posted_on AS date FROM transactions
       WHERE posted_on >= ? AND posted_on <= ? ORDER BY posted_on, id`,
      dateFrom,
      dateTo,
    )
    .map(toRow);
}

/** Live pending scheduled entries of any date, ordered by due date. */
export function selectPendingScheduled(db: DatabaseContext): InsightRow[] {
  return db
    .selectAll(
      `SELECT ${COLUMNS}, ${DUE_ON} AS date FROM transactions
       WHERE is_deleted = 0 AND ${SOURCE} = ? AND ${DUE_ON} IS NOT NULL ORDER BY date, id`,
      PENDING_SCHEDULED,
    )
    .map(toRow);
}

export function selectCacheCounts(db: DatabaseContext): CacheCounts {
  const [counts] = db.selectAll<CacheCounts>(
    `SELECT
       COUNT(*) AS transactions,
       COALESCE(SUM(is_deleted), 0) AS deletedTransactions,
       COALESCE(SUM(is_deleted = 0 AND ${SOURCE} = ?), 0) AS pendingScheduledTransactions,
       (SELECT COUNT(*) FROM accounts) AS accounts,
       (SELECT COUNT(*) FROM categories) AS categories,
       (SELECT COUNT(*) FROM tags) AS tags,
       MIN(CASE WHEN is_deleted = 0 AND ${SOURCE} <> ? THEN posted_on END) AS earliestTransactionOn,
       MAX(CASE WHEN is_deleted = 0 AND ${SOURCE} <> ? THEN posted_on END) AS latestTransactionOn
     FROM transactions`,
    PENDING_SCHEDULED,
    PENDING_SCHEDULED,
    PENDING_SCHEDULED,
  );
  return counts!;
}
