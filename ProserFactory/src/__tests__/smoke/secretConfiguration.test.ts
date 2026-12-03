import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { MINIMUM_SECRET_LENGTH, secretConfigurationWarnings } from '@/operations/secretConfiguration';

const fixture = (label: string) => `fixture-${label}-`.padEnd(64, 'x');

describe('startup check of configured secrets', () => {
  const sound = {
    FACTORY_AUTH_SECRET: fixture('factory'),
    INTERNAL_API_SECRET: fixture('internal'),
    METRICS_TOKEN: fixture('metrics'),
    HERMES_AGENT_AUTH_SECRET: fixture('hermes'),
    HERMES_AGENT_CREDENTIALS: JSON.stringify({ 'service:agent-a': fixture('agent-a'), 'service:agent-b': { secret: fixture('agent-b') } }),
  };

  it('accepts long, pairwise distinct secrets', () => {
    expect(secretConfigurationWarnings(sound)).toEqual([]);
    expect(secretConfigurationWarnings({})).toEqual([]);
  });

  it('accepts what the Compose environment generator writes', () => {
    const generated = execFileSync(process.execPath, [path.resolve(__dirname, '../../../../scripts/init-compose-env.mjs'), '-'], { encoding: 'utf8' });
    const environment = Object.fromEntries(generated.split('\n').filter((line) => /^[A-Z_]+=/.test(line)).map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]));
    expect(environment.FACTORY_AUTH_SECRET.length).toBeGreaterThanOrEqual(MINIMUM_SECRET_LENGTH);
    expect(secretConfigurationWarnings(environment)).toEqual([]);
  });

  it('names a short secret without printing it', () => {
    const warnings = secretConfigurationWarnings({ ...sound, INTERNAL_API_SECRET: 'fixture-short-value' });
    expect(warnings).toEqual(['INTERNAL_API_SECRET is shorter than 32 characters; replace it with a long random value.']);
    expect(warnings.join(' ')).not.toContain('fixture-short-value');
  });

  it('reports two settings that share one value', () => {
    expect(secretConfigurationWarnings({ ...sound, METRICS_TOKEN: sound.INTERNAL_API_SECRET }))
      .toEqual(['INTERNAL_API_SECRET and METRICS_TOKEN hold the same value; give each its own secret.']);
  });

  it('reports an agent secret equal to the Author signing secret', () => {
    const warnings = secretConfigurationWarnings({ ...sound, HERMES_AGENT_CREDENTIALS: JSON.stringify({ 'service:agent-a': sound.FACTORY_AUTH_SECRET }) });
    expect(warnings).toEqual(['FACTORY_AUTH_SECRET and the agent secret for service:agent-a hold the same value; give each its own secret.']);
    expect(warnings.join(' ')).not.toContain(sound.FACTORY_AUTH_SECRET);
  });

  it('treats NEXTAUTH_SECRET and AUTH_SECRET as one secret, and flags it when reused for Factory', () => {
    const session = fixture('session');
    expect(secretConfigurationWarnings({ ...sound, NEXTAUTH_SECRET: session, AUTH_SECRET: session })).toEqual([]);
    expect(secretConfigurationWarnings({ ...sound, NEXTAUTH_SECRET: sound.FACTORY_AUTH_SECRET }))
      .toEqual(['FACTORY_AUTH_SECRET and NEXTAUTH_SECRET hold the same value; give each its own secret.']);
  });
});
