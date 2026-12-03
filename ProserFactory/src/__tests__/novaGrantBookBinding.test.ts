/// <reference types="jest" />
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import request from 'supertest';

import app from '../index';
import { databaseService } from '../lib/database';

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

describe('a signed grant for one book cannot reach another through a supplied bookId', () => {
  const githubId = 'jest-nova-book-binding';
  const token = `pnv_${'B'.repeat(43)}`;
  const requestId = `nova-${'e'.repeat(32)}`;
  let userId: number;
  let grantedBookId: number;
  let otherBookId: number;
  let otherCodexId: number;
  let novaHeaders: Record<string, string>;

  const owner = (test: request.Test) => test.set('x-user-id', String(userId)).set('x-github-id', githubId).set('x-username', githubId);

  beforeAll(async () => {
    const user = await databaseService.client.user.upsert({ where: { githubId }, update: { username: githubId }, create: { githubId, username: githubId } });
    userId = user.id;
    grantedBookId = (await owner(request(app).post('/api/books')).send({ title: 'Granted Fixture Book' })).body.data.id;
    otherBookId = (await owner(request(app).post('/api/books')).send({ title: 'Other Fixture Book' })).body.data.id;
    const codex = await owner(request(app).post(`/api/books/${otherBookId}/codex`)).send({ entryType: 'character', entryName: 'Fixture Person', entryDescription: 'A placeholder entry.' });
    expect(codex.status).toBe(201);
    otherCodexId = codex.body.data.id;
    for (const bookId of [grantedBookId, otherBookId]) {
      await owner(request(app).put(`/api/books/${bookId}/ai-policy`)).send({ aiDisabled: true }).expect(200);
    }

    const keys = generateKeyPairSync('ed25519');
    const keyId = createHash('sha256').update(keys.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = {
      version: 2, grant_id: 'grant-book-binding', mission_id: 'mission-book-binding', mission_revision: 1,
      origin_task_id: 'senti-book-binding', task_id: 'nova-book-binding', request_id: requestId,
      caller: 'senti', audience: 'proser', owner_actor: 'service:ardent:nova', action_classes: [],
      issued_at: now, expires_at: now + 240, actions: ['books.read', 'codex.read', 'generation.read'], resources: [`book:${grantedBookId}`],
      revoked: false, key_id: keyId,
    };
    const grant = { ...unsigned, signature: sign(null, Buffer.from(canonical(unsigned)), keys.privateKey).toString('base64url') };
    novaHeaders = { Authorization: `Bearer ${token}`, 'X-Nova-Caller': 'senti', 'X-Nova-Request': requestId };
    process.env.PROSER_NOVA_GRANTS_JSON = JSON.stringify({ [requestId]: grant });
    process.env.PROSER_NOVA_GRANT_PUBLIC_KEY_PEM = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    process.env.PROSER_SERVICE_PRINCIPALS_JSON = JSON.stringify([{
      sha256: createHash('sha256').update(token).digest('hex'), name: 'nova-creative',
      ownerGithubId: githubId, scopes: ['content:read'], callers: ['senti'], expiresAt: '2099-01-01T00:00:00.000Z',
    }]);
  });

  afterAll(async () => {
    delete process.env.PROSER_NOVA_GRANTS_JSON;
    delete process.env.PROSER_NOVA_GRANT_PUBLIC_KEY_PEM;
    delete process.env.PROSER_SERVICE_PRINCIPALS_JSON;
    await databaseService.client.book.deleteMany({ where: { userId } });
    await databaseService.client.user.deleteMany({ where: { id: userId } });
  });

  it('reads the granted book and refuses the other one', async () => {
    await request(app).get(`/api/books/${grantedBookId}/codex`).set(novaHeaders).expect(200);
    await request(app).get(`/api/books/${otherBookId}/codex`).set(novaHeaders).expect(403);
  });

  it('refuses a resource of another book even when the query names the granted book', async () => {
    const response = await request(app).get(`/api/codex/${otherCodexId}?bookId=${grantedBookId}`).set(novaHeaders);
    expect(response.status).toBe(403);
    expect(response.body.error.details).toEqual({ code: 'DELEGATED_RESOURCE_DENIED' });
  });

  it('refuses a query bookId that disagrees with the book in the path', async () => {
    await request(app).get(`/api/books/${grantedBookId}/codex?bookId=${otherBookId}`).set(novaHeaders).expect(403);
    await request(app).get(`/api/books/${grantedBookId}/codex?bookId=${grantedBookId}`).set(novaHeaders).expect(200);
  });

  it('does not let a query bookId open account-wide reads', async () => {
    await request(app).get(`/api/generate/operations/unresolved?bookId=${grantedBookId}`).set(novaHeaders).expect(403);
  });

  it('lists AI-off books and the trash only for the books the grant covers', async () => {
    const ownerView = await owner(request(app).get('/api/books/ai-policies')).expect(200);
    expect(ownerView.body.data.aiDisabledBookIds).toEqual(expect.arrayContaining([grantedBookId, otherBookId]));
    const granted = await request(app).get('/api/books/ai-policies').set(novaHeaders).expect(200);
    expect(granted.body.data.aiDisabledBookIds).toEqual([grantedBookId]);
    const smuggled = await request(app).get(`/api/books/ai-policies?bookId=${grantedBookId}`).set(novaHeaders).expect(200);
    expect(smuggled.body.data.aiDisabledBookIds).toEqual([grantedBookId]);
    const trash = await request(app).get('/api/books/trash').set(novaHeaders).expect(200);
    expect(trash.body.data.books.every((book: { id: number }) => book.id === grantedBookId)).toBe(true);
  });
});
