import {type DispatcherConfig, isTrusted} from './config';
import {dependenciesOf, labelledLine} from './dependencies';
import {HOLD_GATE, HOLD_NO_GATES, HOLD_WAITING, REMOVE_LABEL_CALL} from './events';
import {failureOf, type GithubClient, type GithubComment, type GithubIssue, type GithubResult} from './github/api';
import type {Messages} from './messages';
import {type Notifier, withNotifyFailure} from './notifier';
import {vocabulary} from './vocabulary';

/**
 * What holds a run label back before its routine fires: a plan nobody trusted wrote, an issue that
 * still waits for another, a plan whose `Gates:` lines name a gate, and a plan with no `Gates:`
 * line. The thread is read once, and each hold reads it as it stands.
 */

/** An issue and its comments, oldest first, read once for what holds a run back. */
export interface IssueThread {
  issue: GithubIssue;
  comments: GithubComment[];
}

/** A run held back: the outcome of its skip, and what went wrong writing the hold, if anything. */
export interface Hold {
  outcome: string;
  detail?: string;
}

/** What a hold reads and writes with. */
export interface HoldContext {
  config: DispatcherConfig;
  github: GithubClient;
  messages: Messages;
  notifier: Notifier;
}

/** The outcome of a run label on a plan no trusted author wrote or amended. */
export const OUTCOME_UNTRUSTED = 'untrusted plan';

/** The opening of a reason the thread could not be read for. */
const THREAD_UNREADABLE = 'thread unreadable: ';

/**
 * Reads an issue and its comments.
 * @param github - The client
 * @param issue - The issue number
 * @returns The thread, or the reason of a read that failed, flagged when GitHub refused the token
 */
export async function readThread(github: GithubClient, issue: number): Promise<{ok: true; thread: IssueThread;} | {ok: false; reason: string; invalidCredential?: true;}> {
  const [read, comments] = await Promise.all([github.issue(issue), github.comments(issue)]);
  const failed = !read.ok || !read.data ? read : comments.ok ? null : comments;
  if(failed || !read.data) return unreadable(failed ?? read);
  return {ok: true, thread: {issue: read.data, comments: comments.data ?? []}};
}

/**
 * The failure of a thread read, flagged when GitHub refused the token.
 * @param failed - The read that failed
 * @returns The failure
 */
function unreadable(failed: GithubResult<unknown>): {ok: false; reason: string; invalidCredential?: true;} {
  return {ok: false, reason: `${THREAD_UNREADABLE}${failed.status}`, ...failed.invalidCredential ? {invalidCredential: true} : {}};
}

/**
 * The hold of a run label, the first that applies, with its writes made: the run label taken off,
 * the not-ready label put for a plan with no `Gates:` line, and the comment that says why. A write
 * that fails is logged and alerted, and the run is held all the same.
 * @param thread - The issue the label landed on, with its comments
 * @param ctx - The configuration, the client, the messages and the notifier
 * @returns The hold, or null when the run may fire
 */
export async function holdOf(thread: IssueThread, ctx: HoldContext): Promise<Hold | null> {
  const plan = trustedPlan(thread, ctx.config);
  if(plan === null) return {outcome: OUTCOME_UNTRUSTED};
  const waiting = await openDependencies(thread, ctx);
  if(waiting.length > 0) {
    const named = waiting.map(each => `#${each}`);
    return holdRun(thread, ctx, `${HOLD_WAITING}${named.join(', ')}`, [], ctx.messages.dependencyWait(named));
  }
  const gates = gatesOf(plan, ctx.config);
  if(gates === null) return holdRun(thread, ctx, HOLD_NO_GATES, [ctx.config.labels.notReady[0]], ctx.messages.planHold());
  if(gates.length > 0) return holdRun(thread, ctx, `${HOLD_GATE}${gates.join('; ')}`, [], ctx.messages.gateHold(gates));
  return null;
}

/**
 * The gates a trusted plan names, read as `holdOf` reads them: every `Gates:` line of the body and
 * of the trusted amendments. The merge asks it again on the thread as it stands when it merges.
 * @param thread - The issue and its comments
 * @param config - The locale, the trusted associations, the amendment heading and the none words
 * @returns The gates, empty when every line says none, or null when nobody trusted wrote the plan or no text has the line
 */
export function namedGates(thread: IssueThread, config: DispatcherConfig): string[] | null {
  const plan = trustedPlan(thread, config);
  return plan === null ? null : gatesOf(plan, config);
}

/**
 * The texts a plan is read from: the body when a trusted author wrote it, and every amendment a
 * trusted author wrote, which is how a person makes an outsider's issue a plan.
 * @param thread - The issue and its comments
 * @param config - The locale, the trusted associations and the amendment heading
 * @returns The texts, or null when nobody trusted wrote or amended the plan
 */
function trustedPlan(thread: IssueThread, config: DispatcherConfig): string[] | null {
  const heading = config.amendmentHeading ?? amendmentHeading(vocabulary(config.locale).amendment);
  const amendments = thread.comments.filter(each => isTrusted(config, each.authorAssociation) && heading.test(firstLine(each.body))).map(each => each.body);
  if(isTrusted(config, thread.issue.authorAssociation)) return [thread.issue.body, ...amendments];
  return amendments.length > 0 ? amendments : null;
}

/**
 * Every `Gates:` value of a plan's texts that names a gate: all of them count, the safe side. An
 * empty one names a gate too, and so does a malformed one: emphasis around the none word
 * (`*none`, `**none**`) is not the none word, and the value is reported as the plan wrote it.
 * @param plan - The texts
 * @param config - The locale, and the none words when it gives them
 * @returns The gates named, empty when every line says none, or null when no text has the line
 */
function gatesOf(plan: readonly string[], config: DispatcherConfig): string[] | null {
  const words = vocabulary(config.locale);
  const values = plan.flatMap(text => [...text.matchAll(labelledLine(words.gates))].map(match => match[1].trim()));
  if(values.length === 0) return null;
  return values.filter(value => !isNone(value, config.noGates ?? words.noGates));
}

/**
 * Whether a `Gates:` value says the plan names no gate, read as trellis's `issue check` reads it
 * (`gatesOf` of `scripts/issue-check.mjs`): its reasons in parentheses dropped, then its first
 * sentence, split into names at commas and conjunctions; none when one name is left and it is the
 * none word. A gate name with parentheses of its own is read without them, which can only name a gate.
 * @param value - The value, trimmed
 * @param none - The none word of the locale
 * @returns Whether it is none
 */
function isNone(value: string, none: RegExp): boolean {
  const names = withoutReasons(value).split(/\.(?:\s|$)/)[0].split(/,|\s(?:and|y|e)\s/)
    .map(name => name.trim().replace(/^`(.*)`$/, '$1')).filter(Boolean);
  return names.length === 1 && none.test(names[0]);
}

/**
 * A value without the reasons it gives in parentheses: a `(` that follows a word and one or more
 * spaces, with what follows it to its matching `)`, when what it holds has a letter or a digit.
 * A port of `withoutReasons` of trellis's `scripts/issue-check.mjs`.
 * @param value - The value
 * @returns The value without them
 */
function withoutReasons(value: string): string {
  let out = '';
  for(let i = 0; i < value.length; i++) {
    let end = -1;
    if(value[i] === '(' && /[^\s,]\s+$/.test(out)) {
      for(let depth = 0, j = i; j < value.length && end < 0; j++) {
        if(value[j] === '(') depth++;
        if(value[j] === ')' && --depth === 0) end = j;
      }
    }
    if(end > i && /[\p{L}\p{N}]/u.test(value.slice(i, end))) i = end;
    else out += value[i];
  }
  return out;
}

/**
 * The issues of the repository the issue still waits for. One that cannot be read counts as open,
 * the safe side; an issue of another repository is not held on, since this client cannot read it.
 * @param thread - The issue and its comments
 * @param ctx - The configuration and the client
 * @returns The open ones, in the order the line names them
 */
export async function openDependencies(thread: IssueThread, ctx: HoldContext): Promise<number[]> {
  const {issues} = dependenciesOf(thread.issue, thread.comments, ctx.config);
  const open: number[] = [];
  for(const issue of issues) {
    const read = await ctx.github.issue(issue);
    if(!read.ok || read.data?.open !== false) open.push(issue);
  }
  return open;
}

/**
 * Writes a hold on GitHub: the run label off (unless `options.keepRun`), the labels given on, the
 * comment when there is one. The one writer of a hold: the core's holds and the quota's.
 * @param thread - The held issue
 * @param ctx - The client, the messages and the notifier
 * @param outcome - The outcome of the skip
 * @param labels - The labels to put
 * @param comment - The comment, if any
 * @param options - `keepRun` leaves the run label on: the quota's hold of a chain that starts by firing
 * @returns The hold, with the failures and the alert's in its detail
 */
export async function holdRun(thread: IssueThread, ctx: HoldContext, outcome: string, labels: readonly string[], comment?: string, options: {keepRun?: boolean;} = {}): Promise<Hold> {
  const issue = thread.issue.number;
  const results: [string, GithubResult<null>][] = options.keepRun ? [] : [[REMOVE_LABEL_CALL, await ctx.github.removeLabel(issue, ctx.config.labels.run)]];
  for(const label of labels) results.push(['addLabel', await ctx.github.addLabel(issue, label)]);
  if(comment !== undefined) results.push(['comment', await ctx.github.comment(issue, comment)]);
  // A 404 taking the run label off is a label somebody took off meanwhile: the hold stands.
  // Its removal is written first, so its failure opens the detail, which `recordsKeptLabel` reads.
  const failures = results.filter(([call, result]) => !result.ok && !(call === REMOVE_LABEL_CALL && result.status === 404)).map(([call, result]) => `${call} ${failureOf(result)}`);
  if(failures.length === 0) return {outcome};
  for(const failure of failures) console.error(`holding #${issue} (${outcome}): ${failure}`);
  const alert = await ctx.notifier.send(ctx.messages.holdWriteFailed({issue}, failures));
  if(!alert.ok) console.error(`alert of the hold of #${issue} failed: ${alert.error ?? 'unknown'}`);
  return {outcome, detail: withNotifyFailure(failures.join('; '), alert)};
}

/**
 * The heading an amendment opens with, in any level: `## Amendment (date): what`.
 * @param word - The amendment word of the locale
 * @returns The pattern
 */
function amendmentHeading(word: string): RegExp {
  return new RegExp(`^#{1,6}[ \\t]+${word}\\b`, 'i');
}

/**
 * The first line of a text that has anything on it.
 * @param text - The text
 * @returns The line, trimmed
 */
function firstLine(text: string): string {
  return text.split('\n').map(line => line.trim()).find(Boolean) ?? '';
}
