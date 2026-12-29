/**
 * Round7 supply-chain guard for the overnight auto-commit.
 *
 * The loop lets an agent edit the checkout and commits the result
 * without human review. The old commit staged a fixed path list, so
 * an agent (or a prompt-injected backlog task) could:
 *   - modify .github/workflows, Dockerfile, deploy/, agent/ or eggs/
 *     and leave it dirty-but-live for the next cycle / next push,
 *   - commit package.json without bun.lock (frozen installs break,
 *     or the next non-frozen install re-resolves floating ranges),
 *   - add a preinstall/postinstall/prepare hook or
 *     trustedDependencies, turning every future `bun install` into
 *     code execution,
 *   - rewrite scripts/overnight.ts itself despite the prompt rule.
 * commitChanges() now refuses unless every dirty path is inside the
 * allowlist and package.json carries no install-time execution.
 */

export const OVERNIGHT_COMMIT_PATHS = [
  'src', 'server', 'scripts', 'public', 'package.json', 'bun.lock',
  'bunfig.toml', 'README.md', 'astro.config.mjs',
] as const;

const LIFECYCLE_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];

export function overnightCommitRefusal(
  dirtyPaths: string[],
  packageJsonText: string,
): string | null {
  for (const path of dirtyPaths) {
    const clean = path.replace(/^\.\//, '');
    if (clean === 'scripts/overnight.ts' || clean === 'scripts/overnight-guard.ts') {
      return `agent modified ${clean}; refusing to auto-commit the loop itself`;
    }
    const allowed = OVERNIGHT_COMMIT_PATHS.some(
      (prefix) => clean === prefix || clean.startsWith(`${prefix}/`),
    );
    if (!allowed) {
      return `agent modified ${clean} outside the overnight allowlist; refusing to auto-commit (review it manually)`;
    }
  }
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(packageJsonText) as Record<string, unknown>;
  } catch {
    return 'package.json is not valid JSON; refusing to auto-commit';
  }
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  for (const hook of LIFECYCLE_HOOKS) {
    if (hook in scripts) {
      return `package.json gained a ${hook} lifecycle script; refusing to auto-commit install-time code execution`;
    }
  }
  if ('trustedDependencies' in pkg) {
    return 'package.json gained trustedDependencies; refusing to auto-commit install-time code execution';
  }
  return null;
}
