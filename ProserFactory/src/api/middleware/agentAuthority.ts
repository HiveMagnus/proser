import type { NextFunction, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../types';
import { ErrorCodes, respondError } from '../utils/response';
import { requestBookBinding } from './novaGrant';

/**
 * What an agent credential may do. `content:read` and `content:write` cover
 * reading and changing books, codex, workflows, images and exports. The other
 * scopes name single actions and are needed in addition to them.
 */
export const AGENT_SCOPES = [
  'content:read',
  'content:write',
  'books:delete',
  'settings:write',
  'books:reset',
  'books:ai-policy',
  'books:archive',
] as const;
export type AgentScope = typeof AGENT_SCOPES[number];

const agentScopeSet = new Set<string>(AGENT_SCOPES);
export function isAgentScope(value: unknown): value is AgentScope {
  return typeof value === 'string' && agentScopeSet.has(value);
}

/**
 * The scopes of an agent credential that lists none: what the bundled Hermes
 * plugin uses. Resetting a book, changing its AI policy and exporting its whole
 * archive stay with the account owner unless a credential names them.
 */
export const DEFAULT_AGENT_SCOPES: ReadonlySet<AgentScope> = new Set<AgentScope>([
  'content:read',
  'content:write',
  'books:delete',
  'settings:write',
]);

export interface AgentAuthority {
  scopes: ReadonlySet<AgentScope>;
  /** Book IDs the credential is limited to, or null for every book of the account it acts for. */
  books: ReadonlySet<number> | null;
}

export class AgentAuthorityError extends Error {
  constructor(public readonly code: 'AGENT_SCOPE_REQUIRED' | 'AGENT_BOOK_DENIED', message: string) {
    super(message);
    this.name = 'AgentAuthorityError';
  }
}

/** Reads a limited agent may make without naming one of its books; each filters its own output. */
const unboundAgentReads = new Set([
  '/api/books',
  '/api/books/trash',
  '/api/books/ai-policies',
  '/api/books/document-capabilities',
  '/api/images/list',
  '/api/images/health',
  '/api/image/list',
  '/api/image/health',
  '/api/settings',
  '/api/settings/about',
]);

/**
 * Checked once the agent is authenticated, before the route runs: the request
 * needs the read or write scope, and a credential limited to some books may
 * only reach a resource Factory can tie to one of them.
 */
export async function enforceAgentAuthority(req: AuthenticatedRequest): Promise<void> {
  const authority = req.agentAuthority;
  if (!authority) return;
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const scope: AgentScope = read ? 'content:read' : 'content:write';
  if (!authority.scopes.has(scope)) {
    throw new AgentAuthorityError('AGENT_SCOPE_REQUIRED', `This agent credential does not have the ${scope} scope.`);
  }
  if (!authority.books) return;
  const binding = await requestBookBinding(req);
  if (binding.conflict) throw new AgentAuthorityError('AGENT_BOOK_DENIED', 'The request names a book other than the one its resource belongs to.');
  if (binding.bookId) {
    if (/^[1-9]\d*$/.test(binding.bookId) && authority.books.has(Number(binding.bookId))) return;
    throw new AgentAuthorityError('AGENT_BOOK_DENIED', 'This agent credential is not allowed to use this book.');
  }
  const path = req.originalUrl.split('?')[0] || '';
  if (read && (unboundAgentReads.has(path) || /^\/api\/(?:models|prompts|editorial\/pass-packs)(?:\/|$)/.test(path))) return;
  throw new AgentAuthorityError('AGENT_BOOK_DENIED', 'This agent credential is limited to named books, and the request cannot be tied to one of them.');
}

/**
 * Route guard for an action that belongs to the account owner. A person's own
 * session passes. An agent passes only when its credential holds the scope; a
 * service principal acting for the owner never does.
 */
export function requireOwnerOrAgentScope(scope: AgentScope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const request = req as unknown as AuthenticatedRequest;
    const allowed = request.agentAuthority ? request.agentAuthority.scopes.has(scope) : !request.authActor;
    if (allowed) { next(); return; }
    respondError(res, ErrorCodes.FORBIDDEN, `Only the account owner, or an agent credential granted ${scope}, can do this.`, 403, { code: 'AGENT_SCOPE_REQUIRED', scope });
  };
}
