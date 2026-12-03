/// <reference types="jest" />
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../index';
import { databaseService } from '../lib/database';
import { hermesAgentCredentials } from '../api/middleware/auth';
import { AGENT_SCOPES, DEFAULT_AGENT_SCOPES } from '../api/middleware/agentAuthority';

const OWNER = 'jest-agent-authority-owner';
const SHARED = 'jest-authority-shared-secret-000000000000';
const secretFor = (name: string) => `jest-authority-${name}-secret-`.padEnd(48, '0');
const DEFAULT_AGENT = 'service:authority-default';
const READER = 'service:authority-reader';
const GRANTED = 'service:authority-granted';
const ONE_BOOK = 'service:authority-one-book';
const SHARED_AGENT = 'service:authority-shared';

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function agentToken(identity: string, secret: string, ownerGithubId?: string) {
  return jwt.sign(
    { sub: identity, githubId: identity, username: identity, ...(ownerGithubId ? { ownerGithubId } : {}) },
    secret,
    { algorithm: 'HS256', issuer: 'hermes-agent', audience: 'proser-factory', expiresIn: '5m' },
  );
}

describe('agent credential scopes and book limits', () => {
  const keys = ['HERMES_AGENT_AUTH_SECRET', 'HERMES_AGENT_CREDENTIALS', 'HERMES_AGENT_CREDENTIALS_FILE', 'HERMES_AGENT_ALLOWED_GITHUB_IDS', 'HERMES_AGENT_ALLOWED_OWNER_GITHUB_IDS', 'HERMES_AGENT_GITHUB_ID', 'HERMES_AGENT_ISSUER'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let ownerId: number;
  let bookA: number;
  let bookB: number;
  let codexB: number;

  const asOwner = (test: request.Test) => test.set('x-user-id', String(ownerId)).set('x-github-id', OWNER).set('x-username', OWNER);
  const as = (identity: string, delegated = true) => (test: request.Test) =>
    test.set('Authorization', `Bearer ${agentToken(identity, identity === SHARED_AGENT ? SHARED : secretFor(identity), delegated ? OWNER : undefined)}`);
  const scopeRequired = (scope: string) => ({ code: 'AGENT_SCOPE_REQUIRED', scope });

  beforeAll(async () => {
    for (const key of keys) delete process.env[key];
    const owner = await databaseService.client.user.upsert({ where: { githubId: OWNER }, update: {}, create: { githubId: OWNER, username: OWNER } });
    ownerId = owner.id;
    bookA = (await asOwner(request(app).post('/api/books')).send({ title: 'Authority Fixture A' })).body.data.id;
    bookB = (await asOwner(request(app).post('/api/books')).send({ title: 'Authority Fixture B' })).body.data.id;
    codexB = (await asOwner(request(app).post(`/api/books/${bookB}/codex`)).send({ entryType: 'character', entryName: 'Fixture Person' })).body.data.id;
    process.env.HERMES_AGENT_AUTH_SECRET = SHARED;
    process.env.HERMES_AGENT_ALLOWED_GITHUB_IDS = SHARED_AGENT;
    process.env.HERMES_AGENT_ALLOWED_OWNER_GITHUB_IDS = OWNER;
    process.env.HERMES_AGENT_CREDENTIALS = JSON.stringify({
      // The shape every credential had before scopes and books existed.
      [DEFAULT_AGENT]: { secret: secretFor(DEFAULT_AGENT), owners: [OWNER] },
      [READER]: { secret: secretFor(READER), owners: [OWNER], scopes: ['content:read'] },
      [GRANTED]: { secret: secretFor(GRANTED), owners: [OWNER], scopes: ['content:read', 'content:write', 'books:ai-policy', 'books:reset', 'books:archive'] },
      [ONE_BOOK]: { secret: secretFor(ONE_BOOK), owners: [OWNER], books: [bookA] },
    });
  });

  afterAll(async () => {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    const users = await databaseService.client.user.findMany({ where: { githubId: { in: [OWNER, DEFAULT_AGENT, READER, GRANTED, ONE_BOOK, SHARED_AGENT] } }, select: { id: true } });
    await databaseService.client.book.deleteMany({ where: { userId: { in: users.map((user) => user.id) } } });
    await databaseService.client.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
  });

  describe('a credential without scopes or books', () => {
    it.each([DEFAULT_AGENT, SHARED_AGENT])('keeps the authoring abilities of %s', async (identity) => {
      const agent = as(identity);
      const listed = await agent(request(app).get('/api/books')).expect(200);
      expect(listed.body.data.books.map((book: { id: number }) => book.id)).toEqual(expect.arrayContaining([bookA, bookB]));
      const created = await agent(request(app).post('/api/books')).send({ title: 'Agent Scratch Fixture' }).expect(201);
      const scratch = created.body.data.id;
      await agent(request(app).put(`/api/books/${scratch}`)).send({ title: 'Agent Scratch Fixture Renamed' }).expect(200);
      await agent(request(app).post(`/api/books/${scratch}/acts`)).send({ title: 'Fixture Act' }).expect(201);
      await agent(request(app).post(`/api/books/${scratch}/codex`)).send({ entryType: 'location', entryName: 'Fixture Place' }).expect(201);
      await agent(request(app).get(`/api/books/${scratch}/structure`)).expect(200);
      await agent(request(app).get(`/api/books/${scratch}/export`)).expect(200);
      await agent(request(app).get(`/api/books/${scratch}/ai-policy`)).expect(200);
      await agent(request(app).get('/api/settings')).expect(200);
      // The bundled plugin exposes these two, so they stay available by default.
      await agent(request(app).put('/api/settings')).send({ writing: {} }).expect(200);
      await agent(request(app).delete(`/api/books/${scratch}`)).expect(200);
    });

    it.each([DEFAULT_AGENT, SHARED_AGENT])('cannot use the owner-only actions as %s', async (identity) => {
      const agent = as(identity);
      await asOwner(request(app).put(`/api/books/${bookA}/ai-policy`)).send({ aiDisabled: true }).expect(200);
      const policy = await agent(request(app).put(`/api/books/${bookA}/ai-policy`)).send({ aiDisabled: false });
      expect(policy.status).toBe(403);
      expect(policy.body.error.details).toEqual(scopeRequired('books:ai-policy'));
      expect((await asOwner(request(app).get(`/api/books/${bookA}/ai-policy`))).body.data.aiDisabled).toBe(true);
      const reset = await agent(request(app).post(`/api/books/${bookA}/reset`));
      expect(reset.status).toBe(403);
      expect(reset.body.error.details).toEqual(scopeRequired('books:reset'));
      const archive = await agent(request(app).get(`/api/books/${bookA}/archive`));
      expect(archive.status).toBe(403);
      expect(archive.body.error.details).toEqual(scopeRequired('books:archive'));
      await asOwner(request(app).put(`/api/books/${bookA}/ai-policy`)).send({ aiDisabled: false }).expect(200);
    });

    it('applies the same default to an agent using its own account', async () => {
      const agent = as(DEFAULT_AGENT, false);
      const own = (await agent(request(app).post('/api/books')).send({ title: 'Agent Own Fixture' }).expect(201)).body.data.id;
      expect((await agent(request(app).put(`/api/books/${own}/ai-policy`)).send({ aiDisabled: true })).status).toBe(403);
      await agent(request(app).delete(`/api/books/${own}`)).expect(200);
    });
  });

  it('leaves the account owner able to do all of it', async () => {
    await asOwner(request(app).put(`/api/books/${bookA}/ai-policy`)).send({ aiDisabled: false }).expect(200);
    expect((await asOwner(request(app).get(`/api/books/${bookA}/archive`))).status).not.toBe(403);
    await asOwner(request(app).put('/api/settings')).send({ writing: {} }).expect(200);
  });

  it('grants an owner-only action to a credential that names its scope, and nothing it does not name', async () => {
    const agent = as(GRANTED);
    await agent(request(app).put(`/api/books/${bookB}/ai-policy`)).send({ aiDisabled: true }).expect(200);
    await agent(request(app).put(`/api/books/${bookB}/ai-policy`)).send({ aiDisabled: false }).expect(200);
    expect((await agent(request(app).get(`/api/books/${bookB}/archive`))).status).not.toBe(403);
    const removal = await agent(request(app).delete(`/api/books/${bookB}`));
    expect(removal.status).toBe(403);
    expect(removal.body.error.details).toEqual(scopeRequired('books:delete'));
    const settings = await agent(request(app).put('/api/settings')).send({ writing: {} });
    expect(settings.status).toBe(403);
    expect(settings.body.error.details).toEqual(scopeRequired('settings:write'));
  });

  it('limits a read-only credential to reads', async () => {
    const agent = as(READER);
    await agent(request(app).get(`/api/books/${bookA}`)).expect(200);
    for (const attempt of [
      agent(request(app).post('/api/books')).send({ title: 'Refused Fixture' }),
      agent(request(app).put(`/api/books/${bookA}`)).send({ title: 'Refused Fixture' }),
      agent(request(app).delete(`/api/books/${bookA}`)),
      agent(request(app).put(`/api/codex/${codexB}`)).send({ entryName: 'Refused' }),
    ]) {
      const response = await attempt;
      expect(response.status).toBe(403);
      expect(response.body.error.details).toEqual({ code: 'AGENT_SCOPE_REQUIRED' });
    }
    expect((await asOwner(request(app).get(`/api/books/${bookA}`))).body.data.title).toBe('Authority Fixture A');
  });

  it('limits a credential with books to those books', async () => {
    const agent = as(ONE_BOOK);
    const bookDenied = { code: 'AGENT_BOOK_DENIED' };
    const listed = await agent(request(app).get('/api/books')).expect(200);
    expect(listed.body.data.books.map((book: { id: number }) => book.id)).toEqual([bookA]);
    await agent(request(app).get(`/api/books/${bookA}/structure`)).expect(200);
    await agent(request(app).post(`/api/books/${bookA}/notes`)).send({ title: 'Fixture note', content: 'Placeholder.' }).expect(201);
    for (const attempt of [
      agent(request(app).get(`/api/books/${bookB}`)),
      agent(request(app).get(`/api/books/${bookB}/structure`)),
      agent(request(app).put(`/api/books/${bookB}`)).send({ title: 'Refused Fixture' }),
      agent(request(app).get(`/api/codex/${codexB}`)),
      agent(request(app).get(`/api/codex/${codexB}?bookId=${bookA}`)),
      agent(request(app).get(`/api/books/${bookA}/structure?bookId=${bookB}`)),
      agent(request(app).post('/api/generate/title')).send({ bookId: bookB }),
      agent(request(app).post('/api/books')).send({ title: 'Refused Fixture' }),
      agent(request(app).get('/api/generate/operations/unresolved')),
      agent(request(app).get(`/api/BOOKS/${bookB}/structure`)),
    ]) {
      const response = await attempt;
      expect(response.status).toBe(403);
      expect(response.body.error.details).toEqual(bookDenied);
    }
    await asOwner(request(app).put(`/api/books/${bookB}/ai-policy`)).send({ aiDisabled: true }).expect(200);
    await asOwner(request(app).put(`/api/books/${bookA}/ai-policy`)).send({ aiDisabled: true }).expect(200);
    expect((await agent(request(app).get('/api/books/ai-policies')).expect(200)).body.data.aiDisabledBookIds).toEqual([bookA]);
    await asOwner(request(app).put(`/api/books/${bookA}/ai-policy`)).send({ aiDisabled: false }).expect(200);
    await asOwner(request(app).put(`/api/books/${bookB}/ai-policy`)).send({ aiDisabled: false }).expect(200);
    await agent(request(app).get('/api/models/status')).expect((response) => expect(response.status).not.toBe(403));
  });

  it('never lets a service principal use an owner-only action', async () => {
    const token = `pnv_${'C'.repeat(43)}`;
    const requestId = `nova-${'f'.repeat(32)}`;
    const keysPair = generateKeyPairSync('ed25519');
    const keyId = createHash('sha256').update(keysPair.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = {
      version: 2, grant_id: 'grant-authority-read', mission_id: 'mission-authority', mission_revision: 1,
      origin_task_id: 'senti-authority', task_id: 'nova-authority', request_id: requestId,
      caller: 'senti', audience: 'proser', owner_actor: 'service:ardent:nova', action_classes: [],
      issued_at: now, expires_at: now + 240, actions: ['books.read'], resources: [`book:${bookA}`],
      revoked: false, key_id: keyId,
    };
    const grant = { ...unsigned, signature: sign(null, Buffer.from(canonical(unsigned)), keysPair.privateKey).toString('base64url') };
    process.env.PROSER_NOVA_GRANTS_JSON = JSON.stringify({ [requestId]: grant });
    process.env.PROSER_NOVA_GRANT_PUBLIC_KEY_PEM = keysPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    process.env.PROSER_SERVICE_PRINCIPALS_JSON = JSON.stringify([{
      sha256: createHash('sha256').update(token).digest('hex'), name: 'nova-creative',
      ownerGithubId: OWNER, scopes: ['content:read'], callers: ['senti'], expiresAt: '2099-01-01T00:00:00.000Z',
    }]);
    const headers = { Authorization: `Bearer ${token}`, 'X-Nova-Caller': 'senti', 'X-Nova-Request': requestId };
    try {
      await request(app).get(`/api/books/${bookA}/structure`).set(headers).expect(200);
      const archive = await request(app).get(`/api/books/${bookA}/archive`).set(headers);
      expect(archive.status).toBe(403);
      expect(archive.body.error.details).toEqual(scopeRequired('books:archive'));
    } finally {
      delete process.env.PROSER_NOVA_GRANTS_JSON;
      delete process.env.PROSER_NOVA_GRANT_PUBLIC_KEY_PEM;
      delete process.env.PROSER_SERVICE_PRINCIPALS_JSON;
    }
  });

  it('reads scopes and books from a credential entry and refuses malformed ones', () => {
    const secret = secretFor('parse');
    const parsed = hermesAgentCredentials({ HERMES_AGENT_CREDENTIALS: JSON.stringify({
      plain: secretFor('plain'),
      limited: { secret, scopes: ['content:read', 'books:archive'], books: [3, 7] },
    }) });
    expect(parsed.get('plain')).toMatchObject({ scopes: null, books: null, owners: null });
    expect([...parsed.get('limited')!.scopes!]).toEqual(['content:read', 'books:archive']);
    expect([...parsed.get('limited')!.books!]).toEqual([3, 7]);
    expect([...DEFAULT_AGENT_SCOPES].sort()).toEqual(['books:delete', 'content:read', 'content:write', 'settings:write']);
    expect(AGENT_SCOPES).toEqual(expect.arrayContaining(['books:ai-policy', 'books:reset', 'books:archive']));
    for (const [entry, message] of [
      [{ secret, scopes: 'content:read' }, 'scopes'],
      [{ secret, scopes: ['content:everything'] }, 'scopes'],
      [{ secret, books: [0] }, 'books'],
      [{ secret, books: ['12'] }, 'books'],
      [{ secret, books: 12 }, 'books'],
    ] as const) {
      expect(() => hermesAgentCredentials({ HERMES_AGENT_CREDENTIALS: JSON.stringify({ a: entry }) })).toThrow(message);
    }
  });
});
