/**
 * Back office: the trader's exception queue and its recorded decisions, read from the trading bucket. Read-only:
 * breaks and audits wait apart, oldest first, and anything with another review kind is shown raw, never dropped.
 */
import { heading, problems as problemLines, verdict } from './blocks.ts';
import { html } from './page.ts';
import { type Json, list, num, object, stale, text, time } from './record.ts';
import type { S3 } from './s3.ts';

/** The waiting queue, one record with its queue and generated_at. */
export const WAITING = 'crucible/trader/exception_scores/current.json';
/** Decisions are filed one per object under a day folder; only the newest 60 days and at most 200 are read. */
export const DECIDED = 'crucible/trader/exception_decisions/';
const DAYS = 60;
const MAX_DECISIONS = 200;
const WAITING_MAX_MS = 2 * 86_400_000;

export type Read = { waiting?: Json; decided?: Json[]; problems?: string[] };

type Field = readonly [key: string, label: string];
const BREAK: Field[] = [
  ['what_checked', 'What the check saw'],
  ['our_books', 'Our books'],
  ['broker_says', 'IB says'],
  ['difference', 'Difference'],
  ['likely_cause', 'Most likely'],
  ['proposed_fix', 'Proposed fix'],
  ['why', 'Why'],
];
const TIER3: Field[] = [
  ['start_balance', 'Start balance'],
  ['fills', 'Fills'],
  ['interest', 'Interest'],
  ['dividends', 'Dividends'],
  ['flows', 'Flows'],
  ['expected', 'Expected'],
  ['broker', 'Broker'],
  ['input_sources', 'Input sources'],
  ['break_history', 'Break history'],
  ['approval_journal', 'Approval would post'],
];
const AUDIT: Field[] = BREAK.slice(0, 4);
const WHEN: Field[] = [
  ['trading_day', 'Found on'],
  ['age_trading_days', 'Waiting (trading days)'],
];
const RULE_CLEAR: Field[] = [
  ['rule_id', 'Rule being audited'],
  ['note', 'Why the rule cleared it'],
  ['arithmetic', 'Arithmetic'],
  ['evidence', 'Evidence'],
  ['rule_demoted', 'Rule demoted'],
  ['approval_journal', 'Confirming would post'],
];
const DECISION: Field[] = [
  ['decided_at', 'Decided at'],
  ['decided_by', 'Decided by'],
  ['verdict', 'Verdict'],
  ['class', 'Class'],
  ['trading_day', 'Trading day'],
  ['proposed_nature', 'Proposed nature'],
  ['proposed_action', 'Proposed action'],
  ['decided_nature', 'Decided nature'],
  ['decided_action', 'Decided action'],
  ['note', 'Note'],
  ['proposal_id', 'Proposal id'],
];

const parsed = (raw: string): Json | undefined => {
  try {
    const found: unknown = JSON.parse(raw);
    return typeof found === 'object' && found !== null && !Array.isArray(found) ? (found as Json) : undefined;
  } catch {
    return undefined;
  }
};

/** Read the waiting queue and the newest 60 days' decisions, at most 200, newest decided_at first. */
export async function read(s3: S3 | undefined, now = new Date()): Promise<Read> {
  const found: Read = { decided: [], problems: [] };
  const problems = found.problems as string[];
  if (s3 === undefined) {
    problems.push('The page has no trading record store configured.');
    return found;
  }
  const [waiting, listed] = await Promise.allSettled([s3.get(WAITING), s3.list(DECIDED)]);
  const waitingRecord = waiting.status === 'fulfilled' ? parsed(waiting.value) : undefined;
  if (waitingRecord !== undefined) found.waiting = waitingRecord;
  else problems.push('The waiting record is not known: it could not be read.');
  if (listed.status !== 'fulfilled') {
    problems.push('The decided records are not known: they could not be listed.');
    return found;
  }
  const cutoff = new Date(now.getTime() - (DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const keys = listed.value
    .map((item) => item.key)
    .filter((key) => {
      const match = /^(.*\/)(\d{4}-\d{2}-\d{2})\/[^/]+\.json$/.exec(key);
      return match?.[1] === DECIDED && match[2] !== undefined && match[2] >= cutoff;
    })
    .sort()
    .reverse()
    .slice(0, MAX_DECISIONS);
  const reads = await Promise.allSettled(keys.map((key) => s3.get(key)));
  let unread = 0;
  const decided: Json[] = [];
  for (const one of reads) {
    const decision = one.status === 'fulfilled' ? parsed(one.value) : undefined;
    if (decision) decided.push(decision);
    else unread += 1;
  }
  if (unread) problems.push('Some decided records are not known: they could not be read.');
  found.decided = decided.sort((a, b) => (time(b.decided_at)?.getTime() ?? 0) - (time(a.decided_at)?.getTime() ?? 0));
  return found;
}

const shown = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);

const fieldValue = (row: Json, key: string, group?: string): unknown => {
  const nested = group === undefined ? row[key] : object(row[group])[key];
  if (nested !== undefined && nested !== null) return nested;
  return key === 'approval_journal' ? row[key] : undefined;
};

const lines = (specs: Field[], value: (key: string) => unknown): string =>
  specs
    .flatMap(([key, label]) => {
      const found = value(key);
      return found === undefined || found === null ? [] : [`<p>${html(label)}: ${html(shown(found))}</p>`];
    })
    .join('');

const fields = (row: Json, specs: Field[], group?: string): string =>
  lines(specs, (key) => fieldValue(row, key, group));

const oldest = (rows: Json[]): Json[] =>
  [...rows].sort((a, b) => (num(b.age_trading_days) ?? -1) - (num(a.age_trading_days) ?? -1));

const item = (row: Json, body: string): string =>
  `<h3>${html(text(row.headline) || text(row.proposal_id) || '(untitled)')}</h3>${body}`;

const decisionFields = (row: Json): string => {
  const proposed = object(row.proposed);
  const decided = object(row.decided);
  const value = (key: string): unknown =>
    key === 'proposed_nature'
      ? (row[key] ?? proposed.nature)
      : key === 'proposed_action'
        ? (row[key] ?? proposed.action)
        : key === 'decided_nature'
          ? (row[key] ?? decided.nature)
          : key === 'decided_action'
            ? (row[key] ?? decided.action)
            : row[key];
  return lines(DECISION, value);
};

/** The page as HTML. */
export function page(found: Read, now: Date): string {
  const problems = [...(found.problems ?? [])];
  const waiting = found.waiting;
  let queue: Json[] | undefined;
  if (waiting !== undefined) {
    const age = stale(waiting, now, WAITING_MAX_MS, 'waiting record');
    const lacks = !Array.isArray(waiting.queue) ? 'The waiting record is not known: it lacks queue.' : undefined;
    if (age) problems.push(age);
    else if (lacks) problems.push(lacks);
    else queue = list(waiting.queue);
  } else if (!problems.some((line) => /waiting record/i.test(line)))
    problems.push('The waiting record is not known: it could not be read.');
  const decided = found.decided ?? [];
  const decidedProblem = problems.some((line) => /decided records/i.test(line));

  let waitingBody = '<p>The waiting items are not known.</p>';
  if (queue !== undefined) {
    const breaks = oldest(queue.filter((row) => text(row.review) === 'break'));
    const audits = oldest(queue.filter((row) => text(row.review) === 'audit'));
    const other = queue.filter((row) => text(row.review) !== 'break' && text(row.review) !== 'audit');
    waitingBody = [
      heading('Decide these: each difference between our books and IB'),
      breaks.length
        ? breaks
            .map((row) => item(row, `${fields(row, BREAK)}${fields(row, TIER3, 'tier3')}${fields(row, WHEN)}`))
            .join('')
        : '<p>No breaks are waiting.</p>',
      heading('Check these: changes an approved rule made on its own'),
      audits.length
        ? audits
            .map((row) =>
              item(row, `${fields(row, AUDIT)}${fields(row, RULE_CLEAR, 'rule_clear')}${fields(row, WHEN)}`),
            )
            .join('')
        : '<p>No audits are waiting.</p>',
      other.length
        ? `${heading('Other items waiting')}${other
            .map((row) => item(row, `<pre>${html(JSON.stringify(row))}</pre>`))
            .join('')}`
        : '',
    ].join('');
  }
  const decisions =
    decidedProblem && decided.length === 0
      ? '<p>The decided records are not known.</p>'
      : decided.length
        ? decided.map((row) => item(row, decisionFields(row))).join('')
        : '<p>No decisions are recorded.</p>';
  const said = problems.length ? 'Back office: some records are not known.' : 'Back office: records are current.';
  return [
    verdict(said, problems.length ? 'unknown' : 'plain'),
    problemLines(problems),
    waitingBody,
    heading('Decided, newest first'),
    decisions,
  ].join('');
}
