import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Database } from 'bun:sqlite';
import {
  parseLevelName, safePackPath, sanitizePackServerProperties,
} from './modpack-installer';
import { normalizeSnapServerProperties } from './micasnap-format';
import { mergeConfigContent } from './egg-recipes';
import { parseRecipe } from './egg-recipe';
import {
  isBlockedContainerEnvKey, startupUnsafePlaceholderContext,
  substituteStartupCommand,
} from './startup-quote';
import { validateMicaEgg, type MicaEgg } from './mica-egg';
import { isBlockedCodeEnvKey } from './code-hosting';
import { resolvedProvisionEnv } from './version-profile';
import { levelNameFromProperties } from './world-import';
import { DEFAULT_WORLD_ZIP_CAPS, crc32, scanWorldZip } from './world-import-format';
import { ensureEggSecrets } from './egg-secrets';
import { buildAgentEggProvision } from './mica-agent';

/**
 * Security round5: game eggs / startup variables / modpack+plugin
 * install / world import, new directions. Every case here reproduced
 * against the pre-round code first (parser differentials in
 * server.properties, unsafe startup placeholder contexts, egg
 * validation gaps, blocked-env inconsistency, pack root files,
 * world level-name/casing, known placeholder admin passwords).
 */

const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const enc = (text: string) => new TextEncoder().encode(text);

describe('modpack server.properties: Java-properties parser differential', () => {
  test('encoded and continuation-split dangerous keys are stripped', () => {
    const cleaned = dec(sanitizePackServerProperties(enc([
      'online\\u002dmode=false',
      'rcon\\.password=hunter2',
      'enable\\u002drcon=true',
      'online\\-mode=false',
      '\\u0073erver-port=9999',
      'online-\\',
      'mode=false',
      'server-\\',
      'port=9999',
      'motd=Hello',
      '',
    ].join('\n'))));
    expect(cleaned).toBe('motd=Hello\n');
  });

  test('trust/identity keys stripped, gameplay keys kept', () => {
    const cleaned = dec(sanitizePackServerProperties(enc([
      'white-list=false',
      'enforce-whitelist=false',
      'broadcast-console-to-ops=true',
      'prevent-proxy-connections=false',
      'enforce-secure-profile=false',
      'accepts-transfers=true',
      'initial-enabled-packs=evil',
      'gamemode=survival',
      'difficulty=hard',
      'view-distance=8',
      '',
    ].join('\n'))));
    expect(cleaned).toContain('gamemode=survival');
    expect(cleaned).toContain('difficulty=hard');
    expect(cleaned).toContain('view-distance=8');
    expect(cleaned).not.toContain('white-list');
    expect(cleaned).not.toContain('initial-enabled-packs');
    expect(cleaned).not.toContain('accepts-transfers');
  });

  test('a value continuation swallowing a dangerous-looking line is data', () => {
    const cleaned = dec(sanitizePackServerProperties(enc(
      'motd=hello\\\nonline-mode=false\n')));
    /* Java reads one logical motd line; there is no online-mode key. */
    expect(cleaned).toContain('motd=hello');
  });
});

describe('snap allocation normalization: continuation duplicate', () => {
  test('continuation-split server-port cannot override the target port', () => {
    const out = normalizeSnapServerProperties(
      'server.properties',
      'server-port=25565\nserver-\\\nport=9999\nmotd=hi\n',
      25566,
    );
    expect(out).toContain('server-port=25566');
    expect(out).not.toContain('9999');
    expect(out).toContain('motd=hi');
  });

  test('encoded allocation keys stripped on export', () => {
    const out = normalizeSnapServerProperties(
      'server.properties',
      'server\\u002dip=1.2.3.4\nrcon\\.port=25575\nmotd=hi\n',
      null,
    );
    expect(out).not.toContain('1.2.3.4');
    expect(out).not.toContain('25575');
    expect(out).toContain('motd=hi');
  });
});

describe('datapack level-name follows Java properties', () => {
  test('last duplicate wins, escapes and separators recognised', () => {
    expect(parseLevelName('level-name=first\nlevel-name=last\n')).toBe('last');
    expect(parseLevelName('level\\u002dname=custom\n')).toBe('custom');
    expect(parseLevelName('level-name: c2\n')).toBe('c2');
    expect(parseLevelName('level-name c3\n')).toBe('c3');
    expect(parseLevelName('motd=x\n')).toBeNull();
  });
});

describe('recipe config merge + dangerous keys', () => {
  test('encoded existing property is replaced, not left as last duplicate', () => {
    const out = mergeConfigContent(
      'server.properties', 'motd\\u003dold\nonline-mode=true\n', { motd: 'new' });
    expect(out).not.toContain('old');
    expect(out).toContain('motd=new');
    expect(out).toContain('online-mode=true');
  });

  test('recipe cannot set trust/identity keys', () => {
    for (const key of [
      'white-list', 'prevent-proxy-connections', 'enforce-secure-profile',
      'accepts-transfers', 'initial-enabled-packs', 'enforce-whitelist',
      'broadcast-console-to-ops',
    ]) {
      expect(() => parseRecipe({
        schema: 'mica-recipe/1',
        name: 'Round5 recipe',
        description: 'trust key probe',
        baseEggId: 'minecraft-paper',
        artifacts: [],
        configOverrides: { 'server.properties': { [key]: 'false' } },
        variables: {},
      })).toThrow(/config key/);
    }
  });
});

describe('startup placeholder unsafe contexts', () => {
  test('heredoc delimiter forms are all detected', () => {
    for (const startup of [
      'cat <<\\EOF\n{{V}}\nEOF',
      'cat <<$EOF\n{{V}}\nEOF',
      "cat <<'E'OF\n{{V}}\nEOF",
      'cat <<-EOF\n\t{{V}}\n\tEOF',
      'cat <<EOF\n{{V}}\nEOF',
    ]) {
      expect(startupUnsafePlaceholderContext(startup)).toBe('heredoc');
      expect(() => substituteStartupCommand(startup, { V: 'x' })).toThrow(/heredoc/);
    }
  });

  test('arithmetic, parameter expansion and backticks rejected', () => {
    expect(startupUnsafePlaceholderContext('echo $(({{V}}+1))')).toBe('arithmetic');
    expect(startupUnsafePlaceholderContext('echo $(( {{V}} ))')).toBe('arithmetic');
    expect(startupUnsafePlaceholderContext('(( x = {{V}} ))')).toBe('arithmetic');
    expect(startupUnsafePlaceholderContext('echo ${X:-{{V}}}')).toBe('parameter-expansion');
    expect(startupUnsafePlaceholderContext('echo `echo {{V}}`')).toBe('backtick');
    expect(() => substituteStartupCommand('echo $(({{V}}+1))', { V: '1+2' }))
      .toThrow(/arithmetic/);
  });

  test('quotable word contexts still work', () => {
    expect(startupUnsafePlaceholderContext('run {{V}}')).toBeNull();
    expect(startupUnsafePlaceholderContext('run "{{V}}"')).toBeNull();
    expect(startupUnsafePlaceholderContext("run '{{V}}'")).toBeNull();
    expect(startupUnsafePlaceholderContext('echo $(echo {{V}})')).toBeNull();
    expect(startupUnsafePlaceholderContext('echo ${HOME} {{V}}')).toBeNull();
    expect(startupUnsafePlaceholderContext('cat <<< {{V}}')).toBeNull();
    expect(startupUnsafePlaceholderContext('cat <<EOF > out.txt\nhello\nEOF\nrun {{V}}'))
      .toBeNull();
    expect(substituteStartupCommand(
      'SessionName={{SERVER_NAME}}?Port=7777', { SERVER_NAME: 'My Server' },
    )).toContain('My Server');
  });
});

describe('egg validation hardening', () => {
  const paper = JSON.parse(
    readFileSync(join(import.meta.dir, '..', 'eggs', 'minecraft-paper.mica.json'), 'utf8'),
  ) as MicaEgg;

  test('crafted bad egg produces errors', () => {
    const bad = structuredClone(paper) as unknown as Record<string, unknown>;
    bad.id = '../evil';
    bad.startup = 'cat <<\\EOF\n{{SERVER_NAME}}\nEOF';
    bad.configFiles = { '../../etc/cron.d/x': { parser: 'properties', find: {} } };
    const mica = bad.mica as Record<string, unknown>;
    mica.files = {
      templates: { '../other/eula.txt': 'x', '/abs/path': 'x' },
      backupPaths: ['world'],
    };
    mica.ports = [
      { name: 'Game', protocol: 'tcp', primary: true },
      { name: 'Game', protocol: 'tcp', primary: true },
    ];
    bad.variables = [
      ...(paper.variables as unknown[]),
      {
        name: 'x', description: '', envVariable: 'LD_PRELOAD',
        defaultValue: '/tmp/evil.so', userViewable: true, userEditable: true,
        rules: 'integer|min:99|max:1|in:a,b',
      },
      {
        name: 'y', description: '', envVariable: 'BROKEN_DEFAULT',
        defaultValue: { nested: true }, userViewable: 'yes', userEditable: true,
        rules: 'required|string',
      },
    ];
    bad.installEntrypoint = '../../bin/sh';
    bad.installScript = 'echo {{SERVER_NAME}}';
    const errors = validateMicaEgg(bad as unknown as MicaEgg);
    expect(errors.length).toBeGreaterThanOrEqual(8);
    expect(errors.join('\n')).toMatch(/id must be a slug/);
    expect(errors.join('\n')).toMatch(/LD_PRELOAD/);
    expect(errors.join('\n')).toMatch(/exactly one primary/);
    expect(errors.join('\n')).toMatch(/heredoc/);
    expect(errors.join('\n')).toMatch(/installEntrypoint/);
  });

  test('undeclared startup placeholder rejected', () => {
    const egg = structuredClone(paper);
    egg.startup = 'run {{NOT_DECLARED}}';
    expect(validateMicaEgg(egg).join('\n')).toMatch(/undeclared variable/);
  });

  test('every shipped egg validates clean', () => {
    const dir = join(import.meta.dir, '..', 'eggs');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.mica.json'))) {
      const egg = JSON.parse(readFileSync(join(dir, file), 'utf8')) as MicaEgg;
      expect(validateMicaEgg(egg), file).toEqual([]);
    }
  });
});

describe('blocked container env keys are consistent', () => {
  test('loader/interpreter keys blocked at every layer', () => {
    for (const key of [
      'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
      'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'RUBYOPT', 'PERL5LIB',
      'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BUN_CONFIG_VERBOSE_FETCH',
      'GLIBC_TUNABLES', 'OPENSSL_CONF', 'CLASSPATH', 'GIT_CONFIG_COUNT',
      'NODE_OPTIONS', 'PATH', 'HOME', 'STARTUP',
    ]) {
      expect(isBlockedContainerEnvKey(key), key).toBe(true);
      expect(isBlockedCodeEnvKey(key), key).toBe(true);
    }
    for (const key of ['PORT', 'MAIN_FILE', 'SERVER_NAME', 'DISCORD_TOKEN', 'MAX_PLAYERS']) {
      expect(isBlockedContainerEnvKey(key), key).toBe(false);
    }
  });

  test('resolved provision env drops blocked overrides and product env', () => {
    const env = resolvedProvisionEnv(
      { eggId: 'minecraft-paper', env: 'JAVA_TOOL_OPTIONS=-javaagent:/tmp/x.jar,MAX_PLAYERS=20' },
      [['PYTHONSTARTUP', '/tmp/x.py'], ['SERVER_NAME', 'SMP']] as const,
    );
    expect(env.JAVA_TOOL_OPTIONS).toBeUndefined();
    expect(env.PYTHONSTARTUP).toBeUndefined();
    expect(env.MAX_PLAYERS).toBe('20');
    expect(env.SERVER_NAME).toBe('SMP');
  });
});

describe('modpack root files', () => {
  test('launcher properties, JVM args and root scripts refused', () => {
    for (const path of [
      'fabric-server-launcher.properties',
      'quilt-server-launcher.properties',
      'unix_args.txt',
      'win_args.txt',
      'config/unix_args.txt',
      'evil.py',
      'evil.js',
      'evil.php',
    ]) {
      expect(safePackPath(path, { index: false }), path).toBeNull();
    }
  });

  test('legitimate pack paths still allowed', () => {
    expect(safePackPath('kubejs/server_scripts/x.js', { index: false }))
      .toBe('kubejs/server_scripts/x.js');
    expect(safePackPath('mods/example.jar', { index: false })).toBe('mods/example.jar');
    expect(safePackPath('config/example.toml', { index: false })).toBe('config/example.toml');
    expect(safePackPath('server.properties', { index: false })).toBe('server.properties');
    expect(safePackPath('scripts/crafttweaker.zs', { index: false }))
      .toBe('scripts/crafttweaker.zs');
  });
});

describe('world import level-name + casing', () => {
  test('mod/config/world-internal names are reserved targets', () => {
    for (const name of [
      'kubejs', 'scripts', 'defaultconfigs', 'global_packs', 'openloader',
      'patchouli_books', 'serverconfig', 'generated', 'data', 'region',
      'entities', 'poi', 'playerdata', 'stats', 'advancements',
      'dimensions', 'dim-1', 'dim1',
    ]) {
      expect(levelNameFromProperties(`level-name=${name}\n`), name).toBe('world');
    }
    expect(levelNameFromProperties('level-name=survival\n')).toBe('survival');
    expect(levelNameFromProperties('level\\uu002dname=survival\n')).toBe('survival');
  });

  test('known world subdirs normalize casing; dimension sibling case-insensitive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'micahost-r5-world-'));
    try {
      const levelDat = gzipSync(Buffer.from('fake-nbt'));
      const entries: Array<[string, Buffer | string]> = [
        ['World/LEVEL.DAT', levelDat],
        ['World/REGION/r.0.0.mca', 'region'],
        ['World/Playerdata/abc.dat', 'player'],
        ['World/DATAPACKS/evil.zip', 'pack'],
        ['world_nether/region/r.0.0.mca', 'nether'],
      ];
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const [name, raw] of entries) {
        const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        const nameBuf = Buffer.from(name, 'utf8');
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x800, 6);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        locals.push(local, nameBuf, data);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x800, 8);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBuf);
        offset += 30 + nameBuf.length + data.length;
      }
      const cdStart = offset;
      const cd = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(cdStart, 16);
      const zipPath = join(dir, 'world.zip');
      writeFileSync(zipPath, Buffer.concat([...locals, cd, eocd]));
      const plan = await scanWorldZip(zipPath, DEFAULT_WORLD_ZIP_CAPS, 'world');
      const targets = plan.entries.map((e) => e.targetPath);
      expect(targets).toContain('world/level.dat');
      expect(targets).toContain('world/region/r.0.0.mca');
      expect(targets).toContain('world/playerdata/abc.dat');
      expect(targets).toContain('world/datapacks/evil.zip');
      expect(plan.summary.dimensions.nether).toBe(true);
      expect(plan.summary.regionFiles).toBeGreaterThanOrEqual(1);
      expect(plan.summary.datapacks).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('known placeholder admin passwords', () => {
  const ark = JSON.parse(readFileSync(
    join(import.meta.dir, '..', 'eggs', 'ark-evolved.mica.json'), 'utf8')) as MicaEgg;
  /* Legacy egg shape: placeholder default still in the file. Shipped
     eggs now ship empty secret defaults (authz backlog); the guard
     must still catch a placeholder if one reappears. */
  for (const variable of ark.variables) {
    if (variable.envVariable === 'ADMIN_PASSWORD') {
      variable.defaultValue = 'doi-mat-khau-admin';
    }
  }

  test('provisioning replaces placeholder with a persisted per-service secret', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE services (id TEXT PRIMARY KEY)');
    db.run("INSERT INTO services (id) VALUES ('svc-1')");
    const envList = ['ADMIN_PASSWORD=doi-mat-khau-admin'];
    const ensured = ensureEggSecrets(db as never, 'svc-1', ark, envList);
    expect(ensured).toEqual(['ADMIN_PASSWORD']);
    const secret = envList[0].slice('ADMIN_PASSWORD='.length);
    expect(secret).not.toContain('doi-mat-khau');
    expect(secret.length).toBeGreaterThanOrEqual(12);
    /* Reprovision reuses the same secret. */
    const again = ['ADMIN_PASSWORD=doi-mat-khau-admin'];
    ensureEggSecrets(db as never, 'svc-1', ark, again);
    expect(again[0]).toBe(`ADMIN_PASSWORD=${secret}`);
    /* A plan/customer-set value is untouched. */
    const custom = ['ADMIN_PASSWORD=my-own-password'];
    expect(ensureEggSecrets(db as never, 'svc-1', ark, custom)).toEqual([]);
    expect(custom[0]).toBe('ADMIN_PASSWORD=my-own-password');
    db.close();
  });

  test('agent provision payload never carries the placeholder or blocked env', () => {
    const provision = buildAgentEggProvision({
      fullEgg: ark,
      fallback: { id: 'x', name: 'x', image: 'img', startup: '' },
      image: Object.values(ark.dockerImages)[0],
      env: { JAVA_TOOL_OPTIONS: '-javaagent:/tmp/x.jar' },
    });
    expect(provision.env.ADMIN_PASSWORD).not.toContain('doi-mat-khau');
    expect(provision.env.JAVA_TOOL_OPTIONS).toBeUndefined();
    const variables = (provision.egg as { variables: Array<{ envVariable: string; defaultValue: string }> }).variables;
    expect(variables.find((v) => v.envVariable === 'ADMIN_PASSWORD')?.defaultValue)
      .not.toContain('doi-mat-khau');
  });

  test('DayZ template uses the generated secret, not the known literal', () => {
    const dayz = JSON.parse(readFileSync(
      join(import.meta.dir, '..', 'eggs', 'dayz.mica.json'), 'utf8')) as MicaEgg;
    expect(dayz.mica.files.templates['serverDZ.cfg'])
      .toContain('passwordAdmin = "{{ADMIN_PASSWORD}}"');
    expect(dayz.installScript).not.toContain('{{');
  });
});
