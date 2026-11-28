/**
 * `GET /api/v1/audit/export`: Proser's audit log as HiveAuditRecord v1 pages
 * for Cindertrace. Only an Oathweave service token (client credentials) for
 * the `proser` audience holding `proser:audit:read` may read it. The answer is
 * the suite page itself, `{ data, nextCursor }`, not the Factory envelope.
 */
import { Router, type Request, type Response } from 'express';
import { parseAuditExportQuery } from '@hivemagnus/hive-common/audit';
import { createOathweaveVerifier, OathweaveError, type OathweaveVerifier } from '@hivemagnus/hive-common/oathweave';
import logger from '@/lib/logger';
import { auditExport, isAuditExportPosition } from '@/services/auditExportService';
import { ErrorCodes, respondError } from '../utils/response';

export const AUDIT_EXPORT_AUDIENCE = 'proser';
export const AUDIT_READ_PERMISSION = 'proser:audit:read';

let configured: { verifier: OathweaveVerifier } | { error: string } | undefined;

/** Comma-separated `OATHWEAVE_NATIVE_ISSUERS`, empty when unset. */
export function nativeIssuersFromEnv(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * The service-token verifier from `OATHWEAVE_ISSUER`, `OATHWEAVE_JWKS_URL` and
 * `OATHWEAVE_NATIVE_ISSUERS`, built once. Null when the export is not configured.
 */
function auditExportVerifier(): OathweaveVerifier | null {
  if (!configured) {
    const issuer = process.env.OATHWEAVE_ISSUER?.trim();
    const jwksUrl = process.env.OATHWEAVE_JWKS_URL?.trim();
    const nativeIssuers = nativeIssuersFromEnv(process.env.OATHWEAVE_NATIVE_ISSUERS);
    if (!jwksUrl || (!issuer && !nativeIssuers.length)) configured = { error: 'not configured' };
    else {
      try {
        configured = { verifier: createOathweaveVerifier({ ...(issuer ? { issuer } : {}), nativeIssuers, jwksUrl, audience: AUDIT_EXPORT_AUDIENCE, accept: 'service' }) };
      } catch (error) {
        logger.error({ err: error instanceof Error ? error.message : String(error) }, 'Audit export Oathweave settings are invalid; the export is off');
        configured = { error: 'invalid' };
      }
    }
  }
  return 'verifier' in configured ? configured.verifier : null;
}

/** Tests: use this verifier (or read the environment again when omitted). */
export function setAuditExportVerifierForTests(verifier?: OathweaveVerifier): void {
  configured = verifier ? { verifier } : undefined;
}

const router = Router();

router.get('/export', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const verifier = auditExportVerifier();
  if (!verifier) { respondError(res, 'AUDIT_EXPORT_NOT_CONFIGURED', 'The audit export is not configured.', 503); return; }
  try {
    const principal = await verifier.verifyAuthorization(req.headers.authorization);
    if (!principal.permissions.includes(AUDIT_READ_PERMISSION)) { respondError(res, ErrorCodes.FORBIDDEN, `The token needs ${AUDIT_READ_PERMISSION}.`, 403); return; }
  } catch (error) {
    if (error instanceof OathweaveError) {
      if (error.status >= 500) logger.warn({ reason: error.reason }, 'Audit export could not verify a token');
      respondError(res, error.status === 403 ? ErrorCodes.FORBIDDEN : error.status >= 500 ? ErrorCodes.CAPACITY_UNAVAILABLE : ErrorCodes.UNAUTHORIZED, error.status >= 500 ? 'Token verification is unavailable.' : 'A valid service token is required.', error.status);
      return;
    }
    throw error;
  }
  let query: ReturnType<typeof parseAuditExportQuery>;
  try {
    query = parseAuditExportQuery(new URL(req.originalUrl, 'http://factory.invalid').searchParams);
  } catch {
    respondError(res, ErrorCodes.VALIDATION_FAILED, 'Invalid after or limit.', 400); return;
  }
  if (!isAuditExportPosition(query.after)) { respondError(res, ErrorCodes.VALIDATION_FAILED, 'Invalid after or limit.', 400); return; }
  res.json(await auditExport(query.after, query.limit));
});

export default router;
