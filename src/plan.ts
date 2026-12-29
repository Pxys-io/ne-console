/**
 * Plan: what each track works on now, what is done and what comes next. A track is an issue in the plan repository and
 * its items are that issue's sub-issues; the hourly issue ledger publishes them with each item's state, so "done" is
 * the ledger's done: closed with proof.
 */
import { type Cell, day, heading, type Tile, type Tone, table, top, utcMinute, verdict, worst } from './blocks.ts';
import { html } from './page.ts';
import { time as date, fresh, type Json, json, list, num, standing, text } from './record.ts';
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
const time = (value: unknown): number => date(value)?.getTime() ?? 0;

// The ledger's ISO timestamps carry an explicit offset. Date accepts rolled-over days, so check the calendar day
// before applying the offset (which may legitimately change the UTC day).
const cycleTime = (value: unknown): Date | undefined => {
  const iso = text(value);
  const stamp = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(iso);
  if (!stamp || stamp[0] !== iso) return undefined;
  const calendar = date(`${stamp[1]}T00:00:00Z`);
  return calendar && day(calendar) === stamp[1] ? date(iso) : undefined;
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

/** The plan in force, its score by track, and the issues added after it started. */
export function week(found: Json | undefined, titles: Map<string, string>, now: Date): { tile: Tile; html: string } {
  const unknown = (why: string): { tile: Tile; html: string } => ({
    tile: { label: "Week's plan score", value: '–', note: why, tone: 'unknown' },
    html: `${heading("This week's plan")}<p class="note">${html(`Not known: ${why}`)}</p>`,
  });
  const record = fresh(found, now, PLAN_MAX_MS, "week's plan record", { rows: 'list' });
  if (record.problem) return unknown(record.problem);
  // The plan in force is the newest that has started; next week's, made early, waits for its start.
  let starts: Date | undefined;
  let plan: Json[] = [];
  for (const row of list(record.value.rows)) {
    const at = cycleTime(row.starts);
    if (row.table !== 'cycle' || !at) return unknown('A cycle row lacks a valid start.');
    if (at > now || (starts && at < starts)) continue;
    if (!starts || at > starts) {
      starts = at;
      plan = [];
    }
    plan.push(row);
  }
  if (!starts) return unknown("No week's plan has started.");

  const name = text(plan[0]?.milestone);
  const dueAt = cycleTime(plan[0]?.due);
  if (!name.trim() || !dueAt) return unknown('The plan lacks a valid milestone or due date.');
  const due = day(dueAt);
  const ended = dueAt < now;
  const trackLabel = (key: string): string => (key ? (titles.get(key) ?? key) : 'No track: its parent is not a track');
  const expected: Json[] = [];
  const added: { at: Date; issue: Cell; track: string; state: string }[] = [];
  const groups = new Map<string, { mine: Json[]; added: number }>();
  for (const row of plan) {
    if (typeof row.added !== 'boolean') return unknown('A cycle row lacks a valid added flag.');
    if (row.track !== null && !text(row.track).trim()) return unknown('A cycle row lacks a valid track.');
    const state = row.state;
    if (state !== 'open' && state !== 'finished' && state !== 'not planned') {
      return unknown('A cycle row lacks a valid state.');
    }
    const key = text(row.track);
    const group = groups.get(key) ?? { mine: [], added: 0 };
    groups.set(key, group);
    if (row.added) {
      const issue = text(row.title).trim() || text(row.item).trim();
      const url = text(row.url);
      const at = cycleTime(row.milestoned_at);
      if (!issue || !url.startsWith('https://') || !URL.canParse(url) || !at) {
        return unknown('An added issue lacks a valid name, HTTPS link or addition time.');
      }
      added.push({ at, issue: { text: issue, href: url }, track: key, state });
      group.added++;
    } else {
      expected.push(row);
      group.mine.push(row);
    }
  }
  const finished = (some: Json[]): number => some.filter((row) => row.state === 'finished').length;
  const trackRows = [...groups.entries()]
    .map(([key, { mine, added }]) => {
      const done = finished(mine);
      return {
        key,
        cells: [
          trackLabel(key),
          String(mine.length),
          String(done),
          percent(done, mine.length),
          String(mine.filter((row) => row.state === 'not planned').length),
          String(added),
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
      note: `${done} of ${expected.length} expected finished; ${ended ? 'ended' : 'ends'} ${due}; ${added.length} added`,
    },
    html: `${heading(`${ended ? 'The last plan, ended' : "This week's plan"}: ${name}`)}<p class="note">${html(`Started ${utcMinute(starts)} UTC, ${ended ? 'ended' : 'due'} ${due}${ended ? ', and no later plan has started' : ''}. Expected: on the plan when it started. Finished: closed as completed; one closed as not planned stays expected and unfinished. ${done} of ${expected.length} expected finished (${percent(done, expected.length)}); ${finished(added)} of ${added.length} added finished.`)}</p>${table(
      ['Track', 'Expected', 'Finished', 'Score', 'Not planned', 'Added'],
      trackRows.map(({ cells, tone }) => ({ cells, tone })),
      '',
    )}${heading('Added this week')}<p class="note">${html('Issues put on the plan after it started are counted apart and not in the score.')}</p>${table(
      ['Issue', 'Track', 'Added on', 'State'],
      added
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .map(({ at, issue, track, state }) => ({ cells: [issue, trackLabel(track), `${utcMinute(at)} UTC`, state] })),
      'Nothing was added after the plan started.',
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
    top(said, tone, numbers, { problems: [plan.problem, ledger.problem, unbalanced] }),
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
