/** What a credential header is replaced with in a log line. */
export const REDACTED = '[Redacted]';

/**
 * Headers that carry a credential in this API or in the proxies in front of
 * it. `authorization` holds Author, agent and service bearer tokens,
 * `x-internal-secret` the internal API secret and `x-metrics-token` the
 * metrics scrape token.
 */
export const CREDENTIAL_HEADERS: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-internal-secret',
  'x-metrics-token',
  'x-api-key',
  'api-key',
];

const credentialHeaderNames = new Set(CREDENTIAL_HEADERS);

/** True for a known credential header, or a name that says it carries one. */
export function isCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return credentialHeaderNames.has(lower) || /secret|token|password|passwd|credential/.test(lower);
}

/** A copy of the headers with every credential value replaced. */
export function redactCredentialHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return headers;
  const redacted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    redacted[name] = isCredentialHeader(name) ? REDACTED : value;
  }
  return redacted;
}

/**
 * Serializer for the request and response objects pino-http logs. It receives
 * the standard serialized form and returns it without credential values.
 */
export function withoutCredentialHeaders<T extends { headers?: unknown }>(serialized: T): T {
  if (serialized && typeof serialized === 'object' && 'headers' in serialized) {
    serialized.headers = redactCredentialHeaders(serialized.headers);
  }
  return serialized;
}

/** The pino-http serializers that keep credential headers out of request logs. */
export const requestLogSerializers = { req: withoutCredentialHeaders, res: withoutCredentialHeaders };

/**
 * Logger-level redaction paths. They cover any log call that passes a request,
 * a response or a bare header map, not only the request logger.
 */
export const credentialRedactionPaths: string[] = ['req', 'request', 'res', 'response']
  .flatMap((holder) => CREDENTIAL_HEADERS.map((name) => `${holder}.headers["${name}"]`))
  .concat(CREDENTIAL_HEADERS.map((name) => `headers["${name}"]`));
