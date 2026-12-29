import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRecipe } from './egg-recipe';
import { redactSnapConfigText } from './micasnap-format';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt73 (2026-12-28): adversarial clone/copy surfaces after comp40.
// - Recipe config keys were segment-tested without camelCase splitting,
//   so BotToken/apiKey/clientSecret/webhookUrl (and credential URLs
//   under innocuous keys) could publish the author's real secret into a
//   shareable install set; every install would share that bot/database.
// - .micasnap redaction skipped .xml/.txt configs that real egg backup
//   paths carry (7DTD myserver.xml, Terraria serverconfig.txt) and
//   webhook/dsn/auth/license keys, so a "secrets do not travel" file
//   could still carry them to a second service.
// - Panel import confirm never named the target service, never showed
//   the secret/redacted counts the summary already carried, and had no
//   duplicate token/database warning at the point of action (FAQ only).
// - Code/bot clone truth: .micasnap carries only data/, not root code
//   or the token config outside data/ — panel/FAQ said world/plugins.
// - Downloaded backup .tar.gz is not redacted like .micasnap (only
//   .env skipped) but no copy warned against handing it over as a clone.
// - FAQ a20 still promised a recipe "rebuilds the same server".
describe('hunt73 clone/copy adversarial', () => {
  const base = {
    name: 'SMP nhóm mình', baseEggId: 'minecraft-paper',
    runtimeVersion: '26.3', artifacts: [], variables: {},
  };

  test('recipe rejects camelCase secret config keys and credential values', () => {
    for (const configOverrides of [
      { 'plugins/DiscordSRV/config.yml': { BotToken: 'x' } },
      { 'plugins/AuthMe/config.yml': { mySQLPassword: 'x' } },
      { 'plugins/X/config.yml': { apiKey: 'x' } },
      { 'plugins/X/config.yml': { 'api-key': 'x' } },
      { 'plugins/X/config.yml': { clientSecret: 'x' } },
      { 'plugins/X/config.yml': { webhookUrl: 'https://example.com/hook' } },
      { 'plugins/X/config.yml': { 'database-url': 'mysql://user:pass@db.example.com/app' } },
      { 'plugins/X/config.yml': { endpoint: 'https://discord.com/api/webhooks/123456/abcdef' } },
      { 'plugins/X/config.yml': { licenseKey: 'x' } },
      { 'plugins/X/config.yml': { authToken: 'x' } },
    ]) {
      expect(() => parseRecipe({ ...base, configOverrides })).toThrow('invalid recipe');
    }
    // Policy knobs and ordinary config still publish.
    expect(parseRecipe({
      ...base,
      configOverrides: {
        'server.properties': { motd: 'hello', 'max-players': '20' },
        'plugins/AuthMe/config.yml': { 'auth-enabled': 'true', mySQLHost: 'localhost' },
      },
    }).configOverrides['server.properties'].motd).toBe('hello');
  });

  test('snap redaction covers xml/txt configs and webhook/dsn keys', () => {
    const xml = redactSnapConfigText('myserver.xml',
      '<property name="ServerName" value="My Game Host"/>\n'
      + '<property name="ServerPassword" value="hunter2"/>\n'
      + '<property name="TelnetPassword" value="telnet-pass"/>');
    expect(xml?.text).toContain('My Game Host');
    expect(xml?.text).not.toContain('hunter2');
    expect(xml?.text).not.toContain('telnet-pass');
    expect(xml?.redactions).toBe(2);

    const txt = redactSnapConfigText('serverconfig.txt',
      'world=world1\npassword=terraria-pass\nmaxplayers=8');
    expect(txt?.text).not.toContain('terraria-pass');
    expect(txt?.text).toContain('maxplayers=8');

    const yml = redactSnapConfigText('plugins/X/config.yml',
      'webhook-url: https://discord.com/api/webhooks/123456/abcdef\n'
      + 'endpoint: https://discord.com/api/webhooks/999/zzzz\n'
      + 'dsn: postgres://u:p@db.example.com/app\n'
      + 'auth-enabled: true');
    expect(yml?.text).not.toContain('abcdef');
    expect(yml?.text).not.toContain('zzzz');
    expect(yml?.text).not.toContain('postgres://u:p@');
    expect(yml?.text).toContain('auth-enabled: true');
  });

  test('panel import confirm names target, shows secrets, warns duplicate connections', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain('data-server-name={title}');
    expect(game).toContain('msnapPreviewTarget');
    expect(game).toContain('msnapPreviewSecrets');
    expect(game).toContain('data-msnap-code-clone-note');
    const vi = read('src/lib/locales/panel-vi.ts');
    const en = read('src/lib/locales/panel-en.ts');
    expect(vi).toContain('Nhập vào dịch vụ này: {name}');
    expect(vi).toContain('bản sao để thử phải dùng token, bot và database riêng');
    expect(vi).toContain('chỉ mang thư mục data/, không mang code ở thư mục gốc');
    expect(vi).toContain('không được che bí mật như .micasnap');
    expect(vi).toContain('danh sách plugin/mod trong panel không tự quay lại');
    expect(en).toContain('Importing into this service: {name}');
    expect(en).toContain('a test copy needs its own token, bot and database');
    expect(en).toContain('carries only the data/ folder, not the code in the service root');
    expect(en).toContain('not secret-redacted like .micasnap');
    expect(en).toContain('panel plugin/mod list do not roll back');
  });

  test('FAQ recipe/backup/code clone copy states the install-set truth', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).not.toContain('dựng server giống hệt');
    expect(en).not.toContain('rebuilds the same server');
    expect(vi).toContain('cùng bộ cài đặt (egg + plugin/mod + cấu hình, không gồm world/dữ liệu');
    expect(en).toContain('same setup (egg + plugins/mods + config, without world/data from the original server');
    expect(vi).toContain('file .micasnap chỉ mang thư mục data/');
    expect(en).toContain('a .micasnap file carries only the data/ folder');
    expect(vi).toContain('không phải file bàn giao an toàn như .micasnap');
    expect(en).toContain('not a safe handover file like .micasnap');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('Đừng dán token, mật khẩu database, webhook');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('Do not paste your server token, database password, webhook');
  });
});
