import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DECIDED, page, read, WAITING } from '../src/backoffice.ts';
import type { S3 } from '../src/s3.ts';

const now = new Date('2026-12-30T12:00:00Z');
const store = (files: Record<string, string>): S3 => {
  const keys = Object.keys(files);
  return {
    list: async (prefix) => keys.filter((key) => key.startsWith(prefix)).map((key) => ({ key, modified: now })),
    get: async (key) => {
      if (!(key in files)) throw new Error('NoSuchKey');
      return files[key] as string;
    },
  };
};

test('breaks and audits wait apart, oldest first, unknown review raw and script escaped', async () => {
  const queue = [
    { review: 'break', headline: 'Newer break', age_trading_days: 1, what_checked: 'seen' },
    {
      review: 'break',
      headline: 'Older break',
      age_trading_days: 3,
      what_checked: '<script>alert(1)</script>',
      tier3: { approval_journal: 'posts' },
      trading_day: '2026-12-24',
    },
    { review: 'audit', headline: 'An audit', rule_clear: { rule_id: 'r1', approval_journal: 'confirms' } },
    { review: 'other', headline: 'Month end', custom: 'raw-value' },
  ];
  const decision = (at: string, verdict: string) => JSON.stringify({ decided_at: at, verdict });
  const decisions = {
    [`${DECIDED}2026-12-30/newer-day.json`]: decision('2026-12-28T10:00:00Z', 'older'),
    [`${DECIDED}2026-12-29/older-day.json`]: decision('2026-12-29T10:00:00Z', 'newest'),
    [`${DECIDED}2026-01-01/old.json`]: decision('2026-01-01T10:00:00Z', 'too old'),
  };
  const found = await read(
    store({ [WAITING]: JSON.stringify({ generated_at: now.toISOString(), queue }), ...decisions }),
    now,
  );
  const html = page(found, now);
  assert.ok(html.indexOf('Older break') < html.indexOf('Newer break'));
  assert.match(html, /What the check saw: &#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /Rule being audited: r1/);
  assert.match(html, /Confirming would post: confirms/);
  assert.match(html, /Other items waiting[\s\S]*Month end[\s\S]*raw-value/);
  assert.ok(html.indexOf('newest') < html.indexOf('older'));
  assert.doesNotMatch(html, /too old/);
});

test('a missing waiting record says not known, never an empty queue', async () => {
  const found = await read(store({}), now);
  const html = page(found, now);
  assert.match(html, /not known/i);
  assert.doesNotMatch(html, /No breaks are waiting|No audits are waiting/);
});

test('a waiting record over two days old is out of date with its reason', async () => {
  const old = new Date(now.getTime() - 3 * 86_400_000).toISOString();
  const found = await read(
    store({ [WAITING]: JSON.stringify({ generated_at: old, queue: [{ review: 'break', headline: 'Old' }] }) }),
    now,
  );
  assert.match(page(found, now), /out of date.*written/i);
});
