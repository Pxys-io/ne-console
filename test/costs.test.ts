import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COSTS, HEALTH, page, read } from '../src/costs.ts';
import { text } from '../src/text.ts';

const now = new Date('2026-12-24T18:00:00Z');
const generated_utc = '2026-12-24T17:00:00Z';
const pass = { generated_utc, reconciliation: 'pass', aws_ledger_usd: 217, aws_reference_usd: 217, aws_gap_usd: 0 };

async function tile(record?: string, ledgerAvailable = true) {
  const found = await read({
    list: async () => [],
    get: async (key) => {
      if (key === COSTS && ledgerAvailable) return JSON.stringify({ generated_utc, rows: [{ line_id: 'total' }] });
      if (key === HEALTH && record !== undefined) return record;
      throw new Error('missing object');
    },
  });
  return text(page(found, now))
    .split('\n')
    .find((line) => line.startsWith('- Matches the AWS bill:'));
}

test('a failed reconciliation shows no in red even when the rounded totals look equal', async () => {
  const totals = `ledger $${pass.aws_ledger_usd}, AWS $${pass.aws_reference_usd}`;
  const gap = 12;
  assert.equal(
    await tile(JSON.stringify(pass)),
    `- Matches the AWS bill: yes (${totals}, gap $${pass.aws_gap_usd}) [GREEN]`,
  );
  assert.equal(
    await tile(
      JSON.stringify({ ...pass, reconciliation: 'fail', aws_ledger_usd: pass.aws_ledger_usd + 0.25, aws_gap_usd: gap }),
    ),
    `- Matches the AWS bill: no (${totals}, gap $${gap}) [RED]`,
  );
});

test('a missing, unreadable, incomplete or stale AWS bill check never shows yes', async () => {
  const cases = [
    [undefined, 'could not be read'],
    ['not JSON', 'could not be read'],
    [JSON.stringify({ ...pass, aws_gap_usd: undefined }), 'lacks aws_gap_usd'],
    [JSON.stringify({ ...pass, reconciliation: 'other' }), 'has no valid reconciliation'],
    [JSON.stringify({ ...pass, generated_utc: undefined, ran_at: generated_utc }), 'has no valid generated_utc'],
    [JSON.stringify({ ...pass, generated_utc: '2026-12-23T12:00:00Z', ran_at: generated_utc }), 'is out of date'],
  ] as const;
  for (const [record, reason] of cases)
    assert.equal(await tile(record), `- Matches the AWS bill: unknown (The AWS bill check ${reason}.) [GREY]`);
});

test('an unreadable ledger table does not hide the reason the AWS bill match is unknown', async () => {
  assert.equal(
    await tile(undefined, false),
    '- Matches the AWS bill: unknown (The AWS bill check could not be read.) [GREY]',
  );
});
