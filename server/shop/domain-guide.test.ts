import { expect, test } from 'bun:test';
import { buildDomainGuide } from './domain-guide';

test('minecraft on shared NAT IP: A + SRV with assigned port', () => {
  const g = buildDomainGuide({ mode: 'minecraft', host: '203.0.113.10', port: 25571 });
  expect(g.records.map((r) => r.type)).toEqual(['A', 'SRV']);
  expect(g.records[0]).toMatchObject({ name: 'play', value: '203.0.113.10' });
  expect(g.records[1]).toMatchObject({
    name: '_minecraft._tcp.play',
    value: '0 5 25571 play.<tên-miền-của-bạn>',
  });
  expect(g.sharedHost).toBe(true);
  expect(g.joinAddress).toBe('play.<tên-miền-của-bạn>');
});

test('minecraft with claimed micahost subdomain: CNAME alias, SRV targets fqdn', () => {
  const g = buildDomainGuide({
    mode: 'minecraft', host: '203.0.113.10', port: 25571,
    micahostFqdn: 'survival.play.micahost.space',
  });
  expect(g.records[0]).toMatchObject({ type: 'CNAME', value: 'survival.play.micahost.space' });
  expect(g.records[1].value).toBe('0 5 25571 survival.play.micahost.space');
});

test('other game: no SRV, port stays in join address', () => {
  const g = buildDomainGuide({ mode: 'game', host: 'sg1.nodes.example.gg', port: 7777 });
  expect(g.records.map((r) => r.type)).toEqual(['CNAME']);
  expect(g.joinAddress).toBe('play.<tên-miền-của-bạn>:7777');
});

test('web/api: CNAME to micahost fqdn + ownership TXT', () => {
  const g = buildDomainGuide({ mode: 'web', micahostFqdn: 'app.micahost.space', port: 3000 });
  expect(g.records.map((r) => r.type)).toEqual(['CNAME', 'TXT']);
  expect(g.records[1].name).toBe('_micahost-verify.app');
});

test('web without fqdn falls back to A; unassigned host yields TXT only', () => {
  expect(buildDomainGuide({ mode: 'web', host: '198.51.100.7' }).records[0].type).toBe('A');
  expect(buildDomainGuide({ mode: 'web' }).records.map((r) => r.type)).toEqual(['TXT']);
  expect(buildDomainGuide({ mode: 'minecraft' }).records).toEqual([]);
});
