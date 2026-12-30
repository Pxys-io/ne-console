import assert from 'node:assert/strict';
import { test } from 'node:test';
import { page, type Read, read } from '../src/crucible.ts';
import type { S3 } from '../src/s3.ts';

const NOW = new Date('2026-12-23T15:00:00Z');
const empty = (): Read => ({ reconciliations: [], champions: [], problems: [] });
const render = (found: Read): string => page(found, 'none', NOW);
test('a missing trading record says not known, not that nothing happened', () => {
  const out = render(empty());
  assert.match(out, /The latest trading day/);
  assert.match(out, /Not known: the latest orders record could not be read\./);
  assert.match(out, /Not known: the latest broker statement could not be read\./);
  assert.match(out, /Not known: the latest reconciliation record could not be read\./);
  assert.doesNotMatch(out, /No orders in the latest session\./);
});
test('a newest day older than four calendar days is out of date with its day', () => {
  const found = empty();
  found.orders = { trading_day: '2026-12-18', calendar_date: '2026-12-18', orders: [] };
  found.positions = { statement_day: '2026-12-18', positions: [], cash: 100 };
  found.reconciliations = [{ trading_day: '2026-12-18', clean: true, breaks: [] }];
  const out = render(found);
  assert.match(out, /The latest orders record is out of date: its day is 2026-12-18\./);
  assert.match(out, /The latest broker statement is out of date: its day is 2026-12-18\./);
  assert.match(out, /The latest reconciliation is out of date: its day is 2026-12-18\./);
});
test('the latest day shows its orders, holdings, cash and breaks with markup escaped', () => {
  const found = empty();
  const order = { symbol: '<script>alert(1)</script>', side: 'buy', quantity: 10 };
  Object.assign(order, { decision_price: 100, fill_price: 100.5, filled_quantity: 8, shortfall_bps: 50 });
  found.orders = { calendar_date: '2026-12-23', orders: [order] };
  const positions = [{ symbol: '<script>hold</script>', shares: 4 }];
  found.positions = { statement_day: '2026-12-23', positions, cash: 1200 };
  found.reconciliations = [{ trading_day: '2026-12-23', clean: false }];
  const breaks = [{ symbol: '<script>brk</script>', field: 'shares', side: 'broker', difference: 2 }];
  found.breaks = { trading_day: '2026-12-23', breaks };
  const out = render(found);
  assert.ok(!out.includes('<script>'));
  assert.ok(out.includes('&#60;script&#62;alert(1)&#60;/script&#62;'));
  assert.match(out, /The books do not match the broker on 2026-12-23\./);
  assert.match(out, /\$1,200/);
  assert.match(out, /Decision price/);
  assert.match(out, /What did not match/);
});
test('an unreadable record from S3 reads not known, never empty', async () => {
  const store: S3 = {
    list: async (prefix) => [{ key: `${prefix}2026-12-23.json`, modified: NOW }],
    get: async () => Promise.reject(new Error('S3 refused')),
  };
  const out = render(await read(store, store));
  assert.match(out, /Not known: the latest orders record could not be read\./);
  assert.match(out, /Not known: the latest broker statement could not be read\./);
  assert.match(out, /Not known: the reconciliation record for 2026-12-23 could not be read\./);
});
