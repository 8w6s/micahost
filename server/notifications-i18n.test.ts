import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-notif-i18n-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const { bilingualEmail } = await import('./notifications');

test('bilingualEmail composes VI/EN subject and separated body', () => {
  const mail = bilingualEmail(
    'Buổi chơi sắp hết giờ (còn ~15 phút)',
    'Your play session ends in ~15 minutes',
    'Nội dung tiếng Việt.',
    'English body.',
  );
  expect(mail.subject).toBe('Buổi chơi sắp hết giờ (còn ~15 phút) / Your play session ends in ~15 minutes');
  expect(mail.body).toBe('Nội dung tiếng Việt.\n\n---\nEnglish body.');
});
