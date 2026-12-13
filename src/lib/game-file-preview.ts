export interface GameFileDemoEntry {
  name: string;
  size: string;
  modified: string;
  directory?: boolean;
  mime?: string;
}

const files: Record<string, GameFileDemoEntry[]> = {
  '/': [
    { name: 'plugins', size: '—', modified: '13/11/2026, 20:12', directory: true },
    { name: 'world', size: '—', modified: '13/11/2026, 20:08', directory: true },
    { name: 'config', size: '—', modified: '13/11/2026, 19:46', directory: true },
    { name: 'logs', size: '—', modified: '13/11/2026, 20:14', directory: true },
    { name: 'server.jar', size: '48,6 MB', modified: '12/11/2026, 22:50' },
    { name: 'server.properties', size: '4,1 KB', modified: '13/11/2026, 19:42', mime: 'text/plain' },
    { name: 'paper.yml', size: '9,8 KB', modified: '13/11/2026, 19:39', mime: 'text/yaml' },
    { name: 'eula.txt', size: '12 B', modified: '12/11/2026, 22:48', mime: 'text/plain' },
    { name: 'ops.json', size: '186 B', modified: '13/11/2026, 18:32', mime: 'application/json' },
    { name: 'server-icon.png', size: '14,2 KB', modified: '12/11/2026, 23:16', mime: 'image/png' },
    { name: 'latest.log', size: '16,8 MB', modified: '13/11/2026, 20:14', mime: 'text/plain' },
    { name: 'world-backup-2026-11-12.zip', size: '212,4 MB', modified: '12/11/2026, 23:00' },
    { name: 'whitelist.json', size: '684 B', modified: '11/11/2026, 18:27', mime: 'application/json' },
    { name: 'bukkit.yml', size: '7,1 KB', modified: '13/11/2026, 19:37', mime: 'text/yaml' },
    { name: 'spigot.yml', size: '12,6 KB', modified: '13/11/2026, 19:37', mime: 'text/yaml' },
    { name: 'paper-global.yml', size: '5,3 KB', modified: '12/11/2026, 22:41', mime: 'text/yaml' },
    { name: 'banned-players.json', size: '284 B', modified: '10/11/2026, 18:18', mime: 'application/json' },
    { name: 'usercache.json', size: '1,2 KB', modified: '13/11/2026, 20:10', mime: 'application/json' },
  ],
  '/plugins': [
    { name: 'EssentialsX', size: '—', modified: '13/11/2026, 19:41', directory: true },
    { name: 'LuckPerms', size: '—', modified: '13/11/2026, 19:38', directory: true },
    { name: 'spark', size: '—', modified: '12/11/2026, 21:10', directory: true },
    { name: 'Chunky', size: '—', modified: '13/11/2026, 19:26', directory: true },
    { name: 'Chunky.jar', size: '2,3 MB', modified: '13/11/2026, 19:25' },
    { name: 'ViaVersion.jar', size: '5,2 MB', modified: '12/11/2026, 20:55' },
    { name: 'README.md', size: '356 B', modified: '13/11/2026, 18:02', mime: 'text/markdown' },
  ],
  '/plugins/EssentialsX': [
    { name: 'userdata', size: '—', modified: '13/11/2026, 20:06', directory: true },
    { name: 'config.yml', size: '9,2 KB', modified: '13/11/2026, 19:41', mime: 'text/yaml' },
    { name: 'kits.yml', size: '1,8 KB', modified: '12/11/2026, 22:03', mime: 'text/yaml' },
    { name: 'worth.yml', size: '624 B', modified: '12/11/2026, 22:02', mime: 'text/yaml' },
  ],
  '/plugins/EssentialsX/userdata': [
    { name: '8c26a9d4-player.yml', size: '2,1 KB', modified: '13/11/2026, 20:06', mime: 'text/yaml' },
    { name: '19b4c0a1-player.yml', size: '1,9 KB', modified: '13/11/2026, 18:55', mime: 'text/yaml' },
  ],
  '/plugins/LuckPerms': [
    { name: 'data', size: '—', modified: '13/11/2026, 19:38', directory: true },
    { name: 'config.yml', size: '2,1 KB', modified: '13/11/2026, 19:38', mime: 'text/yaml' },
  ],
  '/plugins/LuckPerms/data': [
    { name: 'luckperms-h2-v2.mv.db', size: '3,8 MB', modified: '13/11/2026, 19:38' },
    { name: 'luckperms-h2-v2.trace.db', size: '—', modified: '13/11/2026, 19:38' },
  ],
  '/plugins/spark': [
    { name: 'config.json', size: '944 B', modified: '12/11/2026, 21:10', mime: 'application/json' },
  ],
  '/plugins/Chunky': [
    { name: 'config.yml', size: '2,8 KB', modified: '13/11/2026, 19:26', mime: 'text/yaml' },
    { name: 'README.md', size: '612 B', modified: '13/11/2026, 19:25', mime: 'text/markdown' },
  ],
  '/world': [
    { name: 'region', size: '—', modified: '13/11/2026, 20:08', directory: true },
    { name: 'data', size: '—', modified: '13/11/2026, 20:08', directory: true },
    { name: 'DIM-1', size: '—', modified: '12/11/2026, 23:40', directory: true },
    { name: 'DIM1', size: '—', modified: '12/11/2026, 23:38', directory: true },
    { name: 'level.dat', size: '6,8 KB', modified: '13/11/2026, 20:08' },
    { name: 'level.dat_old', size: '6,7 KB', modified: '12/11/2026, 20:03' },
    { name: 'session.lock', size: '4 B', modified: '13/11/2026, 20:08' },
  ],
  '/world/region': [
    { name: 'r.0.0.mca', size: '4,2 MB', modified: '13/11/2026, 20:04' },
    { name: 'r.0.-1.mca', size: '3,7 MB', modified: '13/11/2026, 19:52' },
    { name: 'r.-1.0.mca', size: '2,9 MB', modified: '13/11/2026, 19:18' },
  ],
  '/world/data': [
    { name: 'raids.dat', size: '1,4 KB', modified: '13/11/2026, 19:50' },
    { name: 'map_0.dat', size: '3,2 KB', modified: '12/11/2026, 23:02' },
  ],
  '/world/DIM-1': [
    { name: 'region', size: '—', modified: '12/11/2026, 23:40', directory: true },
    { name: 'data', size: '—', modified: '12/11/2026, 23:40', directory: true },
  ],
  '/world/DIM1': [
    { name: 'region', size: '—', modified: '12/11/2026, 23:38', directory: true },
    { name: 'data', size: '—', modified: '12/11/2026, 23:38', directory: true },
  ],
  '/world/DIM-1/region': [
    { name: 'r.0.0.mca', size: '1,1 MB', modified: '12/11/2026, 23:38' },
  ],
  '/world/DIM-1/data': [],
  '/world/DIM1/region': [
    { name: 'r.0.0.mca', size: '2,4 MB', modified: '12/11/2026, 23:36' },
  ],
  '/world/DIM1/data': [],
  '/config': [
    { name: 'paper-global.yml', size: '5,3 KB', modified: '12/11/2026, 22:41', mime: 'text/yaml' },
    { name: 'paper-world-defaults.yml', size: '6,2 KB', modified: '12/11/2026, 22:40', mime: 'text/yaml' },
    { name: 'spigot.yml', size: '12,6 KB', modified: '13/11/2026, 19:37', mime: 'text/yaml' },
    { name: 'bukkit.yml', size: '7,1 KB', modified: '13/11/2026, 19:37', mime: 'text/yaml' },
  ],
  '/logs': [
    { name: 'latest.log', size: '16,8 MB', modified: '13/11/2026, 20:14', mime: 'text/plain' },
    { name: '2026-11-13-1.log.gz', size: '4,1 MB', modified: '13/11/2026, 18:00' },
    { name: 'debug.log', size: '2,3 MB', modified: '13/11/2026, 20:12', mime: 'text/plain' },
  ],
};

const contents: Record<string, string> = {
  '/server.properties': '# DỮ LIỆU MẪU · DEMO\nmotd=Micahost Survival\nserver-port=25565\nmax-players=40\nview-distance=10\nsimulation-distance=8\nonline-mode=true\nwhite-list=false\n',
  '/paper.yml': '# DỮ LIỆU MẪU · DEMO\nsettings:\n  use-alternate-keepalive: true\n  max-tick-time: 60000\nworld-settings:\n  default:\n    mob-spawn-range: 6\n',
  '/eula.txt': '# DỮ LIỆU MẪU · DEMO\neula=true\n',
  '/ops.json': '[\n  {\n    "uuid": "8c26a9d4-0000-4000-9000-000000000001",\n    "name": "BuilderOne",\n    "level": 4,\n    "bypassesPlayerLimit": false\n  }\n]\n',
  '/whitelist.json': '[\n  { "uuid": "19b4c0a1-0000-4000-9000-000000000002", "name": "MapleFox" },\n  { "uuid": "a63d72f0-0000-4000-9000-000000000003", "name": "CloudRin" }\n]\n',
  '/latest.log': '[20:12:02] [Server thread/INFO]: Done (4.821s)! For help, type "help"\n[20:12:14] [Server thread/INFO]: MapleFox joined the game\n[20:13:08] [Server thread/INFO]: Saved the game\n[20:14:21] [Server thread/INFO]: CloudRin joined the game\n',
  '/plugins/README.md': '# Plugin folder · demo\n\nCác mục trong thư mục này là dữ liệu minh họa. Mở tệp cấu hình để xem mẫu nội dung; không có plugin nào được tải từ server thật.\n',
  '/plugins/EssentialsX/config.yml': '# DỮ LIỆU MẪU · DEMO\nteleport-safety: true\nspawn-on-join: true\nupdate-check: false\nlocale: en\n',
  '/plugins/EssentialsX/kits.yml': '# DỮ LIỆU MẪU · DEMO\nbuilder:\n  delay: 86400\n  items:\n    - stone 64\n    - torch 32\n',
  '/plugins/EssentialsX/worth.yml': '# DỮ LIỆU MẪU · DEMO\nstone: 1.0\niron_ingot: 8.0\ndiamond: 120.0\n',
  '/plugins/LuckPerms/config.yml': '# DỮ LIỆU MẪU · DEMO\nserver: survival\nuse-server-uuid-cache: true\ninclude-global: true\n',
  '/plugins/spark/config.json': '{\n  "enabled": true,\n  "sampling-interval-ticks": 20,\n  "memory-inspection": true\n}\n',
  '/plugins/Chunky/config.yml': '# DỮ LIỆU MẪU · DEMO\nlanguage: en\nmax-tasks: 1\ncancel-on-leave: true\nselection:\n  shape: square\n  center-x: 0\n  center-z: 0\n',
  '/plugins/Chunky/README.md': '# Chunky · demo\n\nCấu hình minh họa cho việc tải trước chunk của bản đồ. Tệp này chỉ dùng để xem giao diện.',
  '/config/paper-global.yml': '# DỮ LIỆU MẪU · DEMO\nchunk-loading:\n  autoconfig-send-distance: true\n  player-max-chunk-send-rate: 75\n',
  '/config/paper-world-defaults.yml': '# DỮ LIỆU MẪU · DEMO\nchunks:\n  auto-save-interval: default\n  max-auto-save-chunks-per-tick: 8\n',
  '/config/spigot.yml': '# DỮ LIỆU MẪU · DEMO\nsettings:\n  timeout-time: 60\n  restart-on-crash: true\n',
  '/config/bukkit.yml': '# DỮ LIỆU MẪU · DEMO\nspawn-limits:\n  monsters: 70\n  animals: 10\n',
  '/logs/debug.log': '[20:11:58] [Server thread/DEBUG]: Preparing spawn area: 100%\n[20:12:02] [Server thread/INFO]: Startup complete\n',
  '/bukkit.yml': '# DỮ LIỆU MẪU · DEMO\nsettings:\n  allow-end: true\n  connection-throttle: 4000\nspawn-limits:\n  monsters: 70\n  animals: 10\n',
  '/spigot.yml': '# DỮ LIỆU MẪU · DEMO\nsettings:\n  timeout-time: 60\n  restart-on-crash: true\nworld-settings:\n  default:\n    merge-radius:\n      item: 2.5\n',
  '/paper-global.yml': '# DỮ LIỆU MẪU · DEMO\nchunk-loading:\n  autoconfig-send-distance: true\n  player-max-chunk-send-rate: 75\n',
  '/paper-world-defaults.yml': '# DỮ LIỆU MẪU · DEMO\nchunks:\n  auto-save-interval: default\n  max-auto-save-chunks-per-tick: 8\n',
  '/banned-players.json': '[\n  { "uuid": "a0f2ce10-0000-4000-9000-000000000004", "name": "OldGriefer", "created": "2026-11-10 18:18:00 +0000", "source": "Server", "reason": "Griefing" }\n]\n',
  '/usercache.json': '[\n  { "name": "MapleFox", "uuid": "19b4c0a1-0000-4000-9000-000000000002", "expiresOn": "2026-12-13 20:10:00 +0000" },\n  { "name": "CloudRin", "uuid": "a63d72f0-0000-4000-9000-000000000003", "expiresOn": "2026-12-13 20:10:00 +0000" }\n]\n',
  '/logs/latest.log': '[20:12:02] [Server thread/INFO]: Done (4.821s)! For help, type "help"\n[20:12:14] [Server thread/INFO]: MapleFox joined the game\n[20:13:08] [Server thread/INFO]: Saved the game\n[20:14:21] [Server thread/INFO]: CloudRin joined the game\n',
  '/plugins/EssentialsX/userdata/8c26a9d4-player.yml': '# DỮ LIỆU MẪU · DEMO\nlast-account-name: BuilderOne\nlast-location:\n  world: world\n  x: 142.5\n  y: 68.0\n  z: -83.5\n',
  '/plugins/EssentialsX/userdata/19b4c0a1-player.yml': '# DỮ LIỆU MẪU · DEMO\nlast-account-name: MapleFox\nlast-location:\n  world: world\n  x: -24.0\n  y: 72.0\n  z: 310.5\n'
};

function normalizePath(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/').filter(Boolean);
  return parts.length ? `/${parts.join('/')}` : '/';
}

export function getGameFileDemoEntries(directory: string): GameFileDemoEntry[] {
  return files[normalizePath(directory)] ?? [];
}


export function formatGameFileModified(value: string, locale: string): string {
  const match = value.match(/^(\d{2})\/(\d{2})\/(\d{4}),\s*(\d{2}):(\d{2})$/);
  if (!match) return value;

  const [, day, month, year, hour, minute] = match;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:00+07:00`);
  return date.toLocaleString(locale, {
    day: '2-digit',
    month: locale === 'en-US' ? 'short' : '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: locale === 'en-US',
    timeZone: 'Asia/Ho_Chi_Minh',
  });
}

export function formatGameFileSize(value: string, locale: string): string {
  return locale === 'en-US' ? value.replace(/(\d),(\d)(?=\s*(?:B|KB|MB|GB|TB)$)/, '$1.$2') : value;
}

export function getGameFileDemoContent(path: string): string | null {
  const raw = contents[normalizePath(path)] ?? null;
  if (!raw || typeof document === 'undefined' || document.documentElement.lang !== 'en') return raw;
  return raw
    .replace('# DỮ LIỆU MẪU · DEMO', '# SAMPLE DATA · DEMO')
    .replace(
      'Các mục trong thư mục này là dữ liệu minh họa. Mở tệp cấu hình để xem mẫu nội dung; không có plugin nào được tải từ server thật.',
      'Entries in this folder are illustrative sample data. Open a config file to view sample contents; no real plugins are loaded.'
    )
    .replace(
      'Cấu hình minh họa cho việc tải trước chunk của bản đồ. Tệp này chỉ dùng để xem giao diện.',
      'Sample configuration for world chunk pre-generation. This file is for UI preview only.'
    );
}
