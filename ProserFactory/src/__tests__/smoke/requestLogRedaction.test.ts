import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pinoHttp from 'pino-http';
import { prepareOwnerOnlyLogFile, pruneDatedLogFiles, retentionHours, withDateSuffix } from '@/lib/logger/logFiles';
import { CREDENTIAL_HEADERS, REDACTED, isCredentialHeader, redactCredentialHeaders, requestLogSerializers } from '@/lib/logger/requestRedaction';

const FIXTURE_BEARER = 'Bearer fixture-author-token-value';
const FIXTURE_INTERNAL = 'fixture-internal-secret-value';
const FIXTURE_METRICS = 'fixture-metrics-token-value';
const FIXTURE_COOKIE = 'session=fixture-cookie-value';
const FIXTURE_UPSTREAM = 'fixture-upstream-token-value';

type LoggerModule = typeof import('@/lib/logger');

describe('request log redaction', () => {
  let directory: string;
  const savedEnvironment = { ...process.env };

  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'proser-log-test-')); });
  afterEach(() => {
    process.env = { ...savedEnvironment };
    fs.rmSync(directory, { recursive: true, force: true });
  });

  /** Load the real logger against a private directory, as a running service would. */
  async function loadLogger(): Promise<LoggerModule> {
    process.env.NODE_ENV = 'production';
    process.env.PROSER_LOG_DIR = directory;
    process.env.LOG_LEVEL = 'info';
    let loaded!: LoggerModule;
    await jest.isolateModulesAsync(async () => { loaded = await import('@/lib/logger'); });
    await loaded.waitForLoggerDestinations();
    return loaded;
  }

  /** The application log once an asynchronous write containing the marker has landed. */
  async function writtenLog(marker: string): Promise<string> {
    const file = path.join(directory, withDateSuffix('backend.log'));
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const written = fs.readFileSync(file, 'utf8');
      if (written.includes(marker)) return written;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return fs.readFileSync(file, 'utf8');
  }

  it('lists the credential headers this API defines', () => {
    expect(CREDENTIAL_HEADERS).toEqual(expect.arrayContaining(['authorization', 'cookie', 'x-internal-secret', 'x-metrics-token']));
    for (const name of ['Authorization', 'Cookie', 'X-Internal-Secret', 'X-Metrics-Token', 'Proxy-Authorization', 'Set-Cookie', 'X-Upstream-Token', 'X-Shared-Secret']) {
      expect(isCredentialHeader(name)).toBe(true);
    }
    for (const name of ['idempotency-key', 'content-type', 'x-nova-request', 'user-agent', 'x-forwarded-for']) {
      expect(isCredentialHeader(name)).toBe(false);
    }
    expect(redactCredentialHeaders({ authorization: FIXTURE_BEARER, 'idempotency-key': 'k-1' })).toEqual({ authorization: REDACTED, 'idempotency-key': 'k-1' });
  });

  it('keeps bearer tokens and static secrets out of the completed-request log line', async () => {
    const { default: logger } = await loadLogger();
    const middleware = pinoHttp({ logger, serializers: requestLogSerializers });
    const request = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: '/api/books',
      headers: {
        authorization: FIXTURE_BEARER,
        cookie: FIXTURE_COOKIE,
        'x-internal-secret': FIXTURE_INTERNAL,
        'x-metrics-token': FIXTURE_METRICS,
        'x-upstream-token': FIXTURE_UPSTREAM,
        'idempotency-key': 'fixture-idempotency-key',
      },
      socket: { remoteAddress: '192.0.2.10', remotePort: 40000 },
    }) as unknown as IncomingMessage;
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      writableEnded: true,
      getHeaders: () => ({ 'set-cookie': FIXTURE_COOKIE, 'content-type': 'application/json' }),
    }) as unknown as ServerResponse;
    middleware(request, response);
    response.emit('finish');
    const written = await writtenLog('request completed');
    expect(written).toContain('request completed');
    for (const secret of [FIXTURE_BEARER, FIXTURE_INTERNAL, FIXTURE_METRICS, FIXTURE_COOKIE, FIXTURE_UPSTREAM]) {
      expect(written).not.toContain(secret);
    }
    const line = JSON.parse(written.trim().split('\n').pop()!) as { req: { headers: Record<string, string>; url: string }; res: { headers: Record<string, string> } };
    expect(line.req.url).toBe('/api/books');
    expect(line.req.headers.authorization).toBe(REDACTED);
    expect(line.req.headers['x-internal-secret']).toBe(REDACTED);
    expect(line.req.headers['x-metrics-token']).toBe(REDACTED);
    expect(line.req.headers.cookie).toBe(REDACTED);
    expect(line.req.headers['idempotency-key']).toBe('fixture-idempotency-key');
    expect(line.res.headers['set-cookie']).toBe(REDACTED);
  });

  it('redacts credential headers from any log call that passes a request or header map', async () => {
    const { default: logger } = await loadLogger();
    logger.info({ req: { headers: { authorization: FIXTURE_BEARER } }, headers: { 'x-internal-secret': FIXTURE_INTERNAL } }, 'direct');
    const written = await writtenLog('direct');
    expect(written).toContain('direct');
    expect(written).not.toContain(FIXTURE_BEARER);
    expect(written).not.toContain(FIXTURE_INTERNAL);
  });

  it('creates the application and prompt logs readable by their owner only', async () => {
    const stale = path.join(directory, withDateSuffix('backend.log'));
    fs.writeFileSync(stale, '', { mode: 0o644 });
    fs.chmodSync(stale, 0o644);
    await loadLogger();
    for (const name of ['backend.log', 'prompts.log']) {
      expect(fs.statSync(path.join(directory, withDateSuffix(name))).mode & 0o777).toBe(0o600);
    }
  });

  it('removes application logs older than the retention window at startup', async () => {
    const old = path.join(directory, 'backend-20200101.log');
    const recent = path.join(directory, 'backend-20200102.log');
    const unrelated = path.join(directory, 'backend-notes.log');
    for (const file of [old, recent, unrelated]) fs.writeFileSync(file, 'x');
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(old, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(unrelated, tenDaysAgo, tenDaysAgo);
    await loadLogger();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(fs.existsSync(path.join(directory, withDateSuffix('backend.log')))).toBe(true);
  });

  it('honours the configured retention and never removes the file in use', () => {
    const current = 'backend-20200103.log';
    for (const name of [current, 'backend-20200101.log', 'prompts-20200101.log']) fs.writeFileSync(path.join(directory, name), 'x');
    const now = Date.now() + 48 * 60 * 60 * 1000;
    expect(pruneDatedLogFiles(directory, 'backend.log', 72, current, now)).toEqual([]);
    expect(pruneDatedLogFiles(directory, 'backend.log', 24, current, now)).toEqual(['backend-20200101.log']);
    expect(fs.readdirSync(directory).sort()).toEqual([current, 'prompts-20200101.log']);
    expect(retentionHours(undefined, 168)).toBe(168);
    expect(retentionHours('12', 168)).toBe(12);
    expect(retentionHours('0', 168)).toBe(168);
    expect(retentionHours('not-a-number', 24)).toBe(24);
  });

  it('tightens a log file that already exists with wider permissions', () => {
    const file = path.join(directory, 'backend-20200101.log');
    fs.writeFileSync(file, 'kept');
    fs.chmodSync(file, 0o644);
    prepareOwnerOnlyLogFile(file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toBe('kept');
  });
});
