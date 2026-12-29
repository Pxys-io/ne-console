/**
 * The week's plans from the issue ledger's cycle.json, read once and strictly. Every reader of the plans (the score,
 * what is left, what was added, the burn-up and last week's score) takes them from here, so each rule about what a
 * valid plan is lives in one place. Anything the ledger's contract does not allow makes the whole record not known,
 * with the reason: a page never scores a partial or ambiguous plan.
 */
import { fresh, type Json, list, text } from './record.ts';

export const WEEK = 'ops/checks/issue-ledger/cycle.json';
const WEEK_MAX_MS = 2 * 3_600_000;
const STATES = ['open', 'finished', 'not planned'] as const;
export type State = (typeof STATES)[number];
/** One issue on a plan. Times are epoch milliseconds. */
export type Entry = {
  item: string;
  title: string;
  url: string;
  track: string;
  state: State;
  closed: number | undefined;
  milestoned: number | undefined;
  added: boolean;
};
/** `due` is the plan's last day, a Pacific calendar date (YYYY-MM-DD), as the milestone gives it. */
export type Plan = { name: string; starts: number; due: string; entries: Entry[] };
export type Plans = { plans: Plan[]; problem?: string };

// A full RFC 3339 instant: a real calendar date, a time and an offset. A bare date, or anything else that
// JavaScript happens to parse, is refused.
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
export const instant = (value: unknown): number | undefined => {
  const found = typeof value === 'string' ? INSTANT.exec(value) : null;
  if (!found) return undefined;
  const [year, month, date] = [Number(found[1]), Number(found[2]), Number(found[3])];
  const real = new Date(Date.UTC(year, month - 1, date));
  if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== date) return undefined;
  const at = Date.parse(value as string);
  return Number.isNaN(at) ? undefined : at;
};
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const calendar = (value: unknown): string | undefined => {
  const found = typeof value === 'string' ? DATE.exec(value) : null;
  if (!found) return undefined;
  const at = new Date(Date.UTC(Number(found[1]), Number(found[2]) - 1, Number(found[3])));
  return at.toISOString().slice(0, 10) === value ? value : undefined;
};
const PACIFIC = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
/** The Pacific calendar date of an instant. */
export const pacific = (at: number | Date): string => PACIFIC.format(at);
/** Whether the plan's last day is over, in Pacific time. */
export const ended = (plan: Plan, now: Date): boolean => pacific(now) > plan.due;
// null or absent is no time; anything else must be an instant.
const optional = (value: unknown): number | undefined | false =>
  value === null || value === undefined ? undefined : (instant(value) ?? false);

/** Each plan in the record, oldest first, or the reason the record can't be trusted. */
export function plans(found: Json | undefined, now: Date): Plans {
  const record = fresh(found, now, WEEK_MAX_MS, "week's plan record", { rows: 'list' });
  if (record.problem) return { plans: [], problem: record.problem };
  const read = instant(record.value.generated_utc) ?? now.getTime();
  const fail = (why: string): Plans => ({ plans: [], problem: `The week's plan record ${why}.` });
  const byName = new Map<string, Plan>();
  for (const row of list(record.value.rows)) {
    if (row.table !== 'cycle') continue;
    const name = text(row.milestone).trim();
    const item = text(row.item).trim();
    if (!name || !item) return fail('has a row with no milestone or no item');
    const starts = instant(row.starts);
    const due = calendar(row.due);
    const closed = optional(row.closed_at);
    const milestoned = optional(row.milestoned_at);
    const state = STATES.find((one) => one === row.state);
    const url = text(row.url);
    const track = row.track ?? null;
    if (starts === undefined || due === undefined || due < pacific(starts))
      return fail(`has a bad start or due date on ${item}`);
    if (state === undefined || typeof row.added !== 'boolean') return fail(`has a bad state or added flag on ${item}`);
    if (closed === false || milestoned === false) return fail(`has a bad date on ${item}`);
    if ((state === 'open') !== (closed === undefined))
      return fail(`has ${item} ${state} and a close time that disagree`);
    if (closed !== undefined && closed > read) return fail(`has ${item} closed after the record was written`);
    if (url && !url.startsWith('https://')) return fail(`has a link on ${item} that is not https`);
    if (track !== null && (typeof track !== 'string' || !track.trim())) return fail(`has a bad track on ${item}`);
    const plan = byName.get(name) ?? { name, starts, due, entries: [] };
    if (plan.starts !== starts || plan.due !== due) return fail(`gives ${name} two different start or due dates`);
    if (plan.entries.some((one) => one.item === item || (url !== '' && one.url === url)))
      return fail(`lists ${item} twice in ${name}`);
    plan.entries.push({
      item,
      title: text(row.title),
      url,
      track: track ?? '',
      state,
      closed,
      milestoned,
      added: row.added,
    });
    byName.set(name, plan);
  }
  const all = [...byName.values()].sort((a, b) => a.starts - b.starts);
  if (all.some((one, at) => at > 0 && all[at - 1]?.starts === one.starts)) return fail('has two plans with one start');
  return { plans: all };
}

/** The plan in force (the newest that has started) and the one before it. */
export function current(found: Plans, now: Date): { plan: Plan | undefined; previous: Plan | undefined } {
  const begun = found.plans.filter((one) => one.starts <= now.getTime());
  return { plan: begun.at(-1), previous: begun.at(-2) };
}
