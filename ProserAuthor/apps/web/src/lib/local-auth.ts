import { createHash, timingSafeEqual } from 'node:crypto';

import { addressKey, createRateLimiter } from '@hivemagnus/hive-common/rate-limit';

const FAILURE_LIMIT = 5;
const FAILURE_WINDOW_MS = 60_000;
const MAX_SOURCES = 10_000;

/** Added to each attempt on an account whose failures, from any address, have used up its allowance. */
export const LOCAL_AUTH_ACCOUNT_DELAY_MS = 1_500;

// Callers pass the time explicitly (tests); the limiter reads it through this clock.
let clock = Date.now();
/**
 * Failed sign-ins, as token buckets of FAILURE_LIMIT that refill over
 * FAILURE_WINDOW_MS. Only failures spend from them. Three keys are kept:
 *
 * - the client address, and the (address, account) pair: an attempt from an
 *   address is refused while either is used up;
 * - the account across all addresses: it never refuses anyone. While it is
 *   used up every attempt on that account waits LOCAL_AUTH_ACCOUNT_DELAY_MS, so
 *   guessing from many addresses is slowed and the account holder still signs
 *   in with the correct password.
 *
 * At most MAX_SOURCES keys are held, and a key that keeps being refused is the
 * last one dropped.
 */
const failures = createRateLimiter({
  limit: FAILURE_LIMIT,
  windowMs: FAILURE_WINDOW_MS,
  maxKeys: MAX_SOURCES,
  now: () => clock,
});

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function constantTimeLocalCredentialsMatch(
  suppliedUsername: string,
  expectedUsername: string,
  suppliedPassword: string,
  expectedPassword: string,
): boolean {
  const usernameMatches = timingSafeEqual(digest(suppliedUsername), digest(expectedUsername));
  const passwordMatches = timingSafeEqual(digest(suppliedPassword), digest(expectedPassword));
  return usernameMatches && passwordMatches;
}

export function localAuthSource(request: Request): string {
  // IPv6 sources are grouped by /64, so one host cannot rotate addresses within its prefix.
  const source = addressKey(
    request.headers.get('x-proser-auth-source') || 'unresolved-socket-peer',
  );
  return createHash('sha256').update(source).digest('hex').slice(0, 24);
}

export function localAuthAccount(username: string): string {
  return createHash('sha256').update(username).digest('hex').slice(0, 24);
}

export function localAuthFailureTableSizeForTests(): number {
  return failures.size;
}

/** False while this address, or this address on this account, has used up its failed attempts. */
export function localAuthFailureAllowed(
  source: string,
  account: string,
  now = Date.now(),
): boolean {
  clock = now;
  return (
    failures.peek(`source:${source}`).remaining >= 1 &&
    failures.peek(`pair:${source}:${account}`).remaining >= 1
  );
}

/** How long an attempt on this account waits: zero unless its failures across all addresses are used up. */
export function localAuthAccountDelayMs(account: string, now = Date.now()): number {
  clock = now;
  return failures.peek(`account:${account}`).remaining >= 1 ? 0 : LOCAL_AUTH_ACCOUNT_DELAY_MS;
}

export function recordLocalAuthFailure(source: string, account: string, now = Date.now()): void {
  clock = now;
  failures.consume(`source:${source}`);
  failures.consume(`pair:${source}:${account}`);
  failures.consume(`account:${account}`);
}

/** After a successful sign-in. The account-wide count is left to refill with time. */
export function clearLocalAuthFailures(source: string, account: string): void {
  failures.reset(`source:${source}`);
  failures.reset(`pair:${source}:${account}`);
}

/**
 * Decide one local sign-in attempt. `matches` is the constant-time credential
 * comparison, made by the caller for every attempt. Failures from other
 * addresses can delay the attempt but never refuse a correct password; only
 * this address's own failures do that, until they refill.
 */
export async function decideLocalSignIn(
  attempt: { source: string; account: string; matches: boolean },
  options: { now?: number; sleep?: (milliseconds: number) => Promise<void> } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now();
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const delay = localAuthAccountDelayMs(attempt.account, now);
  if (delay > 0) await sleep(delay);
  const allowed = localAuthFailureAllowed(attempt.source, attempt.account, now);
  if (!attempt.matches) {
    recordLocalAuthFailure(attempt.source, attempt.account, now);
    return false;
  }
  if (!allowed) return false;
  clearLocalAuthFailures(attempt.source, attempt.account);
  return true;
}

export function resetLocalAuthFailuresForTests(): void {
  failures.clear();
}
