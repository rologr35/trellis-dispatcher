import {type DispatcherConfig, isStopMark, isTrusted} from './config';
import type {CheckRuns, GithubPullRequest, WorkflowRun} from './github/api';
import {branchIssue, classesOf, closesIssues} from './github/webhook';
import {type IssueThread, namedGates} from './holds';

/**
 * The rule of the merge of a ready pull request, pure: the pass of `src/dispatcher.ts` reads the
 * pull request, the issue its branch delivers and the check runs of its head (or the jobs of its
 * workflow run), and this decides. A fixed rule, so the identity that wrote the change (the run) is
 * not the one that judges it; the merge itself is the consumer's `hooks.merge`, since the core holds
 * no call that merges.
 */

/**
 * How many pull requests one tick reads whole at most, oldest first, unless `merge.candidates` says
 * otherwise: three subrequests each, four with `merge.workflow`.
 */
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

/**
 * What `hooks.merge` answers: merged, or why not. A refusal is alerted and spends its head, unless
 * `next` says otherwise: `wait` for a step short of a merge that is no failure (a branch updated
 * behind its base, whose new head is a new attempt), logged and not alerted, the head spent; `retry`
 * for a failure on the way (no answer, a 5xx), logged and not alerted, the head tried again on the
 * next tick. `then` is the deprecated alias of `next`: a key named `then` makes the answer a
 * thenable, which `unicorn/no-thenable` refuses. With both given, `next` is read (see `mergeNext`).
 */
export type MergeResult = {ok: true;} | {
  ok: false;
  reason: string;
  next?: 'wait' | 'retry';
  /** @deprecated Use `next`: a `then` key makes the answer a thenable, which `unicorn/no-thenable` refuses. */
  then?: 'wait' | 'retry';
};

/**
 * What follows a refusal of `hooks.merge`: `next`, or `then` (its deprecated alias) when `next` is
 * absent or `undefined`. A `next` that is present wins even when it differs from `then`, and even when
 * it is not `wait` or `retry`: it never falls back to `then`. A merge that went through has none.
 * @param result - The answer of `hooks.merge`
 * @returns `wait`, `retry`, or undefined when the refusal says nothing that is read
 */
export function mergeNext(result: MergeResult): 'wait' | 'retry' | undefined {
  if(result.ok) return undefined;
  const next: unknown = result.next ?? result.then;
  return next === 'wait' || next === 'retry' ? next : undefined;
}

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

/** The conclusions of a run of a workflow that another run of it on the same head supersedes. */
const SUPERSEDED = ['cancelled', 'skipped'];

/**
 * The run of a workflow whose jobs stand for a head: among its runs of that name, whatever their
 * event, the latest by creation and then by id, passing over a completed run concluded `cancelled`
 * (a concurrency group) or `skipped` (an event whose jobs did not apply) while another run remains.
 * @param runs - The workflow runs of the head
 * @param workflow - The workflow's name
 * @returns The run, or undefined when the workflow never ran there
 */
export function workflowRun(runs: readonly WorkflowRun[], workflow: string): WorkflowRun | undefined {
  const named = runs.filter(each => each.name === workflow);
  const standing = named.filter(each => !(each.status === 'completed' && SUPERSEDED.includes(each.conclusion)));
  const latest = (a: WorkflowRun, b: WorkflowRun) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;
  return [...standing.length > 0 ? standing : named].sort(latest)[0];
}

/**
 * The state of a head read through a workflow run: `missing` with no run, else `checksState` over
 * the run's jobs, each a check run of its name; but while the run goes on, what is not a failure is
 * `pending`, since a job that waits on another may be listed late: a run is green only once completed.
 * @param run - The run `workflowRun` picked, if any
 * @param jobs - Its jobs and their total
 * @param required - The jobs that must be among them, successful
 * @returns The state
 */
export function workflowState(run: WorkflowRun | undefined, jobs: CheckRuns, required: readonly string[]): ChecksState {
  if(!run) return 'missing';
  const state = checksState(jobs, required);
  return state !== 'failure' && run.status !== 'completed' ? 'pending' : state;
}

/**
 * What the pull request alone answers, before any read: not a draft, into `merge.base`, carrying
 * `merge.label` when there is one, from a branch of the repository that names an issue
 * (`pullRequest.issueBranch`).
 * @param pull - The pull request as the listing read it
 * @param config - The merge and the shape of an issue's branch
 * @returns The issue, or why not
 */
export function pullVerdict(pull: GithubPullRequest, config: DispatcherConfig): PullVerdict {
  const {merge} = config;
  if(!merge) return refuse('no merge configured');
  if(pull.draft) return refuse('draft');
  if(pull.base !== merge.base) return refuse(`base ${pull.base}`);
  if(merge.label !== undefined && !pull.labels.includes(merge.label)) return refuse(`pr lacks ${merge.label}`);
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
 * unassigned (or assigned only to logins of `merge.claimedBy`) and an issue (not a pull request), of exactly one class among `merge.classes`, without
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
  if(issue.assigned && !claimedOnly(issue.assignees, config)) return refuse(`${name} assigned`);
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
 * Whether every assignee of an issue is a login of `merge.claimedBy`, compared without case, as
 * GitHub compares logins: the claim of a run, which leaves the issue the core's to merge.
 * @param assignees - The logins the issue is assigned to
 * @param config - The merge
 * @returns Whether they are all claimants; false without `claimedBy`
 */
function claimedOnly(assignees: readonly string[], config: DispatcherConfig): boolean {
  const claimants = config.merge?.claimedBy?.map(login => login.toLowerCase());
  return claimants !== undefined && assignees.length > 0 && assignees.every(login => claimants.includes(login.toLowerCase()));
}

/**
 * One refusal.
 * @param reason - Why the pull request is left to a person
 * @returns The verdict
 */
function refuse(reason: string): {eligible: false; reason: string;} {
  return {eligible: false, reason};
}
