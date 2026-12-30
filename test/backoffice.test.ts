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

test('a waiting record over two days old is out of date but still shows its items', async () => {
  const old = new Date(now.getTime() - 3 * 86_400_000).toISOString();
  const queue = [
    { review: 'break', headline: 'Old break' },
    { review: 'audit', headline: 'Old audit' },
    { review: 'other', headline: 'Old other' },
  ];
  const found = await read(store({ [WAITING]: JSON.stringify({ generated_at: old, queue }) }), now);
  const html = page(found, now);
  assert.match(html, /out of date.*written/i);
  assert.match(html, /Old break/);
  assert.match(html, /Old audit/);
  assert.match(html, /Old other/);
});

test('an unconfigured store never reads as an empty decided list', async () => {
  const html = page(await read(undefined, now), now);
  assert.match(html, /decided records are not known/i);
  assert.doesNotMatch(html, /No decisions are recorded/);
  assert.match(html, /some records are not known/i);
});

test('the 200-record cap fetches at most 200 and keeps the newest decided_at, not the last keys', async () => {
  const files: Record<string, string> = {};
  for (let at = 0; at < 200; at += 1) {
    const hour = String(Math.floor(at / 60)).padStart(2, '0');
    const minute = String(at % 60).padStart(2, '0');
    files[`${DECIDED}2026-12-30/z${String(at).padStart(3, '0')}.json`] = JSON.stringify({
      decided_at: `2026-12-29T${hour}:${minute}:00Z`,
      verdict: `old-${at}`,
    });
  }
  files[`${DECIDED}2026-12-30/aaa.json`] = JSON.stringify({
    decided_at: '2026-12-30T11:00:00Z',
    verdict: 'newest-aaa',
  });
  let decisionReads = 0;
  const found = await read(
    {
      list: async (prefix) =>
        Object.keys(files)
          .filter((key) => key.startsWith(prefix))
          .map((key) => ({ key, modified: now })),
      get: async (key) => {
        if (key.startsWith(DECIDED)) decisionReads += 1;
        if (!(key in files)) throw new Error('NoSuchKey');
        return files[key] as string;
      },
    },
    now,
  );
  const html = page(found, now);
  assert.ok(decisionReads <= 200, `read ${decisionReads} decisions`);
  assert.match(html, /Verdict: newest-aaa/);
  assert.doesNotMatch(html, /Verdict: old-0</);
});

test('malformed entries are unknown, valid ones kept', async () => {
  const waiting = {
    generated_at: now.toISOString(),
    queue: [{ review: 'break', headline: 'Good break' }, null, 'bad', {}, { review: 'break' }, { review: 'audit' }],
  };
  const files = {
    [WAITING]: JSON.stringify(waiting),
    [`${DECIDED}2026-12-30/good.json`]: JSON.stringify({ decided_at: '2026-12-30T10:00:00Z', verdict: 'good' }),
    [`${DECIDED}2026-12-30/empty.json`]: '{}',
    [`${DECIDED}2026-12-30/undated.json`]: JSON.stringify({ verdict: 'undated' }),
  };
  const html = page(await read(store(files), now), now);
  assert.match(html, /Good break/);
  assert.match(html, /Verdict: good/);
  assert.match(html, /Some waiting items are not known/);
  assert.match(html, /Some decided records are not known/);
  assert.match(html, /some records are not known/);
  assert.doesNotMatch(html, /records are current/);
  assert.doesNotMatch(html, /<pre>\{\}<\/pre>/);
  assert.doesNotMatch(html.slice(0, html.indexOf('Decided, newest first')), /<h3>\(untitled\)<\/h3>/);
});

test('a decision with only decided_at is unknown, never an untitled decision', async () => {
  const files = {
    [WAITING]: JSON.stringify({ generated_at: now.toISOString(), queue: [] }),
    [`${DECIDED}2026-12-30/incomplete.json`]: JSON.stringify({ decided_at: '2026-12-30T10:00:00Z' }),
  };
  const html = page(await read(store(files), now), now);
  assert.match(html, /decided records are not known/i);
  assert.doesNotMatch(html, /No decisions are recorded/);
  assert.doesNotMatch(html, /<h3>\(untitled\)<\/h3>/);
});

test('bare dates and impossible days do not establish freshness or order', async () => {
  const bare = page(
    await read(
      store({
        [WAITING]: JSON.stringify({
          generated_at: '2026-12-30',
          queue: [{ review: 'break', headline: 'Shown' }],
        }),
      }),
      now,
    ),
    now,
  );
  assert.match(bare, /lacks generated_at/);
  assert.doesNotMatch(bare, /records are current/);
  const impossible = page(
    await read(
      store({
        [WAITING]: JSON.stringify({
          generated_at: '2026-02-30T10:00:00Z',
          queue: [],
        }),
        [`${DECIDED}2026-12-30/bad-day.json`]: JSON.stringify({
          decided_at: '2026-02-30T10:00:00Z',
          verdict: 'never',
        }),
        [`${DECIDED}2026-12-30/bare.json`]: JSON.stringify({
          decided_at: '2026-12-30',
          verdict: 'bare',
        }),
      }),
      now,
    ),
    now,
  );
  assert.match(impossible, /lacks generated_at/);
  assert.match(impossible, /Some decided records are not known/);
  assert.doesNotMatch(impossible, /never|bare/);
  assert.doesNotMatch(impossible, /records are current/);
});

test('a decided record that cannot be read is not an empty list', async () => {
  const files = {
    [WAITING]: JSON.stringify({ generated_at: now.toISOString(), queue: [] }),
    [`${DECIDED}2026-12-30/empty.json`]: '{}',
  };
  const html = page(await read(store(files), now), now);
  assert.match(html, /decided records are not known/i);
  assert.doesNotMatch(html, /No decisions are recorded/);
});

test('the waiting record is judged by its own generated_at, not valid_until', async () => {
  const old = new Date(now.getTime() - 4 * 86_400_000).toISOString();
  const future = new Date(now.getTime() + 4 * 86_400_000).toISOString();
  const queue = [{ review: 'break', headline: 'Old' }];
  const oldPage = page(
    await read(store({ [WAITING]: JSON.stringify({ generated_at: old, valid_until: future, queue }) }), now),
    now,
  );
  assert.match(oldPage, /out of date.*written/i);
  assert.match(oldPage, /some records are not known/i);
  const undated = page(await read(store({ [WAITING]: JSON.stringify({ valid_until: future, queue }) }), now), now);
  assert.match(undated, /lacks generated_at/);
  assert.doesNotMatch(undated, /records are current/);
});

test('a missing decided list is never current beside a readable waiting record', () => {
  const waiting = { generated_at: now.toISOString(), queue: [] };
  const missing = page({ waiting }, now);
  assert.match(missing, /decided records are not known/i);
  assert.doesNotMatch(missing, /records are current/);
  const partial = page(
    { waiting, decided: [], problems: ['The decided records are not known: they could not be read.'] },
    now,
  );
  assert.match(partial, /decided records are not known/i);
  assert.doesNotMatch(partial, /No decisions are recorded/);
});
