/**
 * The suite audit export (HiveAuditRecord v1) over Factory's `audit_log`:
 * `GET /api/v1/audit/export?after=<cursor>&limit=<n>`, oldest first, read by
 * Cindertrace's collector with an Oathweave service token.
 *
 * Order. Rows are paged by the transaction that wrote them (`xact_id`), then
 * by ID, and only rows of transactions that finished before every transaction
 * still running are exported. A row committed late therefore always sorts
 * after the cursor: an ID-ordered cursor would skip a lower ID whose longer
 * transaction committed after a higher one was exported. A long transaction
 * delays the export; it never makes it skip a row.
 *
 * Content. Records carry allow-listed IDs, hashes, status tokens, counts,
 * flags and timestamps only (`SAFE_DETAILS`). Titles, codex names, prose,
 * summaries, prompts, image settings, file names and conversion reports stay
 * in Proser.
 */
import {
  auditAction,
  auditDetails,
  auditExportPage,
  auditRecordId,
  type AuditCursorPosition,
  type HiveAuditPage,
  type HiveAuditRecord,
} from '@hivemagnus/hive-common/audit';
import { Prisma } from '@prisma/client';
import { databaseService } from '@/lib/database';
import logger from '@/lib/logger';

export const AUDIT_EXPORT_PRODUCT = 'proser';

/** One stored audit row with the account it belongs to. */
export interface AuditExportRow {
  id: number;
  xactId: string;
  userId: number;
  action: string;
  entityType: string;
  entityId: number | null;
  metadata: unknown;
  createdAt: Date;
  accountId: string | null;
  accountName: string | null;
}

/** How an exported detail value must look. Anything else is dropped. */
type DetailKind = 'id' | 'hash' | 'token' | 'flag' | 'count' | 'date';
const DETAIL_PATTERNS: Record<'id' | 'hash' | 'token' | 'date', RegExp> = {
  id: /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/,
  hash: /^[a-f0-9]{64}$/,
  token: /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/,
  date: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/,
};
const kinds = (kind: DetailKind, keys: string[]) => keys.map((key) => [key, kind] as const);

/**
 * The only metadata keys a record may carry, and the shape of each value:
 * identifiers, hashes, short status tokens, flags, counts and timestamps.
 * Unknown keys, nested objects, arrays and free text are never exported, so
 * titles, codex names, prose, prompts, image settings, file names and
 * conversion reports stay in Proser even when a future row stores them.
 */
const SAFE_DETAILS = new Map<string, DetailKind>([
  ...kinds('id', ['operationId', 'previewId', 'originalId', 'proposalId', 'reviewId', 'artifactId', 'changeId', 'legacyRevisionId', 'documentRevisionId', 'revisionId', 'sourceRevisionId', 'sourceBookRevisionId', 'outputRevisionId', 'restoredRevisionId', 'resultRevisionId', 'workflowRunId', 'assetId', 'sceneId', 'chapterId', 'editorialProfileId', 'editorialPreferenceId', 'editorialProposalId', 'evaluationRunId', 'profileId']),
  ...kinds('hash', ['originalSha256', 'reportHash', 'consentReportHash', 'resultHash', 'retainedResultHash', 'requestHash', 'archiveSha256', 'sha256', 'sourceHash']),
  ...kinds('token', ['status', 'priorStatus', 'previousStatus', 'priorErrorCode', 'errorCode', 'outcome', 'decision', 'resolution', 'type', 'kind', 'entryType', 'workflowType', 'passPack', 'autonomy', 'evidenceType', 'suiteKey']),
  ...kinds('flag', ['aiDisabled', 'providerStarted', 'knownResult', 'completeDocument', 'separateFromLinkedUsername', 'changed']),
  ...kinds('count', ['byteLength']),
  ...kinds('date', ['revokedBefore', 'priorCompletedAt']),
]);
/** Operations whose rows also hold sensitive fields: only these keys leave. */
const ACTION_DETAILS: Record<string, string[]> = {
  // Stores the asset's old and new image settings, including its prompt.
  'backfill-selected-artwork-registration': ['assetId', 'changed', 'sha256', 'byteLength'],
  // Stores the archive's source names, counts and conversion losses.
  'import-book-archive': ['operationId', 'archiveSha256'],
};

/** The allow-listed scalar details of one stored row. */
export function safeAuditDetails(metadata: unknown, operation: string | undefined): Record<string, string | number | boolean> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const allowed = operation && ACTION_DETAILS[operation] ? new Set(ACTION_DETAILS[operation]) : null;
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    const kind = SAFE_DETAILS.get(key);
    if (!kind || allowed && !allowed.has(key)) continue;
    if (kind === 'flag') { if (typeof value === 'boolean') kept[key] = value; continue; }
    if (kind === 'count') { if (Number.isSafeInteger(value) && (value as number) >= 0) kept[key] = value as number; continue; }
    if (kind === 'id' && Number.isSafeInteger(value)) { kept[key] = value as number; continue; }
    if (typeof value === 'string' && DETAIL_PATTERNS[kind].test(value)) kept[key] = value;
  }
  return kept;
}

/** Stored operation names with a clearer suite action. Others keep their own name. */
const KNOWN_ACTIONS: Record<string, string> = {
  'book-ai-policy': 'book.ai_policy_set',
  'import-conversion-consent': 'book.import_commit',
  'docx-import-consent': 'book.import_commit',
  'import-book-archive': 'book.archive_import',
  'sessions-revoke': 'account.sessions_revoke',
  'oathweave-link': 'account.identity_link',
  'oathweave-account-create': 'account.create',
};

/** Stored operation names whose rows record a failed or refused operation. */
const FAILURE_OPERATIONS = new Set(['plot-thread-review-not-dispatched', 'plot-thread-dispatched-cancellation-uncertain']);

function operationName(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const value = (metadata as Record<string, unknown>).action ?? (metadata as Record<string, unknown>).command;
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : undefined;
}

function suiteAction(row: AuditExportRow, operation: string | undefined): string {
  if (operation && KNOWN_ACTIONS[operation]) return KNOWN_ACTIONS[operation];
  const entity = row.entityType.toLowerCase().replace(/[^a-z0-9_]+/g, '_') || 'record';
  const verb = (operation ?? row.action).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
  return auditAction(`${entity}.${verb}`);
}

/** Who acted: an agent or service acting for the account, else the account itself. */
function actorOf(row: AuditExportRow): HiveAuditRecord['actor'] {
  const account = row.accountId ?? `user:${row.userId}`;
  const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : {};
  const acting = typeof metadata.authenticatedActor === 'string' ? metadata.authenticatedActor.trim().slice(0, 256) : '';
  if (acting && acting !== account) return { type: acting.startsWith('service:') ? 'service' : 'agent', id: acting };
  return { type: 'user', id: account.slice(0, 256), ...(row.accountName ? { displayName: row.accountName.slice(0, 256) } : {}) };
}

/** Map one stored row to a HiveAuditRecord, or undefined when it cannot form one. */
export function auditExportRecord(row: AuditExportRow): HiveAuditRecord | undefined {
  if (!(row.createdAt instanceof Date) || Number.isNaN(row.createdAt.getTime())) return undefined;
  const operation = operationName(row.metadata);
  const actor = actorOf(row);
  const details: Record<string, string | number | boolean | null> = {
    storedAction: row.action.slice(0, 64),
    ...(operation ? { operation } : {}),
    ...(actor.type !== 'user' ? { accountId: (row.accountId ?? `user:${row.userId}`).slice(0, 256) } : {}),
    ...auditDetails(safeAuditDetails(row.metadata, operation), { maxString: 256, maxBytes: 3584 }),
  };
  return {
    id: auditRecordId(AUDIT_EXPORT_PRODUCT, row.id),
    product: AUDIT_EXPORT_PRODUCT,
    occurredAt: row.createdAt.toISOString(),
    action: suiteAction(row, operation),
    outcome: operation && FAILURE_OPERATIONS.has(operation) ? 'failure' : 'success',
    actor,
    target: { type: row.entityType.slice(0, 64), ...(row.entityId !== null ? { id: String(row.entityId) } : {}) },
    details,
  };
}

/** The cursor position of a row: its writing transaction and ID. */
const position = (row: AuditExportRow): AuditCursorPosition => ({ id: row.id, at: row.xactId });

/** The rows after a position whose transactions finished, oldest first. */
async function rowsAfter(after: AuditCursorPosition | undefined, limit: number): Promise<AuditExportRow[]> {
  const xact = after?.at ?? '0';
  const id = typeof after?.id === 'number' ? after.id : 0;
  const rows = await databaseService.client.$queryRaw<Array<{
    id: number; xact_id: string; user_id: number; action: string; entity_type: string; entity_id: number | null;
    metadata: unknown; created_at: Date; github_id: string | null; username: string | null;
  }>>(Prisma.sql`
    SELECT a.id, a.xact_id::text AS xact_id, a.user_id, a.action, a.entity_type, a.entity_id, a.metadata, a.created_at,
           u.github_id, u.username
      FROM audit_log a
      LEFT JOIN users u ON u.id = a.user_id
     WHERE a.xact_id < pg_snapshot_xmin(pg_current_snapshot())
       AND (a.xact_id, a.id) > (${xact}::text::xid8, ${id}::integer)
     ORDER BY a.xact_id, a.id
     LIMIT ${limit}`);
  return rows.map((row) => ({
    id: row.id, xactId: row.xact_id, userId: row.user_id, action: row.action, entityType: row.entity_type,
    entityId: row.entity_id, metadata: row.metadata, createdAt: row.created_at, accountId: row.github_id, accountName: row.username,
  }));
}

/** A cursor this export issued: a non-negative integer ID and a transaction ID. */
export function isAuditExportPosition(after: AuditCursorPosition | undefined): boolean {
  if (after === undefined) return true;
  return typeof after.id === 'number' && after.id <= 2_147_483_647 && typeof after.at === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(after.at)
    && BigInt(after.at) <= 18_446_744_073_709_551_615n;
}

/** One export page after the cursor. Rows that cannot form a record are skipped, never stall the cursor. */
export async function auditExport(after: AuditCursorPosition | undefined, limit: number): Promise<HiveAuditPage> {
  const rows = await rowsAfter(after, limit);
  return auditExportPage(rows, {
    limit,
    toRecord: auditExportRecord,
    position,
    onDropped: (count) => logger.warn({ count }, 'Audit export skipped rows that do not form a HiveAuditRecord'),
  });
}
