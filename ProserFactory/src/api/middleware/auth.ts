import {configuredReleaseCanary} from '@/operations/releaseCanary';
import {releaseRequestKind,admitReleaseMutation,withReleaseAdmission,withReleaseCanaryAdmission} from '@/operations/releaseAdmission';
import fs from 'node:fs';
import { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AuthenticatedRequest } from '../types';
import { respondError, ErrorCodes } from '../utils/response';
import logger from '../../lib/logger';
import jwt from 'jsonwebtoken';
import { authenticateServicePrincipal } from './servicePrincipal';
import { databaseService } from '../../lib/database';
import { NovaGrantError } from './novaGrant';
import { withDocumentMutationContext } from '@/services/documentMutationContext';
import { refuseAiRequestForDisabledBook } from '@/lib/ai/bookAiPolicy';
import { beginSharedResourceMutation, SharedResourceError } from '../../services/sharedResourceService';
import { AgentAuthorityError, DEFAULT_AGENT_SCOPES, enforceAgentAuthority, isAgentScope, type AgentAuthority, type AgentScope } from './agentAuthority';

/** Constant-time secret comparison to avoid leaking length or content via timing. */
function secretsMatch(supplied: string, expected: string): boolean {
  const suppliedDigest = createHash('sha256').update(supplied).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}

function backendAuthSecret(): string {
  return process.env.FACTORY_AUTH_SECRET || '';
}

function legacyBackendAuthSecret(): string {
  if (process.env.ALLOW_LEGACY_AUTH_SECRETS !== 'true') return '';
  return process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET || '';
}

function hermesAgentAuthSecret(): string {
  return process.env.HERMES_AGENT_AUTH_SECRET || '';
}

export interface HermesAgentCredential {
  secret: string;
  /** Owners this agent may act for. Null defers to HERMES_AGENT_ALLOWED_OWNER_GITHUB_IDS. */
  owners: Set<string> | null;
  /** What this agent may do. Null means the default agent scopes. */
  scopes: ReadonlySet<AgentScope> | null;
  /** Book IDs this agent is limited to. Null means every book of the account it acts for. */
  books: ReadonlySet<number> | null;
}

const MINIMUM_AGENT_SECRET_LENGTH = 32;
let cachedAgentCredentials: { source: string; credentials: Map<string, HermesAgentCredential> } | null = null;

/**
 * Per-agent Hermes signing secrets. With one shared secret, any host holding it
 * can mint a token for every permitted agent identity. An identity listed here
 * is accepted only when its token is signed with its own secret, so a
 * compromised host can be revoked alone and cannot impersonate another.
 *
 * HERMES_AGENT_CREDENTIALS holds a JSON object, or HERMES_AGENT_CREDENTIALS_FILE
 * names a file that does: {"service:agent-a": "<secret>",
 * "service:agent-b": {"secret": "<secret>", "owners": ["iam:author"],
 * "scopes": ["content:read"], "books": [12]}}. `scopes` and `books` are
 * optional and narrow what the agent may do and which books it may use.
 * A malformed value throws: falling back to the shared secret would silently
 * widen what each host can do.
 */
export function hermesAgentCredentials(environment: NodeJS.ProcessEnv = process.env): Map<string, HermesAgentCredential> {
  const file = environment.HERMES_AGENT_CREDENTIALS_FILE?.trim();
  const raw = file ? fs.readFileSync(file, 'utf8') : environment.HERMES_AGENT_CREDENTIALS?.trim() || '';
  if (cachedAgentCredentials?.source === raw) return cachedAgentCredentials.credentials;
  const credentials = new Map<string, HermesAgentCredential>();
  if (raw) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('HERMES_AGENT_CREDENTIALS must be a JSON object'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('HERMES_AGENT_CREDENTIALS must be a JSON object');
    const secrets = new Set<string>();
    for (const [identity, value] of Object.entries(parsed)) {
      const entry = typeof value === 'string' ? { secret: value } : value as { secret?: unknown; owners?: unknown; scopes?: unknown; books?: unknown };
      const secret = entry && typeof entry === 'object' ? entry.secret : undefined;
      if (!identity.trim() || identity !== identity.trim()) throw new Error('HERMES_AGENT_CREDENTIALS contains an invalid agent identity');
      if (typeof secret !== 'string' || secret.length < MINIMUM_AGENT_SECRET_LENGTH) throw new Error(`HERMES_AGENT_CREDENTIALS secret for ${identity} must be at least ${MINIMUM_AGENT_SECRET_LENGTH} characters`);
      if (secrets.has(secret) || secret === (environment.HERMES_AGENT_AUTH_SECRET || '')) throw new Error(`HERMES_AGENT_CREDENTIALS secret for ${identity} must be unique to that agent`);
      secrets.add(secret);
      const owners = entry.owners;
      if (owners !== undefined && (!Array.isArray(owners) || owners.some((owner) => typeof owner !== 'string' || !owner.trim()))) throw new Error(`HERMES_AGENT_CREDENTIALS owners for ${identity} must be a list of identities`);
      const scopes = entry.scopes;
      if (scopes !== undefined && (!Array.isArray(scopes) || scopes.some((scope) => !isAgentScope(scope)))) throw new Error(`HERMES_AGENT_CREDENTIALS scopes for ${identity} must be a list of known scopes`);
      const books = entry.books;
      if (books !== undefined && (!Array.isArray(books) || books.some((book) => !Number.isSafeInteger(book) || (book as number) < 1))) throw new Error(`HERMES_AGENT_CREDENTIALS books for ${identity} must be a list of book IDs`);
      credentials.set(identity, {
        secret,
        owners: owners === undefined ? null : new Set((owners as string[]).map((owner) => owner.trim())),
        scopes: scopes === undefined ? null : new Set(scopes as AgentScope[]),
        books: books === undefined ? null : new Set(books as number[]),
      });
    }
  }
  cachedAgentCredentials = { source: raw, credentials };
  return credentials;
}

function hermesAgentGithubId(): string {
  return process.env.HERMES_AGENT_GITHUB_ID || 'service:hermes-agent';
}

function hermesAgentGithubIds(): Set<string> {
  const ids = new Set<string>();
  ids.add(hermesAgentGithubId());

  const configured = [
    process.env.HERMES_AGENT_ALLOWED_GITHUB_IDS,
    process.env.HERMES_AGENT_GITHUB_IDS,
  ];

  for (const value of configured) {
    for (const id of String(value || '').split(',')) {
      const trimmed = id.trim();
      if (trimmed) ids.add(trimmed);
    }
  }

  return ids;
}

function hermesAgentIssuer(): string {
  return process.env.HERMES_AGENT_ISSUER || 'hermes-agent';
}

function hermesAgentAudience(): string {
  return process.env.HERMES_AGENT_AUDIENCE || 'proser-factory';
}

// Cache recently resolved token identities to avoid a DB round-trip on every request.
// Entries expire after 5 minutes so deleted users are detected within that window.
const _verifiedUsers = new Map<string, { userId: number; verifiedAt: number; githubId?: string }>();
const VERIFY_CACHE_TTL_MS = 5 * 60 * 1000;

interface BackendTokenPayload {
  sub?: string | number;       // user database ID, or a service identity for agent tokens
  githubId?: string;
  username?: string;
  email?: string;
  avatarUrl?: string;
  iss?: string;
  aud?: string | string[];
  iat?: number;
  exp?: number;
  ownerGithubId?: string;
  /** Oathweave's stable user ID (the OIDC `sub`) when the session signed in through Oathweave OIDC. */
  oathweaveSubject?: string;
  /** Seconds since the epoch at which the browser session was signed in. */
  sessionIssuedAt?: number;
}

type TokenSource = 'author' | 'legacy' | 'hermes';
const tokenSources = new WeakMap<BackendTokenPayload, TokenSource>();
function fromSource(payload: BackendTokenPayload, source: TokenSource): BackendTokenPayload {
  tokenSources.set(payload, source);
  return payload;
}

function allowedHermesOwnerGithubIds(): Set<string> {
  return new Set(
    String(process.env.HERMES_AGENT_ALLOWED_OWNER_GITHUB_IDS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  );
}

/** What the agent credential behind a verified Hermes token may do. */
const agentAuthorities = new WeakMap<BackendTokenPayload, AgentAuthority>();

let warnedLegacyBackendSecret = false;

interface ResolvedTokenIdentity {
  sub: string;
  jwtUserId: number | null;
  githubId: string;
  username: string;
  email?: string;
  avatarUrl?: string;
  /** Only from Author-signed tokens: agent and legacy tokens cannot claim an Oathweave account. */
  oathweaveSubject?: string;
}

function normalizeIdentityHandle(value: string | undefined | null): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  const atIndex = raw.indexOf('@');
  return atIndex > 0 ? raw.slice(0, atIndex) : raw;
}

function parseJwtUserId(value: unknown): number | null {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function resolveTokenIdentity(payload: BackendTokenPayload): ResolvedTokenIdentity {
  const sub = String(payload.sub ?? '').trim();
  const jwtUserId = parseJwtUserId(sub);
  const githubId = String(payload.githubId || (jwtUserId === null ? sub : '') || '').trim();
  const username = String(payload.username || githubId || 'Unknown').trim() || 'Unknown';

  const subject = typeof payload.oathweaveSubject === 'string' ? payload.oathweaveSubject.trim() : '';
  const oathweaveSubject = tokenSources.get(payload) === 'author' && subject && subject.length <= 255 ? subject : undefined;

  return {
    sub,
    jwtUserId,
    githubId,
    username,
    email: payload.email,
    avatarUrl: payload.avatarUrl,
    ...(oathweaveSubject ? { oathweaveSubject } : {}),
  };
}

function verifiedUserCacheKey(identity: ResolvedTokenIdentity): string | null {
  if (identity.oathweaveSubject) return `oathweave:${identity.oathweaveSubject}`;
  if (identity.githubId) return `github:${identity.githubId}`;
  if (identity.jwtUserId !== null) return `id:${identity.jwtUserId}`;
  return null;
}

function cacheVerifiedUser(identity: ResolvedTokenIdentity, userId: number, verifiedAt: number, githubId?: string): void {
  const cacheKey = verifiedUserCacheKey(identity);
  if (cacheKey) _verifiedUsers.set(cacheKey, { userId, verifiedAt, ...(githubId ? { githubId } : {}) });
}

/** The handle of the account an Oathweave subject resolved to, when it differs from the token's. */
const resolvedAccountHandles = new WeakMap<BackendTokenPayload, string>();

/** Extract a JWT from the Authorization header. */
function extractToken(req: Request): string | null {
  const authHeader = req.headers['authorization'];
  if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7);
  return null;
}

/**
 * A signed token without an expiry, or with one far in the future, stays valid
 * for as long as the signing secret does. Every accepted token must expire and
 * must do so within the configured ceiling (24 hours unless overridden).
 */
export function tokenMaxLifetimeSeconds(environment: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(environment.FACTORY_TOKEN_MAX_LIFETIME_SECONDS);
  return Number.isInteger(configured) && configured >= 60 ? configured : 86_400;
}

function requireBoundedExpiry<T extends { exp?: number }>(payload: T): T {
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new jwt.JsonWebTokenError('jwt must carry an exp claim');
  }
  if (payload.exp - Math.floor(Date.now() / 1000) > tokenMaxLifetimeSeconds()) {
    throw new jwt.JsonWebTokenError('jwt lifetime exceeds the permitted maximum');
  }
  return payload;
}

/**
 * Extract and verify a JWT from the Authorization header.
 * Returns the decoded payload or null if no valid token is present.
 */
function verifyBearerToken(req: Request): BackendTokenPayload | null {
  const token = extractToken(req);
  if (!token) return null;

  const primarySecret = backendAuthSecret();
  const legacySecret = legacyBackendAuthSecret();
  const sharedHermesSecret = hermesAgentAuthSecret();
  const agentCredentials = hermesAgentCredentials();
  const hermesSecret = sharedHermesSecret || agentCredentials.size > 0;

  if (!primarySecret && !legacySecret && !hermesSecret) {
    logger.error('FACTORY_AUTH_SECRET is not configured — cannot verify tokens');
    return null;
  }

  if (primarySecret) {
    try {
      return fromSource(requireBoundedExpiry(jwt.verify(token, primarySecret, {
        algorithms: ['HS256'],
        issuer: 'proser-author',
        audience: 'proser-factory',
      }) as BackendTokenPayload), 'author');
    } catch (error) {
      if (!legacySecret && !hermesSecret) throw error;
    }
  }

  if (legacySecret) {
    try {
      const payload = requireBoundedExpiry(jwt.verify(token, legacySecret, { algorithms: ['HS256'] }) as BackendTokenPayload);
      if (!warnedLegacyBackendSecret) {
        warnedLegacyBackendSecret = true;
        logger.error('SECURITY: accepted a token using opt-in legacy NEXTAUTH_SECRET/AUTH_SECRET; migrate callers to FACTORY_AUTH_SECRET with issuer and audience claims');
      }
      return fromSource(payload, 'legacy');
    } catch (error) {
      if (!hermesSecret) throw error;
    }
  }

  // The claimed identity only selects which secret must have signed the token.
  // An identity with its own credential is never accepted under the shared one.
  const claimed = jwt.decode(token);
  const claimedIdentity = claimed && typeof claimed === 'object'
    ? resolveTokenIdentity(claimed as BackendTokenPayload).githubId
    : '';
  const dedicated = agentCredentials.get(claimedIdentity);
  const signingSecret = dedicated ? dedicated.secret : sharedHermesSecret;
  if (!signingSecret) throw new jwt.JsonWebTokenError('Invalid Hermes agent token identity');
  const payload = requireBoundedExpiry(jwt.verify(token, signingSecret, {
    algorithms: ['HS256'],
    issuer: hermesAgentIssuer(),
    audience: hermesAgentAudience(),
  }) as BackendTokenPayload);
  const identity = resolveTokenIdentity(payload);
  if (
    (!dedicated && !hermesAgentGithubIds().has(identity.githubId)) ||
    identity.githubId !== claimedIdentity ||
    identity.sub !== identity.githubId
  ) {
    throw new jwt.JsonWebTokenError('Invalid Hermes agent token identity');
  }
  const allowedOwners = dedicated?.owners ?? allowedHermesOwnerGithubIds();
  if (payload.ownerGithubId && !allowedOwners.has(payload.ownerGithubId)) {
    throw new jwt.JsonWebTokenError('Hermes agent owner delegation is not allowed');
  }
  agentAuthorities.set(payload, { scopes: dedicated?.scopes ?? DEFAULT_AGENT_SCOPES, books: dedicated?.books ?? null });
  return fromSource(payload, 'hermes');
}

/**
 * The identity a bearer token proves, or null when it is missing, malformed,
 * expired or not signed by a trusted secret. Only signature and claim checks
 * run here, so callers such as the global rate limit can use it before routing.
 */
export function verifiedBearerIdentity(req: Request): string | null {
  const token = extractToken(req);
  if (!token || token.startsWith('pnv_')) return null;
  if (!backendAuthSecret() && !legacyBackendAuthSecret() && !hermesAgentAuthSecret() && !process.env.HERMES_AGENT_CREDENTIALS && !process.env.HERMES_AGENT_CREDENTIALS_FILE) return null;
  try {
    const payload = verifyBearerToken(req);
    if (!payload) return null;
    const identity = resolveTokenIdentity(payload);
    return identity.githubId || identity.sub || null;
  } catch {
    return null;
  }
}

/**
 * Populate req.user from a verified token payload.
 */
function setUserFromToken(req: AuthenticatedRequest, payload: BackendTokenPayload, userId: number): void {
  const identity = resolveTokenIdentity(payload);
  req.user = {
    id: userId,
    githubId: resolvedAccountHandles.get(payload) ?? identity.githubId,
    username: identity.username,
    email: identity.email,
    avatarUrl: identity.avatarUrl,
  };
}

export class SessionRevokedError extends Error {
  constructor() { super('Session revoked'); this.name = 'SessionRevokedError'; }
}

// A revocation must take effect at once in the process that recorded it, and
// within this window in any other process serving the same database.
const SESSION_REVOCATION_CACHE_TTL_MS = 30_000;
const sessionRevocations = new Map<number, { revokedBefore: number | null; checkedAt: number }>();

async function sessionsRevokedBefore(userId: number): Promise<number | null> {
  const now = Date.now();
  const cached = sessionRevocations.get(userId);
  if (cached && now - cached.checkedAt < SESSION_REVOCATION_CACHE_TTL_MS) return cached.revokedBefore;
  const row = await databaseService.client.user.findUnique({ where: { id: userId }, select: { sessionsRevokedBefore: true } });
  const revokedBefore = row?.sessionsRevokedBefore?.getTime() ?? null;
  if (sessionRevocations.size > 10_000) sessionRevocations.clear();
  sessionRevocations.set(userId, { revokedBefore, checkedAt: now });
  return revokedBefore;
}

/** Invalidate every browser session of this account signed in before now. */
export async function revokeUserSessions(userId: number): Promise<Date> {
  const revokedBefore = new Date();
  await databaseService.client.$transaction([
    databaseService.client.user.update({ where: { id: userId }, data: { sessionsRevokedBefore: revokedBefore } }),
    databaseService.client.auditLog.create({ data: { userId, entityType: 'user', entityId: userId, action: 'update', metadata: { action: 'sessions-revoke', revokedBefore: revokedBefore.toISOString() } } }),
  ]);
  sessionRevocations.set(userId, { revokedBefore: revokedBefore.getTime(), checkedAt: Date.now() });
  return revokedBefore;
}

export function clearSessionRevocationCacheForTests(): void { sessionRevocations.clear(); }

/**
 * Author-signed tokens carry the sign-in time of the browser session behind
 * them. Once an account has revoked its sessions, a token without that claim or
 * with an earlier one is refused. Agent tokens are not browser sessions.
 */
async function assertSessionNotRevoked(payload: BackendTokenPayload, userId: number): Promise<void> {
  if (tokenSources.get(payload) === 'hermes') return;
  const revokedBefore = await sessionsRevokedBefore(userId);
  if (revokedBefore === null) return;
  const issuedAt = payload.sessionIssuedAt;
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt) || issuedAt * 1000 < revokedBefore) throw new SessionRevokedError();
}

async function setAuthenticatedIdentity(req: AuthenticatedRequest, payload: BackendTokenPayload): Promise<boolean> {
  const actor = resolveTokenIdentity(payload);
  const actorUserId = await ensureUserExists(payload);
  if (actorUserId === null || !Number.isFinite(actorUserId)) return false;
  await assertSessionNotRevoked(payload, actorUserId);
  const agentAuthority = agentAuthorities.get(payload);
  if (agentAuthority) req.agentAuthority = agentAuthority;

  // Acting for another account is an agent ability: only a verified agent
  // token, whose owner claim passed its allowlist, may name an owner.
  if (!payload.ownerGithubId || tokenSources.get(payload) !== 'hermes') {
    setUserFromToken(req, payload, actorUserId);
    return true;
  }

  const owner = await databaseService.client.user.findUnique({ where: { githubId: payload.ownerGithubId } });
  if (!owner) {
    logger.warn({ actorGithubId: actor.githubId, ownerGithubId: payload.ownerGithubId }, 'Hermes delegated owner does not exist');
    return false;
  }
  req.user = {
    id: owner.id,
    githubId: owner.githubId,
    username: owner.username,
    email: owner.email ?? undefined,
    avatarUrl: owner.avatarUrl ?? undefined,
  };
  req.authActor = { githubId: actor.githubId, username: actor.username };
  return true;
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'P2002');
}

/**
 * Resolve an Oathweave OIDC session to its account, keyed on the Oathweave
 * subject. The first OIDC sign-in links the account the former password relay
 * created for the same username (`iam:<username>`), which keeps its handle so
 * existing sessions and agent delegations still reach it. The username must
 * match exactly: Author sends it as Oathweave issued it, so `name@host` never
 * links the account of `name`. A username whose account is
 * already linked to another subject (a renamed or reused Oathweave username) is
 * never handed over: that subject gets an account of its own.
 */
async function ensureOathweaveUser(payload: BackendTokenPayload, identity: ResolvedTokenIdentity, subject: string, attempt = 0): Promise<number | null> {
  const cacheKey = verifiedUserCacheKey(identity)!;
  const now = Date.now();
  const cached = _verifiedUsers.get(cacheKey);
  if (cached && now - cached.verifiedAt < VERIFY_CACHE_TTL_MS) {
    if (cached.githubId) resolvedAccountHandles.set(payload, cached.githubId);
    return cached.userId;
  }
  const resolved = (user: { id: number; githubId: string }): number => {
    resolvedAccountHandles.set(payload, user.githubId);
    cacheVerifiedUser(identity, user.id, now, user.githubId);
    return user.id;
  };

  try {
    const prisma = databaseService.client;
    const bySubject = await prisma.user.findUnique({ where: { oathweaveSubject: subject } });
    if (bySubject) return resolved(bySubject);

    const byHandle = identity.githubId ? await prisma.user.findUnique({ where: { githubId: identity.githubId } }) : null;
    // Only the account whose handle is exactly `iam:<username>` for the
    // username in this token is linked; a near match never is.
    const exactHandle = identity.githubId === `iam:${identity.username.trim().toLowerCase()}`;
    if (byHandle && byHandle.oathweaveSubject === null && exactHandle) {
      // The link and its audit record commit together, for the suite audit export.
      const linked = await prisma.$transaction(async (tx) => {
        const result = await tx.user.updateMany({ where: { id: byHandle.id, oathweaveSubject: null }, data: { oathweaveSubject: subject } });
        if (result.count === 1) await tx.auditLog.create({ data: { userId: byHandle.id, entityType: 'user', entityId: byHandle.id, action: 'update', metadata: { action: 'oathweave-link' } } });
        return result;
      });
      if (linked.count === 1) {
        logger.info({ userId: byHandle.id, githubId: byHandle.githubId }, 'Linked account to its Oathweave subject on first OIDC sign-in');
        return resolved(byHandle);
      }
      // Linked concurrently: resolve again from the stored subject.
      return attempt === 0 ? ensureOathweaveUser(payload, identity, subject, 1) : null;
    }

    const githubId = byHandle || !identity.githubId ? `oathweave:${subject}` : identity.githubId;
    if (byHandle) {
      logger.warn({ existingUserId: byHandle.id, githubId: byHandle.githubId }, 'Oathweave username belongs to an account linked to another subject, or is not an exact match; using a separate account');
    }
    try {
      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            githubId,
            username: identity.username,
            email: identity.email || null,
            avatarUrl: identity.avatarUrl || null,
            oathweaveSubject: subject,
          },
        });
        // A username already linked to another subject gets a separate account; say so in the audit.
        await tx.auditLog.create({ data: { userId: user.id, entityType: 'user', entityId: user.id, action: 'create', metadata: { action: 'oathweave-account-create', separateFromLinkedUsername: Boolean(byHandle) } } });
        return user;
      });
      logger.info({ userId: created.id, githubId }, 'Created account for a new Oathweave OIDC user');
      return resolved(created);
    } catch (error) {
      if (isUniqueConstraintError(error) && attempt === 0) return ensureOathweaveUser(payload, identity, subject, 1);
      throw error;
    }
  } catch (err) {
    logger.error({ err, sub: payload.sub }, 'ensureOathweaveUser check failed');
    return null;
  }
}

/**
 * Ensure the user referenced by the JWT actually exists in the database.
 * After a DB reset the NextAuth session cookie may still carry a valid but
 * stale user ID — this causes FK constraint violations on INSERT.
 *
 * If the user row is missing we upsert by githubId (same as sync-user).
 * The auto-increment ID of the newly created row may differ from the JWT's
 * `sub`, so we return the canonical DB user ID so the caller can patch
 * `req.user.id` accordingly.
 */
async function ensureUserExists(payload: BackendTokenPayload): Promise<number | null> {
  const identity = resolveTokenIdentity(payload);
  if (identity.oathweaveSubject) return ensureOathweaveUser(payload, identity, identity.oathweaveSubject);
  const jwtUserId = identity.jwtUserId;
  // If sub is not numeric (e.g. "dev-admin" fallback), resolve by githubId
  const lookupById = jwtUserId !== null;

  const cacheKey = verifiedUserCacheKey(identity);
  const now = Date.now();
  const cached = cacheKey ? _verifiedUsers.get(cacheKey) : null;
  if (cached && now - cached.verifiedAt < VERIFY_CACHE_TTL_MS) return cached.userId;

  try {
    const prisma = databaseService.client;

    // First try by numeric ID (fast path)
    if (lookupById) {
      const existing = await prisma.user.findUnique({ where: { id: jwtUserId } });
      if (existing && (!identity.githubId || existing.githubId === identity.githubId)) {
        cacheVerifiedUser(identity, existing.id, now);
        return existing.id;
      }
    }

    // User not found by ID — upsert by githubId so the row exists for FK refs
    const githubId = identity.githubId;
    if (!githubId) return null;

    const username = identity.username;
    const email = typeof identity.email === 'string' ? identity.email : '';
    const normalizedUsername = normalizeIdentityHandle(username);
    const normalizedEmailHandle = normalizeIdentityHandle(email);

    const existingByGithubId = await prisma.user.findUnique({ where: { githubId } });
    if (existingByGithubId) {
      cacheVerifiedUser(identity, existingByGithubId.id, now);
      return existingByGithubId.id;
    }

    // Migration-only fallback: recover a prior user row by its human-readable
    // name after an identity format change. Usernames and email handles are not
    // authenticated identifiers, so matching on them lets one identity claim
    // another account. It stays off unless an operator enables it for a
    // supervised migration window.
    // Agent tokens are never reconciled: their username claim is chosen by
    // the agent host and must not select a person's account.
    const reconcileLegacyIdentity = process.env.ALLOW_LEGACY_IDENTITY_RECONCILIATION === 'true' && tokenSources.get(payload) !== 'hermes';
    let legacyUser = !reconcileLegacyIdentity
      ? null
      : username
        ? await prisma.user.findFirst({ where: { username }, orderBy: { id: 'desc' } })
        : email
          ? await prisma.user.findFirst({ where: { email }, orderBy: { id: 'desc' } })
          : null;

    if (reconcileLegacyIdentity && !legacyUser && normalizedUsername && normalizedUsername !== username.toLowerCase()) {
      legacyUser = await prisma.user.findFirst({
        where: { username: normalizedUsername },
        orderBy: { id: 'desc' },
      });
    }

    if (reconcileLegacyIdentity && !legacyUser && normalizedEmailHandle && normalizedEmailHandle !== normalizedUsername) {
      legacyUser = await prisma.user.findFirst({
        where: { username: normalizedEmailHandle },
        orderBy: { id: 'desc' },
      });
    }

    if (legacyUser) {
      const updated = await prisma.user.update({
        where: { id: legacyUser.id },
        data: {
          githubId,
          ...(normalizedUsername ? { username: normalizedUsername } : username ? { username } : {}),
          ...(identity.email !== undefined ? { email: identity.email } : {}),
          ...(identity.avatarUrl !== undefined ? { avatarUrl: identity.avatarUrl } : {}),
        },
      });

      logger.warn(
        { legacyUserId: updated.id, githubId, username, previousGithubId: legacyUser.githubId },
        'User identity reconciled from legacy username/email match',
      );

      cacheVerifiedUser(identity, updated.id, now);
      return updated.id;
    }

    const user = await prisma.user.upsert({
      where: { githubId },
      update: {
        username: identity.username,
        ...(identity.email !== undefined && { email: identity.email }),
        ...(identity.avatarUrl !== undefined && { avatarUrl: identity.avatarUrl }),
      },
      create: {
        githubId,
        username: identity.username,
        email: identity.email || null,
        avatarUrl: identity.avatarUrl || null,
      },
    });

    logger.warn(
      { jwtUserId: lookupById ? jwtUserId : identity.sub, dbUserId: user.id, githubId },
      'User resolved/created from JWT (possible DB reset)',
    );

    cacheVerifiedUser(identity, user.id, now);
    return user.id;
  } catch (err) {
    // Let the caller choose whether unresolved identity is fatal.
    logger.error({ err, sub: payload.sub }, 'ensureUserExists check failed');
    return null;
  }
}

/**
 * Unsigned header identities are accepted only by the automated test runner,
 * or by a non-production process whose operator explicitly opted in. An unset
 * or misspelled NODE_ENV must never enable them.
 */
export function legacyHeaderAuthEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  if (environment.NODE_ENV === 'test') return true;
  return environment.NODE_ENV === 'development' && environment.ALLOW_LEGACY_HEADER_AUTH === 'true';
}

/**
 * Legacy header-based auth for tests and explicitly opted-in local development.
 * Returns true if user was populated, false otherwise.
 */
function tryLegacyHeaderAuth(req: AuthenticatedRequest): boolean {
  if (!legacyHeaderAuthEnabled()) return false;

  const userId = req.headers['x-user-id'] as string;
  const githubId = req.headers['x-github-id'] as string;

  if (!userId || !githubId) return false;

  logger.warn({ userId }, 'Using legacy header-based auth (deprecated — will be removed in production)');
  req.user = {
    id: parseInt(userId, 10),
    githubId,
    username: (req.headers['x-username'] as string) || 'Unknown',
    email: req.headers['x-email'] as string,
    avatarUrl: req.headers['x-avatar-url'] as string,
  };
  return true;
}

// Required authentication middleware
export const authenticateRequest = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const authenticatedNext = () => {
    void (async()=>{
      if (!req.user) { next(); return; }
      await refuseAiRequestForDisabledBook(req.method, req.originalUrl, req.user.id);
      const dispatch=()=>withDocumentMutationContext({ userId: req.user!.id, actorGithubId: req.authActor?.githubId, sharedResourceOperationId: req.sharedResourceOperationId, signal: () => req.operationSignal }, () => next());
      if(releaseRequestKind(req.method,req.originalUrl)==='mutation'){
        const canary=await configuredReleaseCanary(req.method,req.originalUrl,req.user.id);
        if(canary){withReleaseCanaryAdmission(canary.admissionId,req.user.id,dispatch);return;}
        const admission=await admitReleaseMutation('http',`${req.method.toUpperCase()} ${req.originalUrl.split('?')[0]}`,{method:req.method,path:req.originalUrl.split('?')[0],body:req.body},req.user.id);
        withReleaseAdmission(admission.id,dispatch);
      }else dispatch();
    })().catch(next);
  };
  try {
    // Preferred path: verify signed JWT from Authorization header
    if (String(req.headers.authorization || '').startsWith('Bearer pnv_')) {
      if (await authenticateServicePrincipal(req)) await beginSharedResourceMutation(req, res, authenticatedNext);
      else respondError(res, ErrorCodes.UNAUTHORIZED, 'Invalid service principal or grant', 401);
      return;
    }
    const payload = verifyBearerToken(req);
    if (payload) {
      if (!(await setAuthenticatedIdentity(req, payload))) {
        logger.warn({ sub: payload.sub, githubId: payload.githubId }, 'Authenticated JWT could not be resolved to a database user');
        respondError(res, ErrorCodes.UNAUTHORIZED, 'Authenticated user could not be resolved', 401);
        return;
      }
      logger.debug({ userId: req.user?.id, actorGithubId: req.authActor?.githubId }, 'User authenticated via JWT');
      await enforceAgentAuthority(req);
      authenticatedNext();
      return;
    }

    // Fallback: legacy header-based auth (dev/test only)
    if (tryLegacyHeaderAuth(req)) {
      authenticatedNext();
      return;
    }

    respondError(res, ErrorCodes.UNAUTHORIZED, 'Authentication required', 401);
  } catch (error) {
    if (error instanceof NovaGrantError) {
      respondError(res, ErrorCodes.FORBIDDEN, error.message, 403, { code: error.code });
      return;
    }
    if (error instanceof SharedResourceError) {
      respondError(res, ErrorCodes.CONFLICT, error.message, 409, { code: error.code });
      return;
    }
    if (error instanceof AgentAuthorityError) {
      respondError(res, ErrorCodes.FORBIDDEN, error.message, 403, { code: error.code });
      return;
    }
    if (error instanceof SessionRevokedError) {
      respondError(res, ErrorCodes.UNAUTHORIZED, 'Session revoked. Sign in again.', 401, { code: 'SESSION_REVOKED' });
      return;
    }
    const err = error as Error & { name?: string };
    if (err.name === 'TokenExpiredError') {
      respondError(res, ErrorCodes.UNAUTHORIZED, 'Token expired', 401);
      return;
    }
    if (err.name === 'JsonWebTokenError') {
      respondError(res, ErrorCodes.UNAUTHORIZED, 'Invalid token', 401);
      return;
    }
    logger.error({ error }, 'Authentication middleware error');
    respondError(res, ErrorCodes.INTERNAL_ERROR, 'Internal authentication error', 500);
  }
};

// Optional authentication middleware (for public endpoints that can use auth if available)
export const optionalAuth = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const payload = verifyBearerToken(req);
    if (payload) {
      if (await setAuthenticatedIdentity(req, payload)) {
        logger.debug({ userId: req.user?.id }, 'Optional auth — user identified via JWT');
      } else {
        logger.debug({ sub: payload.sub, githubId: payload.githubId }, 'Optional auth — token user could not be resolved');
      }
    } else if (!tryLegacyHeaderAuth(req)) {
      logger.debug('Optional auth — no credentials provided');
    }
    next();
  } catch {
    // Don't fail the request for optional auth — token issues are non-fatal here
    logger.debug('Optional auth — token verification failed, proceeding anonymously');
    next();
  }
};

/**
 * Internal service-to-service authentication middleware.
 * Validates the `X-Internal-Secret` header against `INTERNAL_API_SECRET`.
 * Used for server-side calls from the UI that happen before a user JWT exists
 * (e.g. user upsert during NextAuth sign-in).
 */
export const authenticateInternal = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const expected = process.env.INTERNAL_API_SECRET;
  if (!expected) {
    logger.error('INTERNAL_API_SECRET is not configured — internal endpoint is disabled');
    respondError(res, ErrorCodes.INTERNAL_ERROR, 'Internal endpoint misconfigured', 500);
    return;
  }

  const provided = req.headers['x-internal-secret'] as string | undefined;
  if (!provided || !secretsMatch(provided, expected)) {
    respondError(res, ErrorCodes.UNAUTHORIZED, 'Invalid internal secret', 401);
    return;
  }

  next();
};

// Admin role check middleware (placeholder)
export const requireAdmin = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  if (!req.user) {
    respondError(res, ErrorCodes.UNAUTHORIZED, 'Authentication required', 401);
    return;
  }

  // TODO: Implement admin role checking logic
  // For now, this is a placeholder
  const isAdmin = false; // Check user role in database
  
  if (!isAdmin) {
    respondError(res, ErrorCodes.FORBIDDEN, 'Admin access required', 403);
    return;
  }

  next();
};
