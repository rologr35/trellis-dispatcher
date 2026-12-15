import {type DispatcherConfig, isStopMark, isTrusted} from './config';
import type {CheckRuns, GithubPullRequest} from './github/api';
import {branchIssue, classesOf, closesIssues} from './github/webhook';
import {type IssueThread, namedGates} from './holds';

/**
 * The rule of the merge of a ready pull request, pure: the pass of `src/dispatcher.ts` reads the
 * pull request, the issue its branch delivers and the check runs of its head, and this decides. A
 * fixed rule, so the identity that wrote the change (the run) is not the one that judges it; the
 * merge itself is the consumer's `hooks.merge`, since the core holds no call that merges.
 */

/** How many pull requests one tick reads whole at most, oldest first: three subrequests each. */
export const MERGE_CANDIDATES = 5;

/**
 * How many heads one tick looks up in the log at most, oldest first: a head already tried is passed
 * over without a read of GitHub, but not without a query of the store.
 */
export const MERGE_LOOKUPS = 20;

/** The check runs of a head, as the merge reads them. */
export type ChecksState = 'success' | 'failure' | 'pending' | 'missing';

/** What the merge decides on: the pull request, the thread of its issue, and its checks. */
export interface MergeReading {
  pull: GithubPullRequest;
  thread: IssueThread;
  checks: ChecksState;
}

/** A pull request the rule accepted, as the merge hooks receive it: its reading and its issue's class. */
export interface MergeCandidate extends MergeReading {
  issueClass: string;
}

/** What `hooks.merge` answers: merged, or why not. */
export type MergeResult = {ok: true;} | {ok: false; reason: string;};

/** What the pull request alone answers: the issue its branch delivers, or why it is not a candidate. */
export type PullVerdict = {eligible: true; issue: number;} | {eligible: false; reason: string;};

/** Whether the core may have a pull request merged, with the class of its issue, or the first reason it may not. */
export type MergeVerdict = {eligible: true; issueClass: string;} | {eligible: false; reason: string;};

/** The conclusions of a completed run that fail nothing; a required run must be a success. */
const PASSING = ['success', 'neutral', 'skipped'];

/**
 * The state of the check runs of a head. `failure` when a completed run did not pass, a required run
 * did not succeed, or GitHub counts more runs than the page read; else `pending` while a run is not
 * completed; else `missing` with no run, or a required one not created yet; else `success`.
 * @param read - The runs of the head and their total
 * @param required - The names that must be among them, successful
 * @returns The state
 */
export function checksState(read: CheckRuns, required: readonly string[]): ChecksState {
  const {runs} = read;
  if(read.total > runs.length) return 'failure';
  const done = runs.filter(each => each.status === 'completed');
  const failed = done.some(each => !PASSING.includes(each.conclusion)) || required.some(name => done.some(each => each.name === name && each.conclusion !== 'success'));
  if(failed) return 'failure';
  if(done.length < runs.length) return 'pending';
  if(runs.length === 0 || required.some(name => !runs.some(each => each.name === name))) return 'missing';
  return 'success';
}

/**
 * What the pull request alone answers, before any read: not a draft, into `merge.base`, from a
 * branch of the repository that names an issue (`pullRequest.issueBranch`).
 * @param pull - The pull request as the listing read it
 * @param config - The merge and the shape of an issue's branch
 * @returns The issue, or why not
 */
export function pullVerdict(pull: GithubPullRequest, config: DispatcherConfig): PullVerdict {
  const {merge} = config;
  if(!merge) return refuse('no merge configured');
  if(pull.draft) return refuse('draft');
  if(pull.base !== merge.base) return refuse(`base ${pull.base}`);
  if(!pull.sameRepository) return refuse('branch of a fork');
  const held = heldBy(pull.labels, config);
  if(held !== undefined) return refuse(`pr carries ${held}`);
  const issue = branchIssue(pull.branch, config.pullRequest.issueBranch);
  if(issue === null) return refuse('branch names no issue');
  const others = closesIssues(pull.body, config.repository).filter(each => each !== issue);
  return others.length > 0 ? refuse(`closes ${others.map(each => `#${each}`).join(', ')}`) : {eligible: true, issue};
}

/**
 * Decides whether a pull request is the core's to have merged: `pullVerdict`, then its issue open,
 * unassigned and an issue (not a pull request), of exactly one class among `merge.classes`, without
 * `labels.human`, whose trusted plan names no gate; its body carrying the mark of its class, if the
 * class has one; and its checks green. Each refusal names its reason.
 * @param candidate - The pull request, the thread of its issue and its checks
 * @param config - The merge, the labels and what a plan is read with
 * @returns The verdict
 */
export function mergeVerdict(candidate: MergeReading, config: DispatcherConfig): MergeVerdict {
  const listed = pullVerdict(candidate.pull, config);
  if(!listed.eligible) return listed;
  const {issue} = candidate.thread;
  if(issue.number !== listed.issue) return refuse(`thread of #${issue.number}, branch of #${listed.issue}`);
  const name = `issue #${issue.number}`;
  if(issue.pull) return refuse(`${name} is a pull request`);
  if(!issue.open) return refuse(`${name} closed`);
  if(issue.assigned) return refuse(`${name} assigned`);
  const classes = classesOf(issue.labels, config.labels.classes);
  if(classes.length !== 1) return refuse(`${name} has not one class`);
  const [issueClass] = classes;
  const marks = config.merge?.classes ?? {};
  if(!Object.hasOwn(marks, issueClass)) return refuse(`class ${issueClass} not merged`);
  const held = heldBy(issue.labels, config);
  if(held !== undefined) return refuse(`${name} carries ${held}`);
  if(candidate.thread.comments.some(each => isTrusted(config, each.authorAssociation) && isStopMark(config, each.body))) return refuse(`${name} stopped`);
  const gates = namedGates(candidate.thread, config);
  if(gates === null) return refuse('no trusted Gates line');
  if(gates.length > 0) return refuse(`gate: ${gates.join('; ')}`);
  const mark = marks[issueClass];
  if(mark && !mark.test(candidate.pull.body)) return refuse(`no mark of class ${issueClass}`);
  if(candidate.checks !== 'success') return refuse(`checks ${candidate.checks}`);
  return {eligible: true, issueClass};
}

/**
 * The first label that leaves a pull request or its issue to a person: `labels.human`, or one of
 * `labels.notReady`.
 * @param labels - The labels
 * @param config - The labels of the configuration
 * @returns The label, or undefined
 */
function heldBy(labels: readonly string[], config: DispatcherConfig): string | undefined {
  return labels.find(each => each === config.labels.human || config.labels.notReady.includes(each));
}

/**
 * One refusal.
 * @param reason - Why the pull request is left to a person
 * @returns The verdict
 */
function refuse(reason: string): {eligible: false; reason: string;} {
  return {eligible: false, reason};
}
