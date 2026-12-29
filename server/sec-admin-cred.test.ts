import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';

test('limited staff cannot plant VPS credentials via admin services/infra', () => {
  const src = readFileSync('src/pages/admin/[...section].astro', 'utf8');
  expect(src).toContain('if (ciPassword && !fullAdmin)');
  for (const intent of ['proxmox-service-provision', 'proxmox-cloudinit', 'reinstall-os']) {
    const at = src.indexOf(`intent === '${intent}'`);
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 400)).toContain('!fullAdmin');
    expect(src.slice(at, at + 400)).toContain('cipassword');
  }
});
