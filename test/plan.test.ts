import assert from 'node:assert/strict';
import { test } from 'node:test';
import { page } from '../src/plan.ts';
import { text } from '../src/text.ts';

const GOOD = '#d7f5dd';
const now = new Date('2026-12-28T18:00:00Z');
const at = new Date(now.getTime() - 600_000).toISOString();
const ledger = { status: 'ok', ran_at: at, valid_until: new Date(now.getTime() + 3_600_000).toISOString() };
const track = (id: string, due: string) => ({ table: 'track', track: id, title: id, state: 'open', due });
const item = (id: string, of: string, state: string, order: number) => ({
  table: 'item',
  track: of,
  item: id,
  title: id,
  state,
  order,
  moved_at: at,
});
const tone = (html: string) => /<p class="verdict" style="background:([^"]+)"/.exec(html)?.[1];

test('a track with no item in progress, or past its due date, is named and never green', () => {
  const html = page(
    {
      ledger,
      plan: {
        generated_utc: at,
        rows: [
          track('plans#1', '2027-01-03'),
          item('praxis#5', 'plans#1', 'in progress', 1),
          track('plans#2', '2027-01-03'),
          item('gen#7', 'plans#2', 'not started', 1),
          track('plans#3', '2026-12-27'),
          item('lib#9', 'plans#3', 'in progress', 1),
        ],
      },
    },
    now,
  );
  assert.notEqual(tone(html), GOOD);
  assert.match(html, /2 moving, 1 stalled, 1 past due/);
  assert.match(html, /no item in progress/);
  assert.match(html, /past due 2026-12-27/);
  assert.match(html, /gen#7/);
});

test('an empty plan, or a ledger that does not balance, never reads as every track moving', () => {
  const empty = page({ ledger, plan: { generated_utc: at, rows: [] } }, now);
  assert.notEqual(tone(empty), GOOD);
  assert.match(empty, /No track is open/);
  const unbalanced = page(
    {
      ledger: { ...ledger, status: 'attention', summary: 'does not balance: praxis#5' },
      plan: { generated_utc: at, rows: [track('plans#1', ''), item('praxis#5', 'plans#1', 'in progress', 1)] },
    },
    now,
  );
  assert.notEqual(tone(unbalanced), GOOD);
  assert.match(unbalanced, /does not balance: praxis#5/);
});

test('a dropped item neither counts as planned nor as done', () => {
  const html = page(
    {
      ledger,
      plan: {
        generated_utc: at,
        rows: [
          track('plans#1', ''),
          item('a#1', 'plans#1', 'done', 1),
          item('a#2', 'plans#1', 'dropped', 2),
          item('a#3', 'plans#1', 'in progress', 3),
        ],
      },
      week: {
        generated_utc: at,
        rows: [{ table: 'cycle', starts: '2026-12-28T16:00:00Z', track: 'plans#1', state: 'open', added: false }],
      },
    },
    now,
  );
  assert.match(html, /1 of 2 items done \(50%\)/);
  assert.equal(tone(html), GOOD);
});

test('an open track with no items, or with every item done, is not counted as moving', () => {
  const html = page(
    {
      ledger,
      plan: {
        generated_utc: at,
        rows: [track('plans#1', ''), track('plans#2', ''), item('a#1', 'plans#2', 'done', 1)],
      },
    },
    now,
  );
  assert.notEqual(tone(html), GOOD);
  assert.match(html, /0 moving, 1 with every item done but still open, 1 with no items/);
  assert.match(html, /0\/2/);
});

test('a target date is shown with the pace it needs, so an unreachable date never reads as on course', () => {
  // 10 items left, due 2027-01-03, read 2026-12-28: 7 days counted inclusively, so 2 a day; 1 done in the last 7 days.
  const rows = [
    track('plans#1', '2027-01-03'),
    item('a#1', 'plans#1', 'done', 1),
    ...Array.from({ length: 10 }, (_, n) => item(`b#${n}`, 'plans#1', 'in progress', n + 2)),
  ];
  const html = page({ ledger, plan: { generated_utc: at, rows } }, now);
  assert.match(html, /needs 2 a day, made 0 a day in the last 7/);
});

test('a pace slower than the target needs never shows as a plain figure', () => {
  const rows = [
    track('plans#1', '2026-12-31'),
    item('a#1', 'plans#1', 'in progress', 1),
    item('a#2', 'plans#1', 'not started', 2),
  ];
  const html = page({ ledger, plan: { generated_utc: at, rows } }, now);
  // Two items left in four days needs 1 a day; none was done in the last 7.
  assert.match(html, /needs 1 a day, made 0 a day in the last 7/);
  const tile = /<div class="tile" style="background:([^"]+)"[^>]*>(?:(?!<\/div>).)*Items done/s.exec(html)?.[1];
  assert.equal(tile, '#fdd8d8');
});

test('tracks follow the priority order, and an unranked track never jumps ahead of a ranked one by its due date', () => {
  const html = page(
    {
      ledger,
      plan: {
        generated_utc: at,
        rows: [
          { ...track('plans#1', '2027-01-01') },
          { ...track('plans#2', '2027-03-01'), rank: 2 },
          { ...track('plans#3', '2027-02-01'), rank: 1 },
        ],
      },
    },
    now,
  );
  const tracks = html.slice(html.indexOf('>Tracks<'));
  const place = (id: string) => tracks.indexOf(`>${id}<`);
  assert.ok(place('plans#3') < place('plans#2') && place('plans#2') < place('plans#1'));
});

test("the week's score counts an issue closed as not planned as expected and leaves an added one out", () => {
  const row = (item: string, of: string, state: string, added = false) => ({
    table: 'cycle',
    milestone: '7-day plan 2026-12-28',
    starts: '2026-12-28T16:00:00Z',
    due: '2027-01-04T07:59:59Z',
    item,
    title: item,
    track: of,
    state,
    added,
  });
  const html = page(
    {
      ledger,
      plan: { generated_utc: at, rows: [track('plans#1', '2027-01-03'), item('a#1', 'plans#1', 'in progress', 1)] },
      week: {
        generated_utc: at,
        rows: [
          row('a#1', 'plans#1', 'finished'),
          row('a#2', 'plans#1', 'not planned'),
          row('a#3', 'plans#1', 'finished', true),
          row('a#4', '', 'open'),
          // Next week's plan, made early: not in force until it starts.
          { ...row('a#9', 'plans#1', 'finished'), milestone: 'next <b>week</b>', starts: '2027-01-04T17:00:00Z' },
        ],
      },
    },
    now,
  );
  assert.match(html, /1 of 3 expected finished \(33%\); 1 of 1 added finished/);
  assert.match(html, /plans#1<\/td><td>2<\/td><td>1<\/td><td>50%<\/td><td>1<\/td><td>1<\/td>/);
  assert.match(html, /No track: its parent is not a track/);
  assert.doesNotMatch(html, /next &lt;b&gt;week/);
});

test("a plan past its due date with no later one started reads as ended, and a ledger value can't add markup", () => {
  const html = page(
    {
      ledger,
      plan: { generated_utc: at, rows: [] },
      week: {
        generated_utc: at,
        rows: [
          {
            table: 'cycle',
            milestone: '<script>x</script>',
            starts: '2026-12-14T17:00:00Z',
            due: '2026-12-21T07:59:59Z',
            track: '',
            state: 'finished',
            added: false,
          },
        ],
      },
    },
    now,
  );
  assert.match(html, /The last plan, ended/);
  assert.match(html, /ended 2026-12-21/);
  assert.doesNotMatch(html, /<script>/);
});

test("a missing week's plan record shows the score as not known, never as zero", () => {
  const html = page({ ledger, plan: { generated_utc: at, rows: [] } }, now);
  assert.match(html, /Week&#39;s plan score|Week's plan score/);
  assert.doesNotMatch(html, /0 of 0 expected/);
  assert.match(html, /This week(&#39;|')s plan<\/h2><p class="note">Not known/);
});

test('an item whose GitHub blockers have all closed no longer reads as waiting, and no blocker name links to another issue', () => {
  const html = page(
    {
      ledger,
      plan: {
        generated_utc: at,
        rows: [
          track('plans#1', '2027-01-03'),
          item('a#1', 'plans#1', 'in progress', 1),
          {
            ...item('a#2', 'plans#1', 'waiting', 2),
            waits_for: 'a new owner',
            blocked_by: [{ item: 'b#7', url: 'https://github.com/example/b/issues/7', open: false }],
          },
          {
            ...item('a#3', 'plans#1', 'not started', 3),
            blocked_by: [{ item: 'b#8', url: 'https://github.com/example/b/issues/8', open: true }],
          },
          {
            ...item('a#4', 'plans#1', 'not started', 4),
            blocked_by: [
              { item: 'b#8', url: 'https://github.com/example/b/issues/8', open: true },
              { item: 'b#9', url: 'https://github.com/example/b/issues/9', open: true },
            ],
          },
        ],
      },
    },
    now,
  );
  assert.match(html, /<b>2<\/b><span>Items waiting<\/span>/);
  assert.match(html, /<a href="https:\/\/github.com\/example\/b\/issues\/8"[^>]*>blocked by b#8 \(open\)<\/a>/);
  assert.match(html, /<summary>blocked by 2 open issues<\/summary>blocked by b#8 \(open\), b#9 \(open\)/);
  assert.doesNotMatch(html, /issues\/8"[^>]*>blocked by b#8 \(open\), b#9/);
  assert.doesNotMatch(html, /a#2<\/td><td>waits for/);
});

test('the week burn-up ends its finished line at today with the tile count, leaves later days empty, and gives the pace in text', () => {
  const later = new Date('2026-12-31T18:00:00Z');
  const atLater = new Date(later.getTime() - 600_000).toISOString();
  const ledgerLater = {
    status: 'ok',
    ran_at: atLater,
    valid_until: new Date(later.getTime() + 3_600_000).toISOString(),
  };
  const row = (item: string, state: string, closed_at?: string, added = false) => ({
    table: 'cycle',
    milestone: '7-day plan 2026-12-28',
    starts: '2026-12-28T16:00:00Z',
    due: '2027-01-04T07:59:59Z',
    item,
    title: item,
    track: 'plans#1',
    state,
    added,
    closed_at,
  });
  const html = page(
    {
      ledger: ledgerLater,
      plan: { generated_utc: atLater, rows: [] },
      week: {
        generated_utc: atLater,
        rows: [
          // Closed late on 12-28 in Pacific time, not on 12-29 UTC.
          row('a#1', 'finished', '2026-12-29T02:00:00Z'),
          row('a#2', 'finished', '2026-12-31T05:00:00Z'),
          row('a#3', 'finished', '2026-12-31T20:00:00Z'),
          row('a#4', 'open'),
          row('added', 'finished', '2026-12-29T18:00:00Z', true),
        ],
      },
    },
    later,
  );
  assert.match(html, /3 of 4 expected finished/);
  assert.match(html, /<svg /);
  const paths = [...html.matchAll(/<path d="([^"]+)"/g)].map((match) => match[1] ?? '');
  assert.equal(paths.length, 2);
  // Finished runs 12-28 through today (12-31), four days, and stops there rather than drawing flat to 01-03.
  assert.equal((paths[0] ?? '').split(/[ML]/).length - 1, 4);
  assert.match(paths[0] ?? '', /L338\.0,46\.0$/);
  // The straight pace covers all seven days through the due date.
  assert.equal((paths[1] ?? '').split(/[ML]/).length - 1, 7);
  assert.match(text(html), /3 of 4 finished by 2026-12-31; the straight pace needs 2\n/);
});

test('a finished expected row without a valid closed_at leaves the burn-up not known, not counted today', () => {
  const html = page(
    {
      ledger,
      plan: { generated_utc: at, rows: [] },
      week: {
        generated_utc: at,
        rows: [
          {
            table: 'cycle',
            milestone: '7-day plan 2026-12-28',
            starts: '2026-12-28T16:00:00Z',
            due: '2027-01-04T07:59:59Z',
            item: 'a#1',
            title: 'a#1',
            track: 'plans#1',
            state: 'finished',
            added: false,
          },
        ],
      },
    },
    now,
  );
  assert.match(html, /Burn-up not known/);
  assert.doesNotMatch(html, /<svg /);
  assert.doesNotMatch(text(html), /finished by/);
});

test('a finished issue after the due day still ends the burn-up at the tile count', () => {
  const html = page(
    {
      ledger,
      plan: { generated_utc: at, rows: [] },
      week: {
        generated_utc: at,
        rows: [
          {
            table: 'cycle',
            milestone: '7-day plan 2026-12-14',
            starts: '2026-12-14T17:00:00Z',
            due: '2026-12-21T07:59:59Z',
            item: 'a#1',
            title: 'a#1',
            track: 'plans#1',
            state: 'finished',
            closed_at: '2026-12-23T18:00:00Z',
            added: false,
          },
        ],
      },
    },
    now,
  );
  assert.match(html, /1 of 1 expected finished/);
  assert.match(text(html), /1 of 1 finished by 2026-12-20; the straight pace needs 1\n/);
});

test('a missing, invalid or reversed due date reports that the burn-up is not known', () => {
  for (const due of [undefined, 'not-a-date', '2026-12-27T07:59:59Z']) {
    const html = page(
      {
        ledger,
        plan: { generated_utc: at, rows: [] },
        week: {
          generated_utc: at,
          rows: [
            {
              table: 'cycle',
              milestone: '7-day plan 2026-12-28',
              starts: '2026-12-28T16:00:00Z',
              due,
              item: 'a#1',
              title: 'a#1',
              track: 'plans#1',
              state: 'open',
              added: false,
            },
          ],
        },
      },
      now,
    );
    assert.match(html, /Burn-up not known/);
  }
});

test('on the first Pacific day a finished point is drawn, not only an invisible move', () => {
  const html = page(
    {
      ledger,
      plan: { generated_utc: at, rows: [] },
      week: {
        generated_utc: at,
        rows: [
          {
            table: 'cycle',
            milestone: '7-day plan 2026-12-28',
            starts: '2026-12-28T16:00:00Z',
            due: '2027-01-04T07:59:59Z',
            item: 'a#1',
            title: 'a#1',
            track: 'plans#1',
            state: 'finished',
            closed_at: '2026-12-28T17:00:00Z',
            added: false,
          },
        ],
      },
    },
    now,
  );
  assert.match(html, /<circle /);
  assert.match(text(html), /1 of 1 finished by 2026-12-28; the straight pace needs 0\n/);
});
