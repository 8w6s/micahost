import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { buildDomainGuide } from './domain-guide';

test('origin-IP: minecraft without micahost subdomain gets no address record', () => {
  const g = buildDomainGuide({ mode: 'minecraft', host: '203.0.113.10', port: 25571 });
  expect(g.records).toEqual([]);
  expect(JSON.stringify(g)).not.toContain('203.0.113.10');
  expect(g.joinAddress).toBe('play.<tên-miền-của-bạn>');
});

test('minecraft with claimed micahost subdomain: CNAME alias, SRV targets fqdn', () => {
  const g = buildDomainGuide({
    mode: 'minecraft', host: '203.0.113.10', port: 25571,
    micahostFqdn: 'survival.play.micahost.space',
  });
  expect(g.records[0]).toMatchObject({ type: 'CNAME', value: 'survival.play.micahost.space' });
  expect(g.records[1].value).toBe('0 5 25571 survival.play.micahost.space');
  expect(JSON.stringify(g)).not.toContain('203.0.113.10');
});

test('other game: no SRV, port stays in join address, raw host never emitted', () => {
  const g = buildDomainGuide({ mode: 'game', host: 'sg1.nodes.example.gg', port: 7777 });
  expect(g.records).toEqual([]);
  expect(JSON.stringify(g)).not.toContain('sg1.nodes.example.gg');
  expect(g.joinAddress).toBe('play.<tên-miền-của-bạn>:7777');
});

test('web/api: CNAME to micahost fqdn + ownership TXT', () => {
  const g = buildDomainGuide({ mode: 'web', micahostFqdn: 'app.micahost.space', port: 3000 });
  expect(g.records.map((r) => r.type)).toEqual(['CNAME', 'TXT']);
  expect(g.records[1].name).toBe('_micahost-verify.app');
});

test('web without fqdn: TXT only, never A to node IP', () => {
  const g = buildDomainGuide({ mode: 'web', host: '198.51.100.7' });
  expect(g.records.map((r) => r.type)).toEqual(['TXT']);
  expect(JSON.stringify(g)).not.toContain('198.51.100.7');
  expect(buildDomainGuide({ mode: 'minecraft' }).records).toEqual([]);
});
