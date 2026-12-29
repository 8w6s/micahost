import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRecipe } from './egg-recipe';
import {
  DEFAULT_SNAP_CAPS, snapTrustWarnings, validateSnapManifest,
} from './micasnap-format';
import {
  startupHeredocPlaceholder, substituteStartupCommand,
  validateStartupVariableValue,
} from './startup-quote';
import { buildBootstrapScript, type OvhProvisioning } from './ovh/provisioning';

test('F5: MAP/SERVER_NAME charset allowlist blocks ?/+/- injection', () => {
  // Token class.
  expect(validateStartupVariableValue('MAP', 'TheIsland')).toBeNull();
  expect(validateStartupVariableValue('MAP', 'de_dust2')).toBeNull();
  expect(validateStartupVariableValue('MAP', 'TheIsland?ServerPassword=x')).not.toBeNull();
  expect(validateStartupVariableValue('MAP', '+sv_cheats')).not.toBeNull();
  expect(validateStartupVariableValue('MAP', '-insecure')).not.toBeNull();
  expect(validateStartupVariableValue('GAMEMODE', 'sandbox')).toBeNull();
  // Name class: spaces/unicode/apostrophes fine, option syntax not.
  expect(validateStartupVariableValue('SERVER_NAME', "Bob's SMP Việt")).toBeNull();
  expect(validateStartupVariableValue('SERVER_NAME', 'x?ServerAdminPassword=y')).not.toBeNull();
  expect(validateStartupVariableValue('SERVER_NAME', 'x +rcon_password y')).not.toBeNull();
  expect(validateStartupVariableValue('SERVER_NAME', '-name')).not.toBeNull();
  expect(validateStartupVariableValue('WORLD_NAME', 'My World 2')).toBeNull();
  // Generic class.
  expect(validateStartupVariableValue('MODPACK', 'All the Mods 10')).toBeNull();
  expect(validateStartupVariableValue('MODPACK', '-javaagent:/tmp/x')).not.toBeNull();
  expect(validateStartupVariableValue('MODPACK', 'x?AdminPassword=y')).not.toBeNull();
  expect(validateStartupVariableValue('MODPACK', 'x +exec evil')).not.toBeNull();
});

test('F5: recipe variables enforce the charset for every base egg', () => {
  const ark = (variables: Record<string, string>) => () => parseRecipe({
    schema: 'mica-recipe/1', name: 'ARK recipe', description: '',
    baseEggId: 'ark-evolved', runtimeVersion: '', tags: [],
    artifacts: [], configOverrides: {}, variables,
  });
  expect(ark({ MAP: 'TheIsland', SERVER_NAME: 'Nhóm mình', MAX_PLAYERS: '20' })).not.toThrow();
  expect(ark({ MAP: 'TheIsland?ServerPassword=x', MAX_PLAYERS: '20' })).toThrow(/MAP/);
  expect(ark({ MAP: '-TheIsland', MAX_PLAYERS: '20' })).toThrow(/MAP/);
  expect(ark({ MAP: 'TheIsland', SERVER_NAME: 'x?ServerAdminPassword=y', MAX_PLAYERS: '20' }))
    .toThrow(/SERVER_NAME/);
  // CS2 +command injection via MAP.
  expect(() => parseRecipe({
    schema: 'mica-recipe/1', name: 'CS2 recipe', description: '',
    baseEggId: 'cs2', runtimeVersion: '', tags: [],
    artifacts: [], configOverrides: {},
    variables: { MAP: 'de_dust2 +sv_cheats', MAX_PLAYERS: '10' },
  })).toThrow(/MAP/);
});

test('F5: snap manifest variables enforce the charset', () => {
  const manifest = (variables: Record<string, string>) => ({
    format: 'micasnap', version: 1,
    createdAt: new Date().toISOString(),
    egg: { id: 'ark-evolved', category: 'game' },
    game: null, variables,
    paths: ['world'], includedPaths: ['world'], worldIncluded: true,
    files: [], artifacts: [], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
    payload: { codec: 'tar+gzip', sizeBytes: 0, sha256: '0'.repeat(64), entries: 0, totalBytes: 0 },
    service: { panelType: 'game', productName: 'ARK' },
  });
  expect(validateSnapManifest(
    manifest({ MAP: 'TheIsland', SERVER_NAME: 'Nhóm mình' }), DEFAULT_SNAP_CAPS,
  ).variables.MAP).toBe('TheIsland');
  expect(() => validateSnapManifest(
    manifest({ MAP: 'TheIsland?ServerPassword=x' }), DEFAULT_SNAP_CAPS,
  )).toThrow();
  expect(() => validateSnapManifest(
    manifest({ SERVER_NAME: '+rcon_password' }), DEFAULT_SNAP_CAPS,
  )).toThrow();
  expect(() => validateSnapManifest(
    manifest({ SERVER_NAME: '-insecure' }), DEFAULT_SNAP_CAPS,
  )).toThrow();
});

test('F8: snap preview trust warnings name ops/whitelist/plugin config', () => {
  const warnings = snapTrustWarnings([
    { path: 'ops.json', type: 'file' },
    { path: 'whitelist.json', type: 'file' },
    { path: 'banned-players.json', type: 'file' },
    { path: 'plugins/LuckPerms/config.yml', type: 'file' },
    { path: 'config/paper-global.yml', type: 'file' },
    { path: 'world/level.dat', type: 'file' },
    { path: 'plugins', type: 'dir' },
  ]);
  const codes = warnings.map((w) => w.code);
  expect(codes).toContain('ops');
  expect(codes).toContain('whitelist');
  expect(codes).toContain('banned');
  expect(codes).toContain('plugin-config');
  expect(codes).toContain('mod-config');
  expect(warnings.find((w) => w.code === 'ops')?.paths).toEqual(['ops.json']);
  expect(snapTrustWarnings([{ path: 'world/level.dat', type: 'file' }])).toEqual([]);
});

test('F8: heredoc placeholder rejected in server startup substitution', () => {
  expect(startupHeredocPlaceholder("cat <<'EOF'\n{{N}}\nEOF")).toBe(true);
  expect(() => substituteStartupCommand('cat <<EOF\n{{N}}\nEOF', { N: 'x' }))
    .toThrow(/heredoc/);
  expect(substituteStartupCommand('run {{N}}', { N: 'smp' })).toBe('run smp');
});

test('F4: OVH bootstrap emits persistent DOCKER-USER firewall', () => {
  const p = {
    nodeName: 'node-1', planId: 'rise-game-1', region: 'sgp',
    agentToken: 'a'.repeat(64),
  } as OvhProvisioning;
  const script = buildBootstrapScript(p);
  expect(script).toContain('/usr/local/sbin/mica-firewall.sh');
  expect(script).toContain('iptables -I DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP');
  expect(script).toContain('169.254.0.0/16');
  expect(script).toContain('10.0.0.0/8');
  expect(script).toContain('/etc/systemd/system/mica-firewall.service');
  expect(script).toContain('Type=oneshot');
  expect(script).toContain('systemctl enable mica-firewall.service');
  expect(script).toContain('systemctl restart mica-firewall.service');
  expect(script).toContain('MICA_AGENT_SOLD_SERVICES=1');
  expect(script).not.toContain('|| true');
});

test('F4: bootstrap-node.sh persists the same firewall', () => {
  const script = readFileSync(join(import.meta.dir, '..', 'agent', 'bootstrap-node.sh'), 'utf8');
  expect(script).toContain('/usr/local/sbin/mica-firewall.sh');
  expect(script).toContain('DOCKER-USER');
  expect(script).toContain('169.254.0.0/16');
  expect(script).toContain('/etc/systemd/system/mica-firewall.service');
  expect(script).toContain('systemctl restart mica-firewall.service');
  expect(script).toContain('MICA_AGENT_SOLD_SERVICES=1');
});
