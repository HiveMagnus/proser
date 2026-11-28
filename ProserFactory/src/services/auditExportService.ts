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
 * Content. Records carry IDs, hashes, counts and flags only. Titles, codex
 * names, prose, summaries, prompts and conversion reports stay in Proser.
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

/** Metadata keys that can hold manuscript content, names or bulky reports. */
const CONTENT_KEYS = [
  'title', 'entryName', 'entryDescription', 'name', 'prose', 'text', 'content', 'summary', 'outline',
  'prompt', 'instruction', 'instructions', 'feedback', 'comment', 'message', 'quote', 'excerpt',
  'losses', 'counts', 'report', 'receipt', 'request', 'payload', 'input', 'result', 'retained',
  'source', 'manifest', 'mapping', 'frontmatter', 'attributes', 'email', 'username', 'avatarUrl',
  // Moved into the record's actor rather than repeated in details.
  'authenticatedActor',
];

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
    ...auditDetails(row.metadata, { dropKeys: CONTENT_KEYS, maxString: 256, maxBytes: 3584 }),
  };
  delete details.action; delete details.command;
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
