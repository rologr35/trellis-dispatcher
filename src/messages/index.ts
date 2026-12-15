import type {DispatcherConfig} from '../config';
import type {UnclosedFire} from '../events';
import type {Locale} from '../vocabulary';
import {en} from './en';
import {es} from './es';

/**
 * Every visible text of the core, an alert or a comment on GitHub, in the locale of the
 * configuration. The words of each locale live in its own file; the shape of each message (its
 * lines, its link, how it names its subject) is built here, once for every locale.
 */

/** What a fire or a run is about: an issue, or the reference of something else. */
export interface Subject {
  issue?: number;
  ref?: string;
}

/** A run's end, as its own report or a GitHub event says it. */
export interface FinishReport extends Subject {
  routine: string;
  outcome: string;
  detail?: string;
  sessionUrl?: string;
}

/** A cloud session that waits for a person: an issue, a branch, or both. */
export interface WaitReport {
  issue?: number;
  branch?: string;
  /** One of the keys of `WAIT_KINDS`. */
  type: string;
  message: string;
  sessionUrl?: string;
}

/** A refused fire as a retry alert names it. */
export interface RetriedFire extends Subject {
  routine: string;
  fireText: string;
}

/** How the retry pass treats a refused fire: the cadence of the cron and the attempts before giving up. */
export interface RetryPolicy {
  minutes: number;
  max: number;
}

/** The words of one locale, which the messages are built from. */
export interface Words {
  noReference: string;
  /** What each outcome of a finish reads as. */
  outcomes: Readonly<Record<string, string>>;
  unclosed(hours: number, at: string): string;
  rejected(detail: string): string;
  retryPolicy(minutes: number, max: number): string;
  retryAccepted(attempt: number): string;
  relabelByHand(run: string): string;
  runNowByHand(routine: string, text: string): string;
  unblocked(title: string): string;
  unblockedReason(reason: string): string;
  invalidToken: string;
  waitingHeader: string;
  waitKinds: {permission: string; question: string;};
  noTarget: string;
  notRead(run: string, reason: string): string;
  holdWriteFailed(failures: string): string;
  releaseFailed(failure: string): string;
  closeFailed(issue: number, pull: number, error: string): string;
  logFailed(outcome: string, error: string): string;
  sessionLine(url: string, routine: string, at: string): string;
  dependencyWait(named: string, run: string, several: boolean): string;
  /** The dependency comment when the core puts the label back by itself. */
  dependencyWaitByItself(named: string, run: string, several: boolean): string;
  gateHold(run: string): string;
  emptyLine: string;
  gateHoldNext: string;
  planHold(run: string): string;
  planHoldNext(run: string, notReady: string): string;
  waitWithdrawn: string;
  waitNotWithdrawn: string;
  withdrawn: string;
  personStarts: string;
  autoMerged(pull: number, title: string): string;
  mergeLookupsFull(tried: number): string;
  mergeFailed(pull: number, reason: string, title: string): string;
  delivers(issue: number): string;
  mergeByHand: string;
  quotaHold(run: string, fires: number, hours: number): string;
  quotaUnreadable(run: string): string;
  chainFailed(run: string, failure: string): string;
  chainStartFailed(failure: string): string;
}

/** What a catalogue reads of the configuration. */
export type MessageConfig = Pick<DispatcherConfig, 'locale' | 'timeZone' | 'repository' | 'start'> & {labels: Pick<DispatcherConfig['labels'], 'run' | 'notReady'>;};

/** Every message of the core, in one locale. */
export interface Messages {
  /** A run that ended, by its own report or by what GitHub says, ended by what a hook adds, if any. */
  finish(report: FinishReport, extra?: string): string;
  /** A fire that never reported its end. */
  unclosed(fire: UnclosedFire, hours: number): string;
  /** A fire its routine refused, which the retry pass sends again. */
  rejected(subject: Subject, routine: string, detail: string, retry: RetryPolicy): string;
  /** A retry its routine took. */
  retryAccepted(fire: RetriedFire, attempt: number, sessionUrl: string | undefined): string;
  /** A refused fire the retry pass gives up on. */
  retryGivenUp(fire: RetriedFire, reason: string): string;
  /** An issue whose dependencies closed and that the core leaves to a person. */
  unblocked(subject: Subject, title: string, reason: string): string;
  /** The GitHub token refused. */
  invalidToken(): string;
  /** A cloud session that waits for a person. */
  waiting(wait: WaitReport): string;
  /** A routine with no target, never fired. */
  noTarget(subject: Subject, routine: string): string;
  /** A run label not fired because its thread could not be read. */
  notRead(subject: Subject, reason: string): string;
  /** A hold whose label or comment GitHub refused. */
  holdWriteFailed(subject: Subject, failures: readonly string[]): string;
  /** A run label a hold left on that could not be taken off or put back once its dependencies closed. */
  releaseFailed(subject: Subject, failure: string): string;
  /** An issue a merged pull request declares and that could not be closed. */
  closeFailed(issue: number, pull: number, error: string): string;
  /** A decision whose row could not be written. */
  logFailed(subject: Subject, routine: string | undefined, outcome: string, error: string): string;
  /** The comment that links a fire's session, dated in the configured time zone. */
  sessionLine(sessionUrl: string, routine: string, now: Date): string;
  /** The comment of a dependency hold, naming what is still open; at `start = label` it says the core puts the label back. */
  dependencyWait(named: readonly string[]): string;
  /** The comment of a gate hold, one line per `Gates:` line that names one. */
  gateHold(gates: readonly string[]): string;
  /** The comment of a plan with no `Gates:` line. */
  planHold(): string;
  /** A wait for a dependency that a person withdrew. */
  waitWithdrawn(subject: Subject): string;
  /** A withdrawal whose row could not be written, so the wait stands. */
  waitNotWithdrawn(subject: Subject): string;
  /** The detail of a fire closed because its run label came off. */
  withdrawn: string;
  /** Why `unblocked` puts no label at `start = person`. */
  personStarts: string;
  /** A pull request `hooks.merge` merged, with the issue it delivers. */
  autoMerged(pull: number, issue: number, title: string): string;
  /** Pull requests already tried that fill the lookups of a tick, so newer ones are not read. */
  mergeLookupsFull(tried: number): string;
  /** A pull request `hooks.merge` did not merge, with why. */
  mergeFailed(pull: number, issue: number, title: string, reason: string): string;
  /** The comment of a run held at the quota, with no chain to queue it. */
  quotaHold(fires: number, hours: number): string;
  /** A quota the store cannot count, so nothing fires. */
  quotaUnreadable(): string;
  /** An issue the chain could not put the run label on. */
  chainFailed(subject: Subject, failure: string): string;
  /** An issue the chain could not start by firing it: a release or the chain label's removal failed. */
  chainStartFailed(subject: Subject, failure: string): string;
}

/**
 * The waits a cloud session announces, by the `notification_type` of the `Notification` hook of
 * trellis, with what each one is.
 */
export const WAIT_KINDS: Readonly<Record<string, keyof Words['waitKinds']>> = {
  permission_prompt: 'permission',
  elicitation_dialog: 'question',
  agent_needs_input: 'question'
};

/** How long the message of a wait may be in its alert; the session carries the whole of it. */
const WAIT_MESSAGE_LENGTH = 300;

/** A permission to use `AskUserQuestion` is a question, whose message says nothing of it. */
const QUESTION_PERMISSION = /\bAskUserQuestion\b/;

const WORDS: Readonly<Record<Locale, Words>> = {en, es};

/**
 * The messages of a configuration.
 * @param config - The locale, the time zone, the repository and the labels
 * @returns The catalogue
 */
export function messages(config: MessageConfig): Messages {
  const words = WORDS[config.locale];
  const {run, notReady} = config.labels;
  const name = (subject: Subject) => (subject.issue === undefined ? subject.ref ?? words.noReference : `#${subject.issue}`);
  const pullLink = (pull: number) => `https://github.com/${config.repository.owner}/${config.repository.name}/pull/${pull}`;
  const link = (issue: number | undefined) => (issue === undefined ? undefined : `https://github.com/${config.repository.owner}/${config.repository.name}/issues/${issue}`);
  return {
    finish: (report, extra) => lines(`${name(report)} ${report.routine}: ${words.outcomes[report.outcome] ?? report.outcome}`, report.detail, link(report.issue), report.sessionUrl, extra),
    unclosed: (fire, hours) => lines(`${name(fire)} ${fire.routine}: ${words.unclosed(hours, fire.createdAt.slice(0, 16))}`, link(fire.issue), fire.sessionUrl),
    rejected: (subject, routine, detail, retry) => lines(`${name(subject)} ${routine}: ${words.rejected(detail)}`, words.retryPolicy(retry.minutes, retry.max), link(subject.issue)),
    retryAccepted: (fire, attempt, sessionUrl) => lines(`${name(fire)} ${fire.routine}: ${words.retryAccepted(attempt)}`, link(fire.issue), sessionUrl),
    retryGivenUp: (fire, reason) => lines(
      `${name(fire)} ${fire.routine}: ${reason}`,
      fire.issue !== undefined && fire.fireText === `#${fire.issue}` ? words.relabelByHand(run) : words.runNowByHand(fire.routine, fire.fireText),
      link(fire.issue)
    ),
    unblocked: (subject, title, reason) => lines(`${name(subject)} ${words.unblocked(title)}`, words.unblockedReason(reason), link(subject.issue)),
    invalidToken: () => words.invalidToken,
    waiting: (wait) => {
      const where = wait.issue === undefined ? wait.branch : `#${wait.issue}`;
      const question = wait.type === 'permission_prompt' && QUESTION_PERMISSION.test(wait.message);
      const kind = question ? words.waitKinds.question : words.waitKinds[WAIT_KINDS[wait.type]] ?? wait.type;
      // A high surrogate left at the cut is dropped, so an emoji is never split in half.
      const message = wait.message.length > WAIT_MESSAGE_LENGTH
        ? `${wait.message.slice(0, WAIT_MESSAGE_LENGTH - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`
        : wait.message;
      return lines(
        words.waitingHeader,
        question ? `${where} ${kind}` : `${where} ${kind}: ${message}`,
        link(wait.issue),
        wait.issue === undefined ? undefined : wait.branch,
        wait.sessionUrl
      );
    },
    noTarget: (subject, routine) => lines(`${name(subject)} ${routine}: ${words.noTarget}`, link(subject.issue)),
    notRead: (subject, reason) => lines(`${name(subject)}: ${words.notRead(run, reason)}`, link(subject.issue)),
    holdWriteFailed: (subject, failures) => lines(`${name(subject)}: ${words.holdWriteFailed(failures.join('; '))}`, link(subject.issue)),
    releaseFailed: (subject, failure) => lines(`${name(subject)}: ${words.releaseFailed(failure)}`, link(subject.issue)),
    closeFailed: (issue, pull, error) => lines(words.closeFailed(issue, pull, error), link(issue)),
    logFailed: (subject, routine, outcome, error) => lines(`${[name(subject), routine].filter(Boolean).join(' ')}: ${words.logFailed(outcome, error)}`, link(subject.issue)),
    sessionLine: (sessionUrl, routine, now) => words.sessionLine(sessionUrl, routine, localMinute(now, config.timeZone)),
    dependencyWait: named => (config.start === 'label' ? words.dependencyWaitByItself : words.dependencyWait)(named.join(', '), run, named.length > 1),
    gateHold: gates => [words.gateHold(run), '', ...gates.map(gate => `- Gates: ${gate ? codeSpan(gate) : words.emptyLine}`), '', words.gateHoldNext].join('\n'),
    planHold: () => [words.planHold(run), '', words.planHoldNext(run, notReady[0])].join('\n'),
    waitWithdrawn: subject => lines(`${name(subject)}: ${words.waitWithdrawn}`, link(subject.issue)),
    waitNotWithdrawn: subject => lines(`${name(subject)}: ${words.waitNotWithdrawn}`, link(subject.issue)),
    withdrawn: words.withdrawn,
    personStarts: words.personStarts,
    mergeLookupsFull: tried => words.mergeLookupsFull(tried),
    autoMerged: (pull, issue, title) => lines(words.autoMerged(pull, title), words.delivers(issue), pullLink(pull)),
    mergeFailed: (pull, issue, title, reason) => lines(words.mergeFailed(pull, reason, title), words.delivers(issue), words.mergeByHand, pullLink(pull)),
    quotaHold: (fires, hours) => words.quotaHold(run, fires, hours),
    quotaUnreadable: () => words.quotaUnreadable(run),
    chainFailed: (subject, failure) => lines(`${name(subject)}: ${words.chainFailed(run, failure)}`, link(subject.issue)),
    chainStartFailed: (subject, failure) => lines(`${name(subject)}: ${words.chainStartFailed(failure)}`, link(subject.issue))
  };
}

/**
 * A moment in a time zone, down to the minute.
 * @param now - The moment
 * @param timeZone - The IANA time zone
 * @returns `YYYY-MM-DD HH:MM`
 */
function localMinute(now: Date, timeZone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/**
 * One line per part, the parts the event did not carry left out.
 * @param parts - The lines
 * @returns The message
 */
function lines(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join('\n');
}

/**
 * A value as a Markdown code span, shown as written: fenced with one backtick more than its longest
 * run of backticks, and padded with a space when it starts or ends with one, as CommonMark reads it.
 * @param value - The value
 * @returns The code span
 */
function codeSpan(value: string): string {
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map(run => run[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}
