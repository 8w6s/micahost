import type { APIRoute } from 'astro';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const prerender = false;

/**
 * Agent source distribution for node bootstrap
 * (agent/bootstrap-node.sh --panel https://…): serves exactly the
 * allowlisted agent files plus a generated sha256 manifest, so the
 * bootstrap can verify every file it downloads before running it as
 * root. The manifest is generated from the files on disk at request
 * time — it can never drift from what is served. (Transport is
 * https; the manifest guards against a corrupted/mixed deploy where
 * files come from different releases.)
 */
const AGENT_FILES = [
  'agent.ts', 'wake-proxy.ts', 'youki-backend.ts', 'youki-network.ts',
  'bootstrap-node.sh',
] as const;

function agentDir(): string | null {
  const candidates = [
    resolve(process.cwd(), 'agent'),
    resolve(import.meta.dirname, '..', '..', '..', 'agent'),
    resolve(import.meta.dirname, '..', '..', 'agent'),
  ];
  return candidates.find((dir) => existsSync(join(dir, 'agent.ts'))) ?? null;
}

export const GET: APIRoute = ({ params }) => {
  const file = String(params.file ?? '');
  const dir = agentDir();
  if (!dir) return new Response('agent files unavailable', { status: 503 });
  const headers = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (file === 'manifest.sha256') {
    const lines = AGENT_FILES.map((name) => {
      const bytes = readFileSync(join(dir, name));
      return `${createHash('sha256').update(bytes).digest('hex')}  ${name}`;
    });
    return new Response(`${lines.join('\n')}\n`, { headers });
  }
  if (!(AGENT_FILES as readonly string[]).includes(file)) {
    return new Response('not found', { status: 404 });
  }
  return new Response(readFileSync(join(dir, file), 'utf8'), { headers });
};
