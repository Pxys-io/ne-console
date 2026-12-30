/**
 * Back office: the trader's exception queue and its recorded decisions, read from the trading bucket. Read-only:
 * breaks and audits wait apart, oldest first, and anything with another review kind is shown raw, never dropped.
 */
import { heading, problems as problemLines, verdict } from './blocks.ts';
import { html } from './page.ts';
import { clock, instant, type Json, num, object, text } from './record.ts';
import type { S3 } from './s3.ts';

/** The waiting queue, one record with its queue and generated_at. */
export const WAITING = 'crucible/trader/exception_scores/current.json';
/** Decisions are filed one per object under a day folder; the newest 60 days are listed and at most 200 kept, newest decided_at first. */
export const DECIDED = 'crucible/trader/exception_decisions/';
const DAYS = 60;
const MAX_DECISIONS = 200;
const WAITING_MAX_MS = 2 * 86_400_000;
const BREAK_REVIEW = 'break';
const AUDIT_REVIEW = 'audit';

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

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A queue item is only usable when it names itself, so a bare review kind is not shown as an untitled item. */
const identified = (row: Json): boolean => text(row.headline).trim() !== '' || text(row.proposal_id).trim() !== '';

/** Break and audit items need a title; unfamiliar review kinds are kept raw as long as they are not empty objects. */
const queueItemOk = (row: unknown): row is Json => {
  if (!isObject(row) || Object.keys(row).length === 0) return false;
  const review = text(row.review);
  return review === BREAK_REVIEW || review === AUDIT_REVIEW ? identified(row) : true;
};

/** A decision is only usable when it has a real instant and a verdict, not an undated or empty object. */
const decidedOk = (row: Json): boolean => instant(row.decided_at) !== undefined && text(row.verdict).trim() !== '';

const parsed = (raw: string): Json | undefined => {
  try {
    const found: unknown = JSON.parse(raw);
    return isObject(found) ? found : undefined;
  } catch {
    return undefined;
  }
};

/** Read the waiting queue and the newest 60 days' decisions; keep at most 200, newest decided_at first. */
export async function read(s3: S3 | undefined, now = new Date()): Promise<Read> {
  const problems: string[] = [];
  const found: Read = { problems };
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
    .map((item, index) => ({
      key: item.key,
      modified: item.modified instanceof Date ? item.modified.getTime() : Number.NaN,
      index,
    }))
    .filter(({ key }) => {
      const match = /^(.*\/)(\d{4}-\d{2}-\d{2})\/[^/]+\.json$/.exec(key);
      return (
        match?.[1] === DECIDED &&
        match[2] !== undefined &&
        match[2] >= cutoff &&
        instant(`${match[2]}T00:00:00Z`) !== undefined
      );
    })
    // Choose the newest objects to fetch before reading, so the request count stays within the cap.
    .sort((a, b) => {
      const left = Number.isFinite(a.modified) ? a.modified : Number.NEGATIVE_INFINITY;
      const right = Number.isFinite(b.modified) ? b.modified : Number.NEGATIVE_INFINITY;
      return left === right ? b.index - a.index : right - left;
    })
    .slice(0, MAX_DECISIONS)
    .map(({ key }) => key);
  const reads = await Promise.allSettled(keys.map((key) => s3.get(key)));
  let unread = 0;
  const decided: { row: Json; at: number }[] = [];
  for (const one of reads) {
    const decision = one.status === 'fulfilled' ? parsed(one.value) : undefined;
    const at = decision === undefined ? undefined : instant(decision.decided_at);
    if (decision !== undefined && at !== undefined && decidedOk(decision)) decided.push({ row: decision, at });
    else unread += 1;
  }
  if (unread) problems.push('Some decided records are not known: they could not be read.');
  if (keys.length === 0 || decided.length > 0)
    found.decided = decided
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_DECISIONS)
      .map(({ row }) => row);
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
  let partial = false;
  if (waiting !== undefined) {
    const written = instant(waiting.generated_at);
    if (written === undefined) {
      problems.push('The waiting record is not known: it lacks generated_at.');
    } else if (now.getTime() - written > WAITING_MAX_MS) {
      problems.push(`The waiting record is out of date: it was written ${clock(new Date(written))}.`);
    }
    if (!Array.isArray(waiting.queue)) {
      problems.push('The waiting record is not known: it lacks queue.');
    } else {
      const rows: Json[] = [];
      let bad = 0;
      for (const entry of waiting.queue) {
        if (queueItemOk(entry)) rows.push(entry);
        else bad += 1;
      }
      if (bad) {
        partial = true;
        problems.push('Some waiting items are not known: they could not be read.');
      }
      queue = rows;
    }
  } else if (!problems.some((line) => /waiting record/i.test(line)))
    problems.push('The waiting record is not known: it could not be read.');
  const decided = found.decided;
  const decidedProblem = problems.some((line) => /decided records/i.test(line));
  const decidedUnknown = decided === undefined || (decided.length === 0 && decidedProblem);
  if (decidedUnknown && !decidedProblem) problems.push('The decided records are not known: they could not be read.');

  let waitingBody = '<p>The waiting items are not known.</p>';
  if (queue !== undefined) {
    const breaks = oldest(queue.filter((row) => text(row.review) === BREAK_REVIEW));
    const audits = oldest(queue.filter((row) => text(row.review) === AUDIT_REVIEW));
    const other = queue.filter((row) => text(row.review) !== BREAK_REVIEW && text(row.review) !== AUDIT_REVIEW);
    waitingBody = [
      heading('Decide these: each difference between our books and IB'),
      breaks.length
        ? breaks
            .map((row) => item(row, `${fields(row, BREAK)}${fields(row, TIER3, 'tier3')}${fields(row, WHEN)}`))
            .join('')
        : `<p>${partial ? 'Whether any breaks are waiting is not known.' : 'No breaks are waiting.'}</p>`,
      heading('Check these: changes an approved rule made on its own'),
      audits.length
        ? audits
            .map((row) =>
              item(row, `${fields(row, AUDIT)}${fields(row, RULE_CLEAR, 'rule_clear')}${fields(row, WHEN)}`),
            )
            .join('')
        : `<p>${partial ? 'Whether any audits are waiting is not known.' : 'No audits are waiting.'}</p>`,
      other.length
        ? `${heading('Other items waiting')}${other
            .map((row) => item(row, `<pre>${html(JSON.stringify(row))}</pre>`))
            .join('')}`
        : '',
    ].join('');
  }
  const decisions = decidedUnknown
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
