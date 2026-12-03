/// <reference types="jest" />
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { encodeAuditCursor, validateHiveAuditPage, type HiveAuditRecord } from '@hivemagnus/hive-common/audit';
import app from '../index';
import { databaseService } from '../lib/database';
import { setAuditExportVerifierForTests } from '../api/routes/auditExport';
import { auditExportRecord } from '../services/auditExportService';

const ISSUER = 'https://identity.example.test';
const JWKS_URL = 'https://identity.example.test/.well-known/jwks.json';
const PREFIX = 'jest-audit-export-';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'audit-test', alg: 'RS256', use: 'sig' }] };

type Claims = Record<string, unknown>;
function sign(subject: string, claims: Claims, options: { issuer?: string; audience?: string; key?: KeyObject } = {}) {
  return jwt.sign(claims, options.key ?? privateKey, {
    algorithm: 'RS256', keyid: 'audit-test', subject, issuer: options.issuer ?? ISSUER,
    audience: options.audience ?? 'proser', expiresIn: '5m', jwtid: `jti-${Math.random()}`,
  });
}
const serviceToken = (permissions: string[], options: { issuer?: string; audience?: string; key?: KeyObject } = {}) =>
  sign('cindertrace', { actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId: 'cindertrace', roles: [], permissions }, options);
const userToken = (permissions: string[]) =>
  sign('person', { actorType: 'USER', sessionId: 'session-1', clientId: 'hivexui', roles: ['SUPER_ADMIN'], permissions });

const exportPage = (query = '', token?: string) => {
  const call = request(app).get(`/api/v1/audit/export${query}`);
  return token ? call.set('Authorization', `Bearer ${token}`) : call;
};
const prisma = () => databaseService.client;

describe('suite audit export', () => {
  const previous = { issuer: process.env.OATHWEAVE_ISSUER, jwks: process.env.OATHWEAVE_JWKS_URL, native: process.env.OATHWEAVE_NATIVE_ISSUERS, secret: process.env.FACTORY_AUTH_SECRET };
  const originalFetch = global.fetch;
  let userId = 0;
  let bookId = 0;
  const seeded: number[] = [];
  const reader = () => serviceToken(['proser:audit:read']);

  /** Every exported record of this suite's fixtures, walking the whole export. */
  async function walk(limit: number): Promise<HiveAuditRecord[]> {
    const records: HiveAuditRecord[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10_000; page += 1) {
      const response = await exportPage(`?limit=${limit}${cursor ? `&after=${cursor}` : ''}`, reader());
      expect(response.status).toBe(200);
      const checked = validateHiveAuditPage(response.body, { strict: true });
      expect(checked.ok).toBe(true);
      expect(response.body.data.length).toBeLessThanOrEqual(limit);
      records.push(...response.body.data);
      if (response.body.nextCursor === null) return records.filter((record) => seeded.includes(Number(record.id.split(':').at(-1))));
      cursor = response.body.nextCursor;
    }
    throw new Error('The export did not catch up.');
  }

  beforeAll(async () => {
    process.env.OATHWEAVE_ISSUER = ISSUER;
    process.env.OATHWEAVE_JWKS_URL = JWKS_URL;
    process.env.OATHWEAVE_NATIVE_ISSUERS = 'hive-iam';
    process.env.FACTORY_AUTH_SECRET = 'jest-factory-auth-secret';
    global.fetch = (async (input: string | URL | Request) => {
      if (String(input instanceof Request ? input.url : input) === JWKS_URL) return Response.json(jwks);
      throw new Error(`Unexpected request to ${String(input)}`);
    }) as typeof fetch;
    setAuditExportVerifierForTests();
    const user = await prisma().user.create({ data: { githubId: `iam:${PREFIX}writer`, username: `${PREFIX}writer`, email: 'writer@example.test' } });
    userId = user.id;
    bookId = (await prisma().book.create({ data: { userId, title: 'Secret Manuscript Title' } })).id;
    const rows = [
      { action: 'delete', entityType: 'book', entityId: bookId, metadata: { title: 'Secret Manuscript Title' } },
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { command: 'book-ai-policy', aiDisabled: true } },
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'import-conversion-consent', originalId: 'original-1', reportHash: 'a'.repeat(64), losses: [{ code: 'X', message: 'Chapter One text' }] } },
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'plot-thread-mutation', authenticatedActor: 'service:hermes-agent', token: 'fake-secret-value', prose: 'Once upon a time', nested: { deep: true } } },
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'plot-thread-review-not-dispatched', reviewId: 'review-1' } },
      { action: 'workflow_start', entityType: 'book', entityId: bookId, metadata: { workflowRunId: 'run-1', autonomy: 'suggest' } },
    ];
    for (const data of rows) seeded.push((await prisma().auditLog.create({ data: { userId, ...data } })).id);
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    setAuditExportVerifierForTests();
    await prisma().auditLog.deleteMany({ where: { userId } });
    await prisma().book.deleteMany({ where: { userId } });
    await prisma().user.deleteMany({ where: { id: userId } });
    for (const [key, value] of [['OATHWEAVE_ISSUER', previous.issuer], ['OATHWEAVE_JWKS_URL', previous.jwks], ['OATHWEAVE_NATIVE_ISSUERS', previous.native], ['FACTORY_AUTH_SECRET', previous.secret]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it('is off until Oathweave is configured', async () => {
    delete process.env.OATHWEAVE_JWKS_URL;
    setAuditExportVerifierForTests();
    const response = await exportPage('', await reader());
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('AUDIT_EXPORT_NOT_CONFIGURED');
    process.env.OATHWEAVE_JWKS_URL = JWKS_URL;
    setAuditExportVerifierForTests();
  });

  it('accepts only Oathweave service tokens for proser holding proser:audit:read', async () => {
    expect((await exportPage()).status).toBe(401);
    expect((await exportPage('', 'not-a-token')).status).toBe(401);
    expect((await request(app).get('/api/v1/audit/export').set('Authorization', 'Basic abc')).status).toBe(401);
    // Factory's own session tokens are not audit readers.
    const session = jwt.sign({ sub: `iam:${PREFIX}writer`, githubId: `iam:${PREFIX}writer`, username: `${PREFIX}writer` }, 'jest-factory-auth-secret', { algorithm: 'HS256', issuer: 'proser-author', audience: 'proser-factory', expiresIn: '5m' });
    expect((await exportPage('', session)).status).toBe(401);
    expect((await exportPage('', userToken(['proser:audit:read']))).status).toBe(401);
    expect((await exportPage('', serviceToken(['proser:audit:read'], { audience: 'hivemem' }))).status).toBe(401);
    expect((await exportPage('', serviceToken(['proser:audit:read'], { issuer: 'https://elsewhere.example.test' }))).status).toBe(401);
    expect((await exportPage('', serviceToken(['proser:audit:read'], { issuer: 'other-native' }))).status).toBe(401);
    expect((await exportPage('', serviceToken(['proser:audit:read'], { key: other.privateKey }))).status).toBe(401);
    const forbidden = await exportPage('', serviceToken(['hivemem:audit:read', 'proser:read']));
    expect(forbidden.status).toBe(403);
    expect((await exportPage('', serviceToken(['proser:audit:read'], { issuer: 'hive-iam' }))).status).toBe(200);
    const allowed = await exportPage('?limit=1', reader());
    expect(allowed.status).toBe(200);
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect(Object.keys(allowed.body).sort()).toEqual(['data', 'nextCursor']);
  });

  it('answers 503 when the key set is too large or is not a key set, and verifies again once it is', async () => {
    const goodFetch = global.fetch;
    const answering = (answer: () => Response) => {
      global.fetch = (async (input: string | URL | Request) => {
        if (String(input instanceof Request ? input.url : input) === JWKS_URL) return answer();
        throw new Error(`Unexpected request to ${String(input)}`);
      }) as typeof fetch;
      // A new verifier, so no key from an earlier test is cached.
      setAuditExportVerifierForTests();
    };
    try {
      // A normal key set verifies the token.
      answering(() => Response.json(jwks));
      expect((await exportPage('?limit=1', reader())).status).toBe(200);
      const refused: Array<[string, () => Response]> = [
        // The right key is in it, but the answer is over the 256 KiB bound.
        ['oversized', () => Response.json({ ...jwks, padding: 'x'.repeat(300_000) })],
        ['endless', () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(new TextEncoder().encode(' '.repeat(65_536))); } }), { headers: { 'content-type': 'application/json' } })],
        ['not a key set', () => Response.json({ keys: 'none' })],
        ['a key that is not an object', () => Response.json({ keys: [...jwks.keys, 'key'] })],
        ['not JSON', () => new Response('<html>Bad gateway</html>', { headers: { 'content-type': 'text/html' } })],
        ['an error status', () => Response.json(jwks, { status: 500 })],
      ];
      for (const [name, answer] of refused) {
        answering(answer);
        const response = await exportPage('?limit=1', reader());
        expect([name, response.status]).toEqual([name, 503]);
        expect(response.body.error.code).toBe('CAPACITY_UNAVAILABLE');
        expect(response.body.error.message).toBe('Token verification is unavailable.');
        expect(JSON.stringify(response.body)).not.toMatch(/stack|node_modules|padding/);
        expect(response.body.data).toBeUndefined();
      }
    } finally {
      global.fetch = goodFetch;
      setAuditExportVerifierForTests();
    }
    expect((await exportPage('?limit=1', reader())).status).toBe(200);
  });

  it('refuses malformed cursors and limits', async () => {
    for (const query of ['?limit=0', '?limit=abc', '?after=not*a*cursor', `?after=${encodeAuditCursor({ id: 'text-id', at: '5' })}`, `?after=${encodeAuditCursor({ id: 1, at: 'not-a-number' })}`, `?after=${encodeAuditCursor({ id: 1 })}`]) {
      const response = await exportPage(query, reader());
      expect([query, response.status]).toEqual([query, 400]);
    }
    // A larger limit is held to the suite maximum of 200.
    expect((await exportPage('?limit=5000', reader())).status).toBe(200);
  });

  it('exports every row once, in order, as valid records without content or secrets', async () => {
    const all = await walk(200);
    expect(all.map((record) => record.id)).toEqual(seeded.map((id) => `proser:audit:${id}`));
    expect(await walk(2)).toEqual(all);
    const [deleted, policy, imported, agent, failed, workflow] = all;
    expect(deleted).toMatchObject({ product: 'proser', action: 'book.delete', outcome: 'success', actor: { type: 'user', id: `iam:${PREFIX}writer`, displayName: `${PREFIX}writer` }, target: { type: 'book', id: String(bookId) } });
    expect(policy).toMatchObject({ action: 'book.ai_policy_set', details: { aiDisabled: true, operation: 'book-ai-policy' } });
    expect(imported).toMatchObject({ action: 'book.import_commit', details: { originalId: 'original-1', reportHash: 'a'.repeat(64) } });
    expect(agent).toMatchObject({ action: 'book.plot_thread_mutation', actor: { type: 'service', id: 'service:hermes-agent' }, details: { accountId: `iam:${PREFIX}writer` } });
    expect(agent.details).not.toHaveProperty('token');
    expect(failed).toMatchObject({ action: 'book.plot_thread_review_not_dispatched', outcome: 'failure' });
    expect(workflow).toMatchObject({ action: 'book.workflow_start', details: { workflowRunId: 'run-1' } });
    const text = JSON.stringify(all);
    for (const leaked of ['Secret Manuscript Title', 'writer@example.test', 'fake-secret-value', 'Once upon a time', 'Chapter One text', 'deep']) expect(text).not.toContain(leaked);
    for (const record of all) expect(new Date(record.occurredAt).toISOString()).toBe(record.occurredAt);
  });

  it('exports only allow-listed detail keys: prompts, image settings, file names and free text never leave', async () => {
    const prompt = 'A lighthouse at dusk, painted in oils, secret-prompt-text';
    const config = JSON.stringify({ prompt, negativePrompt: 'blurry hands', model: 'flux', seed: 7, width: 1024 });
    const rows = [
      // The selected-artwork backfill stores the asset's old and new image settings.
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'backfill-selected-artwork-registration', assetId: 41, changed: true, sha256: 'b'.repeat(64), byteLength: 2048, oldConfigJson: config, newConfigJson: JSON.stringify({ ...JSON.parse(config), sha256: 'b'.repeat(64) }) } },
      // A book archive import stores the source archive's names and losses.
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'import-book-archive', operationId: 'op-archive', archiveSha256: 'c'.repeat(64), source: { originalName: 'my-secret-novel.zip', originalSource: 'secret-source-host' }, counts: { scenes: 3 }, losses: [{ message: 'secret loss text' }] } },
      // A future operation with prompt-like keys, and allow-listed keys holding free text.
      { action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'future-image-regenerate', prompt, imagePrompt: prompt, configJson: config, description: 'secret description', originalName: 'secret-file.docx', status: 'a status with secret words', operationId: `${'x'.repeat(200)}-secret-long-id`, reportHash: 'not-a-hash-secret', outcome: { prompt }, decision: [prompt], revokedBefore: 'yesterday-secret', byteLength: -1, aiDisabled: 'true', changeId: 'change-1' } },
    ];
    const ids: number[] = [];
    for (const data of rows) ids.push((await prisma().auditLog.create({ data: { userId, ...data } })).id);
    seeded.push(...ids);
    const records = (await walk(200)).filter((record) => ids.includes(Number(record.id.split(':').at(-1))));
    expect(records).toHaveLength(3);
    const [artwork, archive, future] = records;
    expect(artwork.details).toEqual({ storedAction: 'update', operation: 'backfill-selected-artwork-registration', assetId: 41, changed: true, sha256: 'b'.repeat(64), byteLength: 2048 });
    expect(archive.details).toEqual({ storedAction: 'update', operation: 'import-book-archive', operationId: 'op-archive', archiveSha256: 'c'.repeat(64) });
    expect(future).toMatchObject({ action: 'book.future_image_regenerate' });
    expect(future.details).toEqual({ storedAction: 'update', operation: 'future-image-regenerate', changeId: 'change-1' });
    const text = JSON.stringify(records);
    for (const leaked of ['secret', 'lighthouse', 'blurry', 'flux', 'prompt', 'Prompt', 'ConfigJson', 'originalName', 'originalSource', '.zip', '.docx']) expect(text).not.toContain(leaked);
  });

  it('records session revocation and exports it as an account action', async () => {
    const session = jwt.sign({ sub: `iam:${PREFIX}writer`, githubId: `iam:${PREFIX}writer`, username: `${PREFIX}writer`, sessionIssuedAt: Math.floor(Date.now() / 1000) }, 'jest-factory-auth-secret', { algorithm: 'HS256', issuer: 'proser-author', audience: 'proser-factory', expiresIn: '5m' });
    expect((await request(app).post('/api/settings/sessions/revoke').set('Authorization', `Bearer ${session}`)).status).toBe(200);
    const row = await prisma().auditLog.findFirstOrThrow({ where: { userId, entityType: 'user' }, orderBy: { id: 'desc' } });
    seeded.push(row.id);
    const revoke = (await walk(200)).at(-1)!;
    expect(revoke).toMatchObject({ action: 'account.sessions_revoke', target: { type: 'user', id: String(userId) }, actor: { type: 'user', id: `iam:${PREFIX}writer` } });
    expect(typeof revoke.details.revokedBefore).toBe('string');
  });

  it('holds rows of a later commit behind an earlier open transaction, so none is skipped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const opened = new Promise<void>((resolve) => { started = resolve; });
    // The open transaction takes its transaction ID first; its row commits last.
    const slow = prisma().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_current_xact_id()`;
      started();
      await gate;
      return (await tx.auditLog.create({ data: { userId, action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'late-commit' } } })).id;
    }, { timeout: 30_000 });
    await opened;
    const early = await prisma().auditLog.create({ data: { userId, action: 'update', entityType: 'book', entityId: bookId, metadata: { action: 'early-commit' } } });
    seeded.push(early.id);
    const before = await walk(200);
    expect(before.map((record) => record.action)).not.toContain('book.early_commit');
    release();
    const late = await slow;
    seeded.push(late);
    expect(late).toBeGreaterThan(early.id);
    const after = await walk(200);
    // The earlier transaction's row comes first although its ID is higher.
    expect(after.slice(-2).map((record) => record.action)).toEqual(['book.late_commit', 'book.early_commit']);
  });

  it('maps rows without exporting content keys', () => {
    const record = auditExportRecord({ id: 7, xactId: '9', userId: 3, action: 'delete', entityType: 'codex_entry', entityId: 4, metadata: { entryName: 'The Villain', entryType: 'character' }, createdAt: new Date('2026-11-28T00:00:00Z'), accountId: null, accountName: null });
    expect(record).toEqual({ id: 'proser:audit:7', product: 'proser', occurredAt: '2026-11-28T00:00:00.000Z', action: 'codex_entry.delete', outcome: 'success', actor: { type: 'user', id: 'user:3' }, target: { type: 'codex_entry', id: '4' }, details: { storedAction: 'delete', entryType: 'character' } });
    expect(auditExportRecord({ id: 8, xactId: '9', userId: 3, action: 'x', entityType: 'book', entityId: null, metadata: null, createdAt: new Date('invalid'), accountId: null, accountName: null })).toBeUndefined();
  });
});
