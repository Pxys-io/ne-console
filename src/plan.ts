/**
 * Plan: what each track works on now, what is done and what comes next. A track is an issue in the plan repository and
 * its items are that issue's sub-issues; the hourly issue ledger publishes them with each item's state, so "done" is
 * the ledger's done: closed with proof.
 */
import { type Cell, day, heading, type Tile, type Tone, table, top, verdict, worst } from './blocks.ts';
import { html } from './page.ts';
import { fresh, type Json, json, list, num, standing, text } from './record.ts';
import type { S3 } from './s3.ts';

/** The ledger's verdict: whether its books balance. */
export const LEDGER = 'ops/checks/issue-ledger/latest.json';
/** The tracks and their items, written by the same hourly run. */
export const PLAN = 'ops/checks/issue-ledger/rows.json';
/** The ledger runs hourly; past two hours its plan is not known. */
export const PLAN_MAX_MS = 2 * 3_600_000;
/** The week's plans: each issue on a plan milestone, whether it was added after the plan started and its state. */
export const WEEK = 'ops/checks/issue-ledger/cycle.json';
const WEEK_MS = 7 * 86_400_000;
const NOW_SHOWN = 2;

export type Read = { ledger: Json; plan: Json; week?: Json; problem?: string };

export async function read(s3: S3 | undefined): Promise<Read> {
  if (s3 === undefined) return { ledger: {}, plan: {}, problem: 'No records bucket is set.' };
  const [ledger, plan, week] = await Promise.all([json(s3, LEDGER), json(s3, PLAN), json(s3, WEEK)]);
  return { ledger, plan, week };
}

type Track = { row: Json; items: Json[]; done: number; planned: number; moving: boolean; late: boolean };

const link = (row: Json, name: string): Cell => {
  const url = text(row.url);
  return url ? { text: name, href: url } : name;
};
// One open blocker links to its issue; several are listed by name, so no name ever links to another issue.
const blockedBy = (row: Json): Cell => {
  const open = list(row.blockers);
  if (open.length === 1) return link(open[0] as Json, text(row.waits_for));
  if (open.length > 1) return { text: `blocked by ${open.length} open issues`, more: text(row.waits_for) };
  return `waits for ${text(row.waits_for) || 'something not named'}`;
};
const named = (row: Json): string => text(row.title) || text(row.item) || text(row.track);
const time = (value: unknown): number => {
  const at = new Date(text(value)).getTime();
  return Number.isNaN(at) ? 0 : at;
};
// The ledger writes plan starts as RFC 3339 timestamps; a date-only or impossible value is not a start.
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
const startAt = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined;
  const found = RFC3339.exec(value);
  if (found === null) return undefined;
  const year = Number(found[1]);
  const month = Number(found[2]);
  const dateOfMonth = Number(found[3]);
  const hour = Number(found[4]);
  const minute = Number(found[5]);
  const second = Number(found[6]);
  if (year < 1 || hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, dateOfMonth);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== dateOfMonth) {
    return undefined;
  }
  const at = Date.parse(value.toUpperCase());
  return Number.isNaN(at) ? undefined : at;
};

function tracks(rows: Json[], now: Date): Track[] {
  const today = day(now);
  return rows
    .filter((row) => row.table === 'track' && text(row.state) === 'open')
    .map((row) => {
      const items = rows
        .filter((item) => item.table === 'item' && item.track === row.track)
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      const planned = items.filter((item) => item.state !== 'dropped').length;
      const done = items.filter((item) => item.state === 'done').length;
      const open = planned - done;
      const due = text(row.due);
      return {
        row,
        items,
        done,
        planned,
        moving: items.some((item) => item.state === 'in progress'),
        late: open > 0 && due !== '' && due < today,
      };
    });
}

const percent = (part: number, whole: number): string => (whole ? `${Math.round((100 * part) / whole)}%` : '–');
const CYCLE_STATES = new Set(['open', 'finished', 'not planned']);
// The one expected-row rule for every score: on the plan when it started is added false; added later is added true.
const expectedOf = (rows: Json[]): Json[] => rows.filter((row) => row.added === false);
const addedOf = (rows: Json[]): Json[] => rows.filter((row) => row.added === true);
const finished = (some: Json[]): number => some.filter((row) => row.state === 'finished').length;
const dropped = (some: Json[]): number => some.filter((row) => row.state === 'not planned').length;

/** Whether a plan's rows identify it and carry every field its score needs. */
function checkPlan(rows: Json[]): { name: string } | { why: string } {
  const names = new Set(rows.map((row) => text(row.milestone)));
  const [name] = names;
  if (names.size !== 1 || name === undefined || name.trim() === '') {
    return { why: 'the plan has no single milestone name' };
  }
  if (!rows.every((row) => typeof row.added === 'boolean')) return { why: 'the plan has rows without an added flag' };
  if (!rows.every((row) => CYCLE_STATES.has(text(row.state)))) {
    return { why: 'the plan has rows without a recognized state' };
  }
  return { name };
}

/**
 * The newest week's plan and its score: expected issues are those on the plan's milestone when it started, and the
 * score is the share of them closed as completed. One closed as not planned stays expected; one added later is
 * counted apart, so the score cannot be raised by adding easy work or lowered by dropping hard work. The row above
 * the plan gives the previous plan's final score in the same way, when an earlier plan is in the record.
 */
export function week(
  found: Json | undefined,
  titles: Map<string, string>,
  now: Date,
): { tile: Tile; previous: string; html: string; problem?: string } {
  const record = fresh(found, now, PLAN_MAX_MS, "week's plan record", { rows: 'list' });
  const cycleRows = list(record.value.rows);
  const malformed = cycleRows.find((row) => row.table !== 'cycle' || startAt(row.starts) === undefined);
  if (record.problem || malformed !== undefined) {
    const why = record.problem ?? "The week's plan record has a row that is not a cycle row or has no valid start.";
    return {
      tile: { label: "Week's plan score", value: '–', note: why, tone: 'unknown' },
      previous: '',
      html: `${heading("This week's plan")}<p class="note">${html(`Not known: ${why}`)}</p>`,
      problem: why,
    };
  }
  const byStart = new Map<number, Json[]>();
  for (const row of cycleRows) {
    const at = startAt(row.starts);
    if (at === undefined) continue;
    byStart.set(at, [...(byStart.get(at) ?? []), row]);
  }
  // The plan in force is the newest that has started; next week's, made early, waits for its start.
  const begun = [...byStart.keys()].filter((at) => at <= now.getTime());
  if (begun.length === 0) {
    const why = "No week's plan has started.";
    return {
      tile: { label: "Week's plan score", value: '–', note: why, tone: 'unknown' },
      previous: '',
      html: `${heading("This week's plan")}<p class="note">${html(`Not known: ${why}`)}</p>`,
    };
  }
  const starts = Math.max(...begun);
  const plan = byStart.get(starts) as Json[];
  const previousStarts = [...byStart.keys()].filter((at) => at < starts).sort((a, b) => b - a)[0];
  const previousRows = previousStarts === undefined ? [] : (byStart.get(previousStarts) as Json[]);
  let previous = '';
  let previousProblem: string | undefined;
  if (previousRows.length) {
    const previousCheck = checkPlan(previousRows);
    if ('why' in previousCheck) {
      previousProblem = `The previous plan's score is not known: ${previousCheck.why}.`;
      previous = table(
        ["Last week's plan", 'Finished', 'Score'],
        [{ cells: ['Not known', 'Not known', 'Not known'], tone: 'unknown' }],
        '',
      );
    } else {
      const previousExpected = expectedOf(previousRows);
      const previousDone = finished(previousExpected);
      if (previousExpected.length === 0) {
        previousProblem = "The previous plan's score is not known: it has no expected rows.";
        previous = table(
          ["Last week's plan", 'Finished', 'Score'],
          [{ cells: [previousCheck.name, '0 of 0 expected finished', 'Not known'], tone: 'unknown' }],
          '',
        );
      } else {
        const previousFigure: Tile = {
          label: "Last week's plan",
          value: `${previousDone}/${previousExpected.length} (${percent(previousDone, previousExpected.length)})`,
          note: `${previousDone} of ${previousExpected.length} expected finished`,
        };
        previous = table(
          [previousFigure.label, 'Finished', 'Score'],
          [{ cells: [previousCheck.name, previousFigure.note ?? '', previousFigure.value] }],
          '',
        );
      }
    }
  }
  const currentCheck = checkPlan(plan);
  if ('why' in currentCheck) {
    const why = `This week's plan is not known: ${currentCheck.why}.`;
    return {
      tile: { label: "Week's plan score", value: '–', note: why, tone: 'unknown' },
      previous,
      html: `${heading("This week's plan")}<p class="note">${html(`Not known: ${why}`)}</p>`,
      ...(previousProblem ? { problem: previousProblem } : {}),
    };
  }
  const expected = expectedOf(plan);
  const added = addedOf(plan);
  const name = currentCheck.name;
  // Dates are read and written again, never passed through as given.
  const dueAt = time(plan[0]?.due);
  const due = dueAt ? new Date(dueAt).toISOString().slice(0, 10) : '';
  const ended = dueAt > 0 && dueAt < now.getTime();
  const groups = new Map<string, Json[]>();
  for (const row of plan) {
    const key = text(row.track);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const trackRows = [...groups.entries()]
    .map(([key, some]) => {
      const mine = expectedOf(some);
      const done = finished(mine);
      return {
        key,
        cells: [
          key ? (titles.get(key) ?? key) : 'No track: its parent is not a track',
          String(mine.length),
          String(done),
          percent(done, mine.length),
          String(dropped(mine)),
          String(addedOf(some).length),
        ] as Cell[],
        tone: (key ? 'plain' : 'unknown') as Tone,
        share: mine.length ? done / mine.length : 1,
      };
    })
    .sort((a, b) => (a.key ? 0 : 1) - (b.key ? 0 : 1) || a.share - b.share);
  const done = finished(expected);
  return {
    tile: {
      label: "Week's plan score",
      value: percent(done, expected.length),
      note: `${done} of ${expected.length} expected finished${due ? `; ${ended ? 'ended' : 'ends'} ${due}` : ''}; ${added.length} added`,
    },
    previous,
    ...(previousProblem ? { problem: previousProblem } : {}),
    html: `${heading(`${ended ? 'The last plan, ended' : "This week's plan"}: ${name}`)}<p class="note">${html(`Started ${new Date(starts).toISOString().slice(0, 16).replace('T', ' ')} UTC${due ? `, ${ended ? 'ended' : 'due'} ${due}` : ''}${ended ? ', and no later plan has started' : ''}. Expected: on the plan when it started. Finished: closed as completed; one closed as not planned stays expected and unfinished. Added: put on the plan after it started, counted apart and not in the score. ${done} of ${expected.length} expected finished (${percent(done, expected.length)}); ${finished(added)} of ${added.length} added finished.`)}</p>${table(
      ['Track', 'Expected', 'Finished', 'Score', 'Not planned', 'Added'],
      trackRows.map(({ cells, tone }) => ({ cells, tone })),
      '',
    )}`,
  };
}

export function page(found: Read, now: Date): string {
  if (found.problem) return verdict(found.problem, 'unknown');
  // An old or partial record is not used: the plan reads as not known, with the reason shown.
  const ledger = fresh(found.ledger, now, PLAN_MAX_MS, 'issue ledger', { status: 'string' });
  const plan = fresh(found.plan, now, PLAN_MAX_MS, 'plan record', { rows: 'list' });
  // Each item as it stands once its GitHub blockers are read.
  const rows = list(plan.value.rows).map((row) => (row.table === 'item' ? standing(row) : row));
  const open = tracks(rows, now);
  const balances = ledger.problem === undefined && text(ledger.value.status) === 'ok';
  const unbalanced =
    ledger.problem === undefined && !balances
      ? `The issue ledger says ${text(ledger.value.status)}: ${text(ledger.value.summary)}`
      : undefined;
  // Moving is counted directly: an open track with no item in progress is not moving, whether items are left (stalled),
  // all are done (finished but still open), or it has none (empty).
  const moving = open.filter((track) => track.moving);
  const stalled = open.filter((track) => !track.moving && track.done < track.planned);
  const finished = open.filter((track) => !track.moving && track.planned > 0 && track.done === track.planned);
  const empty = open.filter((track) => !track.moving && track.planned === 0);
  const late = open.filter((track) => track.late);
  const planned = open.reduce((sum, track) => sum + track.planned, 0);
  const done = open.reduce((sum, track) => sum + track.done, 0);
  const share = planned ? Math.round((100 * done) / planned) : undefined;
  const items = rows.filter((row) => row.table === 'item');
  const waiting = items.filter((row) => row.state === 'waiting').sort((a, b) => time(a.moved_at) - time(b.moved_at));
  const recent = items
    .filter((row) => row.state === 'done' && now.getTime() - time(row.moved_at) <= WEEK_MS)
    .sort((a, b) => time(b.moved_at) - time(a.moved_at));
  const lastDue = open
    .map((track) => text(track.row.due))
    .filter(Boolean)
    .sort()
    .at(-1);

  // The pace the target needs, beside the pace of the last 7 days, so "100% by the date" reads as reachable or not.
  const daysLeft = lastDue ? Math.ceil((Date.parse(`${lastDue}T23:59:59Z`) - now.getTime()) / 86_400_000) : undefined;
  const needed =
    daysLeft !== undefined && daysLeft > 0 && planned > done ? Math.ceil((planned - done) / daysLeft) : undefined;
  const made = Math.round(recent.length / 7);
  const pace = needed === undefined ? '' : `; needs ${needed} a day, made ${made} a day in the last 7`;

  let said: string;
  let tone: Tone;
  if (plan.problem) {
    said = 'The current plan is not known.';
    tone = 'unknown';
  } else if (open.length === 0) {
    said = 'No track is open in the plan, so there is no current plan to show.';
    tone = 'unknown';
  } else {
    const wrong = [
      stalled.length ? `${stalled.length} stalled` : '',
      finished.length ? `${finished.length} with every item done but still open` : '',
      empty.length ? `${empty.length} with no items` : '',
      late.length ? `${late.length} past due` : '',
    ].filter(Boolean);
    said = `${open.length} open track${open.length === 1 ? '' : 's'}: ${wrong.length ? `${moving.length} moving, ${wrong.join(', ')}` : 'every open track is moving'}; ${done} of ${planned} items done${share === undefined ? '' : ` (${share}%)`}.`;
    tone = worst(wrong.length ? 'bad' : 'good', balances ? 'good' : 'unknown');
  }

  const known = plan.problem === undefined;
  const numbers: Tile[] = [
    {
      label: 'Items done',
      value: known ? `${done}/${planned}` : '–',
      note: `${share === undefined ? '–' : `${share}%`}; target 100%${lastDue ? ` by ${lastDue}` : ''}${pace}`,
      // Slower than the target needs means the target date is missed at this pace; compared unrounded.
      ...(known && needed !== undefined
        ? { tone: recent.length / 7 < (planned - done) / (daysLeft ?? 1) ? ('bad' as const) : ('good' as const) }
        : {}),
    },
    {
      label: 'Tracks moving',
      value: known ? `${moving.length}/${open.length}` : '–',
      note: 'target: every open track',
      tone: !known || open.length === 0 ? 'unknown' : moving.length < open.length ? 'bad' : 'good',
    },
    {
      label: 'Tracks past due',
      value: known ? String(late.length) : '–',
      note: 'target 0',
      tone: !known ? 'unknown' : late.length ? 'bad' : 'plain',
    },
    {
      label: 'Items waiting',
      value: known ? String(waiting.length) : '–',
      note: waiting[0] ? `oldest since ${text(waiting[0].moved_at).slice(0, 10)}` : 'target 0',
      tone: !known ? 'unknown' : waiting.length ? 'unknown' : 'plain',
    },
    {
      label: 'Proven done in 7 days',
      value: known ? String(recent.length) : '–',
      note: 'closed with a merged change or a run record',
    },
  ];

  const titleOf = new Map(open.map((track) => [text(track.row.track), named(track.row)]));
  const plan7 = week(
    found.week,
    new Map(rows.filter((row) => row.table === 'track').map((row) => [text(row.track), named(row)])),
    now,
  );
  numbers.unshift(plan7.tile);
  const wrongRows = [
    ...late.map((track) => ({
      cells: [link(track.row, named(track.row)), `past due ${text(track.row.due)}`, '', ''] as Cell[],
      tone: 'bad' as const,
    })),
    ...[...stalled, ...finished, ...empty].map((track) => ({
      cells: [
        link(track.row, named(track.row)),
        track.planned === 0
          ? 'open with no items'
          : track.done === track.planned
            ? 'every item done, but the track is still open'
            : 'no item in progress',
        '',
        '',
      ] as Cell[],
      tone: 'bad' as const,
    })),
    ...waiting.map((row) => ({
      cells: [link(row, named(row)), blockedBy(row), text(row.owner) || '–', text(row.until) || '–'] as Cell[],
      tone: 'unknown' as const,
    })),
  ];
  const order = (track: Track): number => (track.late ? 0 : track.moving ? 2 : 1);
  // The owner's order first; a track the priorities leave out comes after every ranked one, by due date.
  const rank = (track: Track): number => num(track.row.rank) ?? Number.POSITIVE_INFINITY;
  const trackRows = [...open]
    .sort((a, b) => rank(a) - rank(b) || text(a.row.due).localeCompare(text(b.row.due)))
    .map((track) => {
      const working = track.items.filter((item) => item.state === 'in progress');
      const next = track.items.find((item) => item.state === 'not started');
      return {
        cells: [
          String(num(track.row.rank) ?? '–'),
          link(track.row, named(track.row)),
          text(track.row.due) || '–',
          `${track.done}/${track.planned}`,
          working.length
            ? `${working
                .slice(0, NOW_SHOWN)
                .map(named)
                .join('; ')}${working.length > NOW_SHOWN ? ` and ${working.length - NOW_SHOWN} more` : ''}`
            : '–',
          next ? named(next) : '–',
        ] as Cell[],
        tone: (order(track) < 2 ? 'bad' : 'good') as Tone,
      };
    });

  return [
    top(said, tone, numbers, { problems: [plan.problem, ledger.problem, unbalanced, plan7.problem] }),
    plan7.previous,
    '<p class="note">The plan: each track (one goal, an issue in the plan repository) with its items done, in progress and next. Tracks are listed in your order of priority (Rank); a track with no rank is not in that order and comes last, by due date. A red row is past due or not moving.</p>',
    plan7.html,
    wrongRows.length ? `${heading('What is wrong')}${table(['What', 'Why', 'Who', 'Until'], wrongRows, '')}` : '',
    `${heading('Tracks')}${table(
      ['Rank', 'Track', 'Due', 'Done', 'Now', 'Next'],
      trackRows,
      known ? 'No track is open.' : 'Not known: the plan record is not current.',
    )}`,
    recent.length
      ? `${heading('Done in the last 7 days')}${table(
          ['Item', 'Track', 'Day'],
          recent.map((row) => ({
            cells: [
              link(row, named(row)),
              titleOf.get(text(row.track)) ?? text(row.track),
              text(row.moved_at).slice(0, 10),
            ],
          })),
          '',
        )}`
      : '',
  ].join('');
}
