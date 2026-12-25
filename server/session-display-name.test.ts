import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.MICAHOST_DB = join(tmpdir(), `micahost-display-name-${crypto.randomUUID()}.sqlite`);
const { shortDisplayName } = await import('./session-rental');

test('guest payer name keeps surname + given name, drops middle names', () => {
  expect(shortDisplayName('Vũ Khánh Linh')).toBe('Vũ Linh');
  expect(shortDisplayName('Nguyễn Văn An')).toBe('Nguyễn An');
  expect(shortDisplayName('Trần Tuấn Kiệt')).toBe('Trần Kiệt');
});

test('short names pass through, empty falls back', () => {
  expect(shortDisplayName('Linh')).toBe('Linh');
  expect(shortDisplayName('Vũ Linh')).toBe('Vũ Linh');
  expect(shortDisplayName('  ')).toBe('Khách mời');
  expect(shortDisplayName('  Phạm   Linh  Chi ')).toBe('Phạm Chi');
});
