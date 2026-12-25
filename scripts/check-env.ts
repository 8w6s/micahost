import { validateProductionEnv } from '../server/env-validation';

/**
 * `bun run env:check` — validate production env before boot/deploy.
 * Wired as systemd ExecStartPre for micahost-web/api so a bad .env fails
 * the unit immediately with the full problem list instead of crash-looping
 * or silently running insecure. Exit 1 on errors, 0 otherwise.
 *
 * Note: systemd EnvironmentFile does not expand shell syntax; Bun also
 * auto-loads ./.env when run from the app directory, which is how the
 * values reach this script under ExecStartPre.
 */

const { production, errors, warnings } = validateProductionEnv();
for (const warning of warnings) console.warn(`env-check warning: ${warning}`);
if (errors.length) {
  console.error(`env-check FAILED (${errors.length} problem(s)):`);
  for (const error of errors) console.error(`  - ${error}`);
  console.error('See .env.example and docs/deploy.md.');
  process.exit(1);
}
console.log(production
  ? 'env-check ok: production environment is valid.'
  : 'env-check ok: NODE_ENV is not production, nothing enforced.');
