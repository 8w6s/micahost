/**
 * Staff panel-action audit detail (bughunt4 M1).
 *
 * Every non-owner panel action (destructive file ops, console command,
 * shell exec, snapshot/backup, VNC minting, power, …) plus sensitive
 * reads (file content, logs) is recorded against the service with the
 * actor and the target, so a compromised or rogue limited-staff account
 * leaves a trail. Detail is extracted from the request body generically;
 * command text is truncated because it can carry customer secrets.
 */

const SENSITIVE_GET_ACTIONS = new Set(['file', 'files', 'files-list', 'files-read', 'config', 'logs', 'snap-export', 'game-backup-download']);

export function shouldAuditPanelAction(
  method: string,
  action: string,
  actorId: number,
  ownerId: number,
): boolean {
  if (actorId === ownerId) return false;
  if (method === 'POST') return !action.startsWith('sleep-');
  if (method === 'GET') return SENSITIVE_GET_ACTIONS.has(action);
  return false;
}

const clean = (value: unknown, max = 120): string =>
  typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, max) : '';

export function panelAuditDetail(
  action: string,
  body: Record<string, unknown> | null,
  url: URL,
): string {
  const parts: string[] = [];
  // Bughunt16: cmd first — padding dir/path fields must not push the
  // exec/command text past the 180-char audit truncation.
  if (action === 'command' || action === 'exec') {
    const command = clean(body?.command, 160);
    if (command) parts.push(`cmd=${command}`);
  }
  const directory = clean(body?.directory) || clean(url.searchParams.get('directory') ?? '');
  if (directory) parts.push(`dir=${directory}`);
  const file = clean(body?.file) || clean(body?.path) || clean(url.searchParams.get('file') ?? '')
    || clean(url.searchParams.get('path') ?? '');
  if (file) parts.push(`path=${file}`);
  if (Array.isArray(body?.files)) {
    const names = body.files
      .map((entry) => typeof entry === 'string'
        ? clean(entry, 80)
        : clean((entry as Record<string, unknown> | null)?.file, 80))
      .filter(Boolean)
      .slice(0, 10);
    if (names.length) {
      parts.push(`files=${names.join(',')}${body.files.length > names.length ? `,+${body.files.length - names.length}` : ''}`);
    }
  }
  const from = clean(body?.from);
  const to = clean(body?.to);
  if (from || to) parts.push(`rename=${from}->${to}`);
  const name = clean(body?.name) || clean(url.searchParams.get('name') ?? '');
  if (name && (action.startsWith('snapshot') || action === 'file-folder' || action.startsWith('subdomain-')
    || action === 'world-import' || action === 'world-preview'
    || action === 'snap-import' || action === 'snap-preview')) parts.push(`name=${name}`);
  const volid = clean(body?.volid, 160);
  if (volid) parts.push(`volid=${volid}`);
  const signal = clean(body?.signal, 20);
  if (signal) parts.push(`signal=${signal}`);
  if (action.startsWith('addons-')) {
    const source = clean(body?.source, 20);
    const kind = clean(body?.kind, 20);
    const project = clean(body?.projectId, 80);
    const version = clean(body?.versionId, 80);
    const installId = clean(body?.installId, 80);
    if (source || kind || project) parts.push(`addon=${source}/${kind}/${project}${version ? `@${version}` : ''}`);
    if (installId) parts.push(`install=${installId.slice(0, 8)}`);
  }
  return parts.join(' ').slice(0, 180);
}

export function panelAuditNote(
  action: string,
  actorId: number,
  ownerId: number,
  detail: string,
): string {
  return `Panel ${action} bởi nhân sự #${actorId} trên dịch vụ của khách #${ownerId}${detail ? ` · ${detail}` : ''}`
    .slice(0, 240);
}
