import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, plans } from '../src/cycle.ts';

const now = new Date('2026-12-28T18:00:00Z');
const at = '2026-12-28T17:50:00Z';
const row = (item: string, more: Record<string, unknown> = {}) => ({
  table: 'cycle',
  milestone: '7-day plan 2026-12-28',
  starts: '2026-12-28T16:00:00Z',
  due: '2027-01-03',
  item,
  url: `https://github.com/o/r/issues/${item.split('#')[1]}`,
  track: 'plans#1',
  state: 'open',
  closed_at: null,
  added: false,
  ...more,
});
const read = (...rows: unknown[]) => plans({ generated_utc: at, rows }, now);

test("a record the ledger's contract doesn't allow is not known as a whole, never scored in part", () => {
  const bad: [string, unknown[]][] = [
    ['a bare date as a start', [row('a#1'), row('a#2', { starts: '2026-12-28' })]],
    ['an impossible date', [row('a#1', { due: '2027-02-30' })]],
    ['a due time instead of a day', [row('a#1', { due: '2027-01-03T07:59:59Z' })]],
    ['an impossible start', [row('a#1', { starts: '2026-02-30T16:00:00Z' })]],
    ['a missing start', [row('a#1'), row('a#2', { starts: undefined })]],
    ['a blank milestone', [row('a#1', { milestone: '   ' })]],
    ['the same item twice', [row('a#1'), row('a#1', { url: '' })]],
    ['the same issue under two names', [row('a#1'), row('b#1', { url: row('a#1').url })]],
    ['one milestone with two starts', [row('a#1'), row('a#2', { starts: '2026-12-28T17:00:00Z' })]],
    ['two milestones with one start', [row('a#1'), row('a#2', { milestone: 'other' })]],
    ['finished with no close time', [row('a#1', { state: 'finished' })]],
    ['closed after the record was written', [row('a#1', { state: 'finished', closed_at: '2026-12-28T17:59:00Z' })]],
    ['an unknown state', [row('a#1', { state: 'done' })]],
    ['a blank track', [row('a#1', { track: ' ' })]],
  ];
  for (const [why, rows] of bad) {
    const found = read(...rows);
    assert.ok(found.problem, why);
    assert.equal(found.plans.length, 0, why);
  }
});

test('the plan in force is the newest started one, and next week made early waits for its start', () => {
  const found = read(
    row('a#1', { milestone: 'last', starts: '2026-12-21T16:00:00Z', due: '2026-12-27' }),
    row('a#2'),
    row('a#3', { milestone: 'next', starts: '2027-01-04T16:00:00Z', due: '2027-01-10' }),
  );
  assert.equal(found.problem, undefined);
  const { plan, previous } = current(found, now);
  assert.equal(plan?.name, '7-day plan 2026-12-28');
  assert.equal(previous?.name, 'last');
});
