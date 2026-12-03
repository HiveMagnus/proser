import { hermesAgentCredentials } from '@/api/middleware/auth';

export const MINIMUM_SECRET_LENGTH = 32;

/** Signing and access secrets Factory reads from its environment. */
const NAMED_SECRETS = [
  'FACTORY_AUTH_SECRET',
  'INTERNAL_API_SECRET',
  'METRICS_TOKEN',
  'HERMES_AGENT_AUTH_SECRET',
  'NEXTAUTH_SECRET',
  'AUTH_SECRET',
] as const;

/**
 * Problems with the configured secrets, as messages that name the settings and
 * never contain a value: a secret shorter than 32 characters, or two settings
 * that hold the same value. One secret doing two jobs lets whoever holds it
 * for the smaller job do the larger one. An agent secret equal to
 * FACTORY_AUTH_SECRET, for example, lets that agent host sign in as any writer.
 *
 * These are warnings: an installation configured before the check existed
 * still starts.
 */
export function secretConfigurationWarnings(environment: NodeJS.ProcessEnv = process.env): string[] {
  const secrets: Array<{ name: string; value: string }> = [];
  for (const name of NAMED_SECRETS) {
    const value = environment[name];
    if (value) secrets.push({ name, value });
  }
  try {
    for (const [identity, credential] of hermesAgentCredentials(environment)) {
      secrets.push({ name: `the agent secret for ${identity}`, value: credential.secret });
    }
  } catch {
    // A malformed credential set is reported, and refused, where it is loaded.
  }

  const warnings: string[] = [];
  for (const { name, value } of secrets) {
    if (value.length < MINIMUM_SECRET_LENGTH) warnings.push(`${name} is shorter than ${MINIMUM_SECRET_LENGTH} characters; replace it with a long random value.`);
  }
  const holders = new Map<string, string[]>();
  for (const { name, value } of secrets) holders.set(value, [...(holders.get(value) ?? []), name]);
  for (const names of holders.values()) {
    // NEXTAUTH_SECRET and AUTH_SECRET are two names for Author's session secret.
    const distinct = names.filter((name) => !(name === 'AUTH_SECRET' && names.includes('NEXTAUTH_SECRET')));
    if (distinct.length > 1) warnings.push(`${distinct.join(' and ')} hold the same value; give each its own secret.`);
  }
  return warnings;
}
