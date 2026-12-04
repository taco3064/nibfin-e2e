import type { HostServices } from './services.ts';

/** The variables whose values are credentials the harness holds. */
const SECRET_VARIABLES = ['E2E_OWNER_TOKEN', 'E2E_CLAUDE_TOKEN', 'E2E_APP_READ_TOKEN', 'E2E_CLOUDFLARE_API_TOKEN'] as const;

/**
 * Every credential the harness holds: the set values of the secret variables and the token of a
 * collaborator's account the starter gave the host. For redaction and in-memory absence checks;
 * redaction goes by these exact values, as not every token has a form a pattern can match.
 */
export function secretValuesOf(host: Pick<HostServices, 'env' | 'collaborator'>): string[] {
  return [...SECRET_VARIABLES.map((name) => host.env[name]), host.collaborator?.token]
    .map((v) => v?.trim())
    .filter((v): v is string => !!v);
}
