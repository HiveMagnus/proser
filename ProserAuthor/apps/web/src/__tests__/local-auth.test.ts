import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  attachTrustedAuthSource,
  trustedProxyHopCount,
  trustedProxyPeerAllowed,
} from '../../trusted-auth-source.js';

import {
  LOCAL_AUTH_ACCOUNT_DELAY_MS,
  clearLocalAuthFailures,
  constantTimeLocalCredentialsMatch,
  decideLocalSignIn,
  localAuthAccount,
  localAuthAccountDelayMs,
  localAuthFailureAllowed,
  localAuthFailureTableSizeForTests,
  localAuthSource,
  localCredentialsMatch,
  parseLocalPasswordHash,
  recordLocalAuthFailure,
  resetLocalAuthFailuresForTests,
} from '@/lib/local-auth';

describe('local authentication hardening', () => {
  beforeEach(() => resetLocalAuthFailuresForTests());

  it('requires both credential comparisons to match', () => {
    expect(constantTimeLocalCredentialsMatch('author', 'author', 'secret', 'secret')).toBe(true);
    expect(constantTimeLocalCredentialsMatch('intruder', 'author', 'secret', 'secret')).toBe(false);
    expect(constantTimeLocalCredentialsMatch('author', 'author', 'wrong', 'secret')).toBe(false);
  });

  it('accepts a hashed password and keeps the plain one working', async () => {
    const script = path.resolve(__dirname, '../../../../../scripts/hash-local-password.mjs');
    const printed = execFileSync(process.execPath, [script], {
      input: 'fixture pass-phrase\n',
      encoding: 'utf8',
    }).trim();
    expect(printed).toMatch(/^scrypt:32768:8:1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    expect(printed).not.toContain('$');
    const passwordHash = parseLocalPasswordHash(printed);
    expect(passwordHash).not.toBeNull();

    const hashed = { username: 'author', password: '', passwordHash };
    expect(
      await localCredentialsMatch({ username: 'author', password: 'fixture pass-phrase' }, hashed),
    ).toBe(true);
    expect(
      await localCredentialsMatch({ username: 'author', password: 'fixture pass-phrasE' }, hashed),
    ).toBe(false);
    expect(
      await localCredentialsMatch(
        { username: 'intruder', password: 'fixture pass-phrase' },
        hashed,
      ),
    ).toBe(false);
    expect(await localCredentialsMatch({ username: 'author', password: '' }, hashed)).toBe(false);
    // With a hash configured, a plain password left in the environment is not accepted.
    expect(
      await localCredentialsMatch(
        { username: 'author', password: 'old-plain-value' },
        { username: 'author', password: 'old-plain-value', passwordHash },
      ),
    ).toBe(false);

    // Installations with only the plain password sign in exactly as before.
    const plain = { username: 'author', password: 'existing-plain-password', passwordHash: null };
    expect(
      await localCredentialsMatch(
        { username: 'author', password: 'existing-plain-password' },
        plain,
      ),
    ).toBe(true);
    expect(await localCredentialsMatch({ username: 'author', password: 'wrong' }, plain)).toBe(
      false,
    );
  });

  it('refuses malformed hashes and cost settings outside the accepted range', () => {
    const salt = 'c2FsdC1maXh0dXJlLXZhbHVl';
    const hash = 'aGFzaC1maXh0dXJlLXZhbHVlLWhhc2gtZml4dHVyZS12YWx1ZQ';
    expect(parseLocalPasswordHash(`scrypt:32768:8:1:${salt}:${hash}`)).not.toBeNull();
    for (const value of [
      '',
      'plain-password',
      `scrypt:1024:8:1:${salt}:${hash}`,
      `scrypt:33000:8:1:${salt}:${hash}`,
      `scrypt:2097152:8:1:${salt}:${hash}`,
      `scrypt:32768:1:1:${salt}:${hash}`,
      `scrypt:32768:8:9:${salt}:${hash}`,
      `scrypt:32768:8:1:${salt}:short`,
      `bcrypt:32768:8:1:${salt}:${hash}`,
    ]) {
      expect(parseLocalPasswordHash(value)).toBeNull();
    }
  });

  it('uses only the server-reconstructed socket source and ignores spoofable forwarding headers', () => {
    const request = new Request('https://proser.example/auth', {
      headers: {
        'x-proser-auth-source': '192.0.2.12',
        'x-forwarded-for': '192.0.2.10, 10.0.0.2',
        'x-real-ip': '198.51.100.22',
      },
    });
    const source = localAuthSource(request);
    expect(source).not.toContain('192.0.2.10');
    expect(source).toBe(
      localAuthSource(
        new Request('https://proser.example/auth', {
          headers: {
            'x-proser-auth-source': '192.0.2.12',
            'x-forwarded-for': '203.0.113.99',
          },
        }),
      ),
    );
  });

  it('overwrites client source headers from the socket unless proxy hops are explicit', () => {
    const direct = {
      socket: { remoteAddress: '192.0.2.12' },
      headers: {
        'x-proser-auth-source': 'spoofed-private-header',
        'x-forwarded-for': '192.0.2.10',
      },
    };
    attachTrustedAuthSource(direct, '0');
    expect(direct.headers['x-proser-auth-source']).toBe('192.0.2.12');

    const proxied = {
      socket: { remoteAddress: '10.0.0.3' },
      headers: {
        'x-forwarded-for': '192.0.2.10, 10.0.0.2',
        'x-proser-auth-source': '',
      },
    };
    expect(attachTrustedAuthSource(proxied, '2', '10.0.0.0/24')).toBe(true);
    expect(proxied.headers['x-proser-auth-source']).toBe('192.0.2.10');
    expect(trustedProxyHopCount('999')).toBe(5);
    expect(trustedProxyHopCount('-3')).toBe(0);
  });

  it('ignores forwarding data from unapproved direct peers', () => {
    const direct = {
      socket: { remoteAddress: '198.51.100.40' },
      headers: {
        'x-forwarded-for': '192.0.2.10, 10.0.0.2',
        'x-proser-auth-source': '',
      },
    };
    expect(attachTrustedAuthSource(direct, '2', '10.0.0.0/24')).toBe(true);
    expect(direct.headers['x-proser-auth-source']).toBe('198.51.100.40');
    expect(trustedProxyPeerAllowed('::ffff:10.0.0.3', '10.0.0.0/24')).toBe(true);
    expect(trustedProxyPeerAllowed('10.0.0.3', 'not-a-cidr')).toBe(false);
  });

  it('rejects malformed forwarding chains from approved proxy peers', () => {
    const malformed = {
      socket: { remoteAddress: '10.0.0.3' },
      headers: {
        'x-forwarded-for': 'attacker-chosen, 10.0.0.2',
        'x-proser-auth-source': '',
      },
    };
    expect(attachTrustedAuthSource(malformed, '2', '10.0.0.0/24')).toBe(false);
    expect(malformed.headers['x-proser-auth-source']).toBe('10.0.0.3');

    const tooShort = {
      socket: { remoteAddress: '10.0.0.3' },
      headers: { 'x-forwarded-for': '192.0.2.10' },
    };
    expect(attachTrustedAuthSource(tooShort, '2', '10.0.0.0/24')).toBe(false);
  });

  it('keeps the failure table bounded when one blocked source cycles usernames', () => {
    const source = localAuthSource(
      new Request('https://proser.example/auth', {
        headers: { 'x-proser-auth-source': '192.0.2.44' },
      }),
    );
    for (let attempt = 0; attempt < 12_000; attempt += 1) {
      const account = localAuthAccount(`guess-${attempt}`);
      localAuthFailureAllowed(source, account, 1_000);
      recordLocalAuthFailure(source, account, 1_000);
    }
    expect(localAuthFailureTableSizeForTests()).toBeLessThanOrEqual(10_000);
  });

  const sourceAt = (address: string) =>
    localAuthSource(
      new Request('https://proser.example/auth', {
        headers: { 'x-proser-auth-source': address },
      }),
    );

  it('refuses an address after its own failures, on that account and on any other', () => {
    const source = sourceAt('192.0.2.12');
    const account = localAuthAccount('author');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(localAuthFailureAllowed(source, account, 1_000)).toBe(true);
      recordLocalAuthFailure(source, account, 1_000);
    }
    expect(localAuthFailureAllowed(source, account, 1_000)).toBe(false);
    expect(localAuthFailureAllowed(source, localAuthAccount('different'), 1_000)).toBe(false);
    expect(localAuthFailureAllowed(source, account, 61_001)).toBe(true);
  });

  it('never refuses the account at another address because of failures elsewhere', () => {
    const account = localAuthAccount('author');
    for (const address of ['192.0.2.31', '192.0.2.32', '192.0.2.33', '192.0.2.34']) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        recordLocalAuthFailure(sourceAt(address), account, 1_000);
      }
    }
    expect(localAuthFailureAllowed(sourceAt('192.0.2.31'), account, 1_000)).toBe(false);
    expect(localAuthFailureAllowed(sourceAt('192.0.2.13'), account, 1_000)).toBe(true);
  });

  it('lets the correct password in while other addresses keep failing, after a bounded delay', async () => {
    const account = localAuthAccount('author');
    const holder = sourceAt('192.0.2.50');
    const waits: number[] = [];
    const sleep = async (milliseconds: number) => {
      waits.push(milliseconds);
    };
    expect(
      await decideLocalSignIn({ source: holder, account, matches: true }, { now: 1_000, sleep }),
    ).toBe(true);
    expect(waits).toEqual([]);

    // Twenty wrong passwords for the same account from four other addresses.
    for (const address of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4']) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect(
          await decideLocalSignIn(
            { source: sourceAt(address), account, matches: false },
            { now: 2_000, sleep },
          ),
        ).toBe(false);
      }
    }
    waits.length = 0;
    expect(localAuthAccountDelayMs(account, 2_000)).toBe(LOCAL_AUTH_ACCOUNT_DELAY_MS);
    expect(
      await decideLocalSignIn({ source: holder, account, matches: true }, { now: 2_000, sleep }),
    ).toBe(true);
    expect(waits).toEqual([LOCAL_AUTH_ACCOUNT_DELAY_MS]);
    expect(LOCAL_AUTH_ACCOUNT_DELAY_MS).toBeLessThanOrEqual(5_000);
    // The delay ends once the account's failures have refilled.
    expect(localAuthAccountDelayMs(account, 63_000)).toBe(0);
  });

  it('counts failed attempts only, and still refuses an address that used up its own', async () => {
    const account = localAuthAccount('author');
    const source = sourceAt('192.0.2.60');
    const sleep = async () => {};
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect(
        await decideLocalSignIn({ source, account, matches: true }, { now: 1_000, sleep }),
      ).toBe(true);
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(
        await decideLocalSignIn({ source, account, matches: false }, { now: 1_000, sleep }),
      ).toBe(false);
    }
    // This address is now refused even with the correct password, until it refills.
    expect(await decideLocalSignIn({ source, account, matches: true }, { now: 1_000, sleep })).toBe(
      false,
    );
    expect(
      await decideLocalSignIn({ source, account, matches: true }, { now: 13_000, sleep }),
    ).toBe(true);
  });

  it('refills one failed attempt at a time and clears both keys after a success', () => {
    const source = localAuthSource(
      new Request('https://proser.example/auth', {
        headers: { 'x-proser-auth-source': '192.0.2.20' },
      }),
    );
    const account = localAuthAccount('author');
    for (let attempt = 0; attempt < 5; attempt += 1) recordLocalAuthFailure(source, account, 1_000);
    expect(localAuthFailureAllowed(source, account, 12_999)).toBe(false);
    // Five attempts per minute: one more every 12 seconds.
    expect(localAuthFailureAllowed(source, account, 13_000)).toBe(true);
    recordLocalAuthFailure(source, account, 13_000);
    expect(localAuthFailureAllowed(source, account, 13_000)).toBe(false);
    clearLocalAuthFailures(source, account);
    expect(localAuthFailureAllowed(source, account, 13_000)).toBe(true);
  });

  it('keeps a blocked source blocked while it cycles usernames past the table bound', () => {
    const source = localAuthSource(
      new Request('https://proser.example/auth', {
        headers: { 'x-proser-auth-source': '192.0.2.45' },
      }),
    );
    for (let attempt = 0; attempt < 12_000; attempt += 1) {
      recordLocalAuthFailure(source, localAuthAccount(`guess-${attempt}`), 1_000);
    }
    expect(localAuthFailureAllowed(source, localAuthAccount('fresh'), 1_000)).toBe(false);
  });

  it('groups IPv6 sources by /64 and keeps IPv4 sources apart', () => {
    const sourceOf = (address: string) =>
      localAuthSource(
        new Request('https://proser.example/auth', {
          headers: { 'x-proser-auth-source': address },
        }),
      );
    expect(sourceOf('2001:db8:1:2::1')).toBe(sourceOf('2001:db8:1:2:ffff::9'));
    expect(sourceOf('2001:db8:1:2::1')).not.toBe(sourceOf('2001:db8:1:3::1'));
    expect(sourceOf('192.0.2.1')).not.toBe(sourceOf('192.0.2.2'));
  });

  it('counts exactly the configured hops, so client-written entries further left are never used', () => {
    const proxied = (forwardedFor: string, remoteAddress = '10.0.0.3') => ({
      socket: { remoteAddress },
      headers: { 'x-forwarded-for': forwardedFor, 'x-proser-auth-source': '' } as Record<
        string,
        string
      >,
    });
    const forged = proxied('203.0.113.99, 192.0.2.10');
    expect(attachTrustedAuthSource(forged, '1', '10.0.0.0/24')).toBe(true);
    expect(forged.headers['x-proser-auth-source']).toBe('192.0.2.10');

    // A hop inside the allowlist is still one of the counted hops, not skipped.
    const inRange = proxied('192.0.2.10, 10.0.0.2');
    expect(attachTrustedAuthSource(inRange, '1', '10.0.0.0/24')).toBe(true);
    expect(inRange.headers['x-proser-auth-source']).toBe('10.0.0.2');

    const mapped = proxied('::ffff:192.0.2.10', '::ffff:10.0.0.3');
    expect(attachTrustedAuthSource(mapped, '1', '10.0.0.0/24')).toBe(true);
    expect(mapped.headers['x-proser-auth-source']).toBe('192.0.2.10');

    // Garbage the client wrote left of the counted hops is ignored, not refused.
    const garbageLeft = proxied('garbage, 192.0.2.10, 10.0.0.2');
    expect(attachTrustedAuthSource(garbageLeft, '2', '10.0.0.0/24')).toBe(true);
    expect(garbageLeft.headers['x-proser-auth-source']).toBe('192.0.2.10');

    // A counted hop that is not an address, or no chain at all, is refused (400).
    const garbageCounted = proxied('192.0.2.10, garbage, 10.0.0.2');
    expect(attachTrustedAuthSource(garbageCounted, '2', '10.0.0.0/24')).toBe(false);
    expect(garbageCounted.headers['x-proser-auth-source']).toBe('10.0.0.3');
    expect(attachTrustedAuthSource(proxied('192.0.2.10, '), '1', '10.0.0.0/24')).toBe(false);
    expect(attachTrustedAuthSource(proxied(' '), '1', '10.0.0.0/24')).toBe(false);
    const noHeader = {
      socket: { remoteAddress: '10.0.0.3' },
      headers: {} as Record<string, string>,
    };
    expect(attachTrustedAuthSource(noHeader, '1', '10.0.0.0/24')).toBe(false);
    expect(noHeader.headers['x-proser-auth-source']).toBe('10.0.0.3');

    // No socket address: the source is 'unknown', whatever the header says.
    const noPeer = {
      socket: {},
      headers: { 'x-forwarded-for': '192.0.2.10' } as Record<string, string>,
    };
    expect(attachTrustedAuthSource(noPeer, '1', '0.0.0.0/0')).toBe(true);
    expect(noPeer.headers['x-proser-auth-source']).toBe('unknown');

    expect(attachTrustedAuthSource(proxied('192.0.2.10'), '1', '')).toBe(true);
  });

  it('accepts IPv6 and named ranges in the peer allowlist and trusts nothing for an invalid list', () => {
    expect(trustedProxyPeerAllowed('::1', '127.0.0.1, ::1')).toBe(true);
    expect(trustedProxyPeerAllowed('fd00::5', 'fc00::/7')).toBe(true);
    expect(trustedProxyPeerAllowed('172.18.0.1', 'private')).toBe(true);
    expect(trustedProxyPeerAllowed('172.18.0.1', 'private, 10.0.0.0/33')).toBe(false);
    expect(trustedProxyPeerAllowed('172.18.0.1', '172.18.0.0/16/1')).toBe(false);
    expect(trustedProxyPeerAllowed('not-an-address', '0.0.0.0/0')).toBe(false);
  });
});
