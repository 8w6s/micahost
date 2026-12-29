import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { buildContainerSpec, normalizeCreateInput } from '../agent/agent';
import { validateConsoleCommand } from './docker';
import { mergeConfigContent } from './egg-recipes';
import {
  normalizeSnapServerProperties,
  redactSnapConfigText,
} from './micasnap-format';

/**
 * Security round: panel/files/console/backups/micasnap/eggs/
 * provisioning/agent, new directions only.
 *
 * 1. Agent limits.labels could override mica.server/mica.managed/
 *    mica.installer, and resolveManaged trusts mica.server for the
 *    server directory — a spoofed label points file/backup/power
 *    ops at another server's directory.
 * 2. Snapshot config redaction missed whole config dialects/forms:
 *    TOML inline tables + triple-quoted multiline strings, YAML
 *    plain-scalar continuations, Java-properties backslash
 *    continuations / space separators / escaped key dots, Python
 *    and .config/JSONC files, XML attribute secrets, JS template
 *    literals spanning lines.
 * 3. server.properties allocation stripping missed the space/tab
 *    separator form Java properties also accepts.
 * 4. Recipe config overrides were written into YAML unquoted, so a
 *    value could change type/structure (flow mapping, comment,
 *    anchor/alias, sequence) instead of staying a plain string.
 * 5. Console commands accepted Unicode line separators some
 *    runtimes treat as line breaks (second command injection).
 */

describe('agent label identity cannot be spoofed via limits.labels', () => {
  test('mica.* identity labels are authoritative, tier/inbound survive', () => {
    const n = normalizeCreateInput({
      name: 'attacker1',
      egg: {
        schema: 'mica-egg/1', id: 'bun-bot',
        dockerImages: { Default: 'debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726' },
        startup: 'bun run index.js', variables: [],
      },
      resources: { cpu: 100, ramMb: 512, diskMb: 1024 },
      ports: [{ containerPort: 3000, protocol: 'tcp' }],
      limits: {
        user: '10001:10001', pidsLimit: 128,
        labels: {
          'mica.server': 'victim1',
          'mica.managed': 'false',
          'mica.installer': 'true',
          'mica.egg': 'spoofed',
          'mica.stop-signal': 'SIGINT',
          'mica.tier': 'free',
          'mica.inbound': 'none',
          'custom.label': 'ok',
        },
      },
    });
    const spec = buildContainerSpec(n, {
      serverDir: '/data/attacker1', networkName: 'mica-attacker1',
      diskQuota: false,
    });
    const labels = spec.Labels as Record<string, string>;
    expect(labels['mica.server']).toBe('attacker1');
    expect(labels['mica.managed']).toBe('true');
    expect(labels['mica.installer']).toBeUndefined();
    expect(labels['mica.egg']).toBe('bun-bot');
    expect(labels['mica.stop-signal']).toBeUndefined();
    expect(labels['mica.tier']).toBe('free');
    expect(labels['mica.inbound']).toBe('none');
    expect(labels['custom.label']).toBe('ok');
    expect(labels['mica.line']).toBe('code');
  });
});

describe('micasnap config redaction: dialect bypasses', () => {
  const secret = 'hunter2secret';
  const cases: Array<[string, string]> = [
    ['config.toml', `db = { password = "${secret}", host = "x" }`],
    ['config.toml', `password = """\n${secret}\n"""`],
    ['config.toml', `password = '''\n${secret}\n'''`],
    ['config.yml', 'token: abcdef\n  ghijsecret\nnext: 1'],
    ['server.properties', 'rcon.password=abcdef\\\nghijsecret'],
    ['config.py', `TOKEN = "${secret}"`],
    ['config.py', `token: str = "${secret}"`],
    ['web.config', `<add key="password" value="${secret}"/>`],
    ['myserver.xml', `<server password="${secret}" />`],
    ['bot.js', 'const token = `abcdef\nghijsecret`;'],
    ['server.properties', `rcon.password ${secret}`],
    ['server.properties', `rcon\\.password=${secret}`],
    ['appsettings.jsonc', `{ "password": "${secret}" }`],
    ['config.rb', `password = "${secret}"`],
    ['config.plist', `<key>password</key>\n<string>${secret}</string>`],
    ['config.yml', `? token\n: ${secret}`],
  ];
  for (const [path, text] of cases) {
    test(`${path}: ${text.split('\n')[0].slice(0, 48)}`, () => {
      const out = redactSnapConfigText(path, text);
      expect(out).not.toBeNull();
      expect(out!.text).not.toContain(secret);
      expect(out!.text).not.toContain('ghijsecret');
      expect(out!.redactions).toBeGreaterThan(0);
    });
  }

  test('non-secret neighbours survive redaction', () => {
    const out = redactSnapConfigText(
      'config.toml', 'db = { password = "hunter2secret", host = "db.internal" }');
    expect(out!.text).toContain('db.internal');
    const yml = redactSnapConfigText(
      'config.yml', 'token: abcdef\n  ghijsecret\nnext: 1');
    expect(yml!.text).toContain('next: 1');
  });
});

describe('server.properties allocation keys: space separator form', () => {
  test('space/tab separated allocation keys are stripped/replaced', () => {
    const out = normalizeSnapServerProperties(
      'server.properties',
      'server-ip 1.2.3.4\nquery.port\t25565\nrcon.port 25575\nserver-port 25566\nmotd=hi',
      25565,
    );
    expect(out).not.toContain('1.2.3.4');
    expect(out).not.toContain('25566');
    expect(out).not.toContain('25575');
    expect(out).toContain('server-port=25565');
    expect(out).toContain('motd=hi');
  });

  test('escaped key dots still name the allocation key', () => {
    const out = normalizeSnapServerProperties(
      'server.properties', 'server\\-ip=1.2.3.4\nmotd=hi', null);
    expect(out).not.toContain('1.2.3.4');
    expect(out).toContain('motd=hi');
  });
});

describe('recipe config overrides cannot inject YAML structure', () => {
  test('flow/comment/anchor/sequence values are quoted scalars', () => {
    for (const value of [
      '{online-mode: false}', 'x # comment', '*alias', '&anchor v',
      '- item', '!tag v', 'a: b', '[1, 2]', 'yes: no # x',
    ]) {
      const out = mergeConfigContent('plugins/X/config.yml', '', { motd: value });
      expect(out).toBe(`motd: ${JSON.stringify(value)}\n`);
    }
  });

  test('plain scalars keep their YAML type (bool/number/word)', () => {
    expect(mergeConfigContent('config.yml', '', { enabled: 'true' }))
      .toBe('enabled: true\n');
    expect(mergeConfigContent('config.yml', '', { 'max-players': '20' }))
      .toBe('max-players: 20\n');
    expect(mergeConfigContent('config.yml', '', { motd: 'hello world' }))
      .toBe('motd: hello world\n');
  });

  test('properties value cannot continue onto the next line', () => {
    const out = mergeConfigContent(
      'server.properties', 'motd=old\nonline-mode=true', { motd: 'hello\\' });
    // Trailing backslash escaped: the next line stays its own key.
    expect(out).toContain('motd=hello\\\\');
    expect(out).toContain('\nonline-mode=true');
  });
});

describe('console command unicode line separators', () => {
  test('U+2028/U+2029/U+0085 are refused like newline', () => {
    for (const sep of ['\u2028', '\u2029', '\u0085']) {
      expect(() => validateConsoleCommand(`say hi${sep}stop`)).toThrow();
    }
    expect(validateConsoleCommand('say hi')).toBe('say hi');
  });
});
