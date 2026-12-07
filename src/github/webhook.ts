import type {Repository} from '../config';
import {ISSUE_REFERENCE, readReference} from '../reference';
import {hmacHex, timingSafeEqual} from '../signature';

/**
 * The deliveries of a GitHub webhook the dispatcher reads, each parser answering what decides a
 * dispatch or null for any other delivery. Every label and pattern comes from the configuration;
 * every text whose trust matters carries the `author_association` of its author, and every
 * delivery the login of whoever caused it.
 */

/** Who wrote a text, and how GitHub relates them to the repository. */
export interface Author {
  /** The login, empty when the delivery did not say. */
  login: string;
  /** `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `NONE`...; empty when the delivery did not say. */
  association: string;
}

export interface LabeledIssue {
  /** The label the delivery just added, or, for an `unlabeled` one, the label it just took off. */
  label: string;
  issue: number;
  open: boolean;
  assigned: boolean;
  /** Every label the issue carries, which is what says whether another one already asked for the same run. */
  labels: string[];
  /** The labels it carries that are classes of the configuration. */
  classes: string[];
  /** Who wrote the issue's body. */
  author: Author;
  /** Who put or took off the label. */
  sender: string;
}

/** A comment just written on an issue or a pull request, with the labels it carries. */
export interface IssueComment {
  issue: number;
  /** Whether the comment is on a pull request, which shares the issue numbering. */
  pull: boolean;
  labels: string[];
  body: string;
  author: Author;
  sender: string;
}

/** An issue just created. */
export interface OpenedIssue {
  issue: number;
  title: string;
  body: string;
  /** The labels it was created with. */
  labels: string[];
  author: Author;
  sender: string;
}

/** A pull request a label just landed on, and the branch that says which issue it delivers. */
export interface LabeledPullRequest {
  label: string;
  pull: number;
  branch: string;
  /** Whether the head branch is of the base repository; false for a fork, or when the delivery does not name both. */
  sameRepository: boolean;
  sender: string;
}

/** A pull request that just closed, merged or not. */
export interface MergedChild {
  pull: number;
  merged: boolean;
  /** The branch it merged into. */
  base: string;
  /** The issue the head branch delivers, null for a branch outside the configuration's shape. */
  child: number | null;
  /** The issues the body declares it closes. */
  closes: number[];
  /** When it merged, as GitHub stamps it; absent on a delivery that does not carry it. */
  mergedAt?: string;
}

/** A pull request as a delivery that wrote or ended it leaves it. */
export interface PullRequestState {
  pull: number;
  /** The action of the delivery: `opened`, `reopened`, `edited` or `closed`. */
  action: (typeof STATE_ACTIONS)[number];
  /** Open (just opened, reopened or edited), merged, or closed without merging. */
  state: 'open' | 'merged' | 'closed';
  /** The head branch, empty when the delivery did not say. */
  branch: string;
  body: string;
  /** Whether the head branch is of the base repository; false for a fork, or when the delivery does not name both. */
  sameRepository: boolean;
}

interface UserPayload {
  login?: unknown;
}

interface LabelsPayload {
  labels?: {name?: unknown;}[];
}

interface IssuesEventPayload {
  action?: unknown;
  label?: {name?: unknown;};
  sender?: UserPayload;
  issue?: LabelsPayload & {
    number?: unknown;
    state?: unknown;
    title?: unknown;
    body?: unknown;
    assignees?: unknown[];
    user?: UserPayload;
    author_association?: unknown;
  };
}

interface IssueCommentEventPayload {
  action?: unknown;
  sender?: UserPayload;
  issue?: LabelsPayload & {
    number?: unknown;
    pull_request?: unknown;
  };
  comment?: {
    body?: unknown;
    user?: UserPayload;
    author_association?: unknown;
  };
}

interface PullRequestEventPayload {
  action?: unknown;
  label?: {name?: unknown;};
  sender?: UserPayload;
  pull_request?: {
    number?: unknown;
    merged?: unknown;
    merged_at?: unknown;
    body?: unknown;
    head?: BranchPayload;
    base?: BranchPayload;
  };
}

/** One side of a pull request; `repo` is null for a fork since deleted. */
interface BranchPayload {
  ref?: unknown;
  repo?: {full_name?: unknown;} | null;
}

/** The deliveries that say what a pull request asks for now: it was written, or it ended. */
const STATE_ACTIONS = ['opened', 'reopened', 'edited', 'closed'] as const;

/**
 * What a pull request body declares it closes, in the forms GitHub itself reads: `#n`,
 * `owner/name#n` and the issue's URL. Any other tracker's reference is moved by its own integration.
 */
const CLOSES_ISSUE = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \t]+` + ISSUE_REFERENCE, 'gi');

/** The leading number of a branch, which is the issue it delivers, as trellis's `tc_branch_issue` reads it. */
const LEADING_NUMBER = /^(\d+)-/;

/**
 * Checks the `X-Hub-Signature-256` header GitHub signs every delivery with. An empty secret checks
 * nothing, so it matches no delivery: a Worker deployed without its secret refuses them all.
 * @param secret - The webhook secret configured on the repository
 * @param body - The raw request body, exactly as received
 * @param header - The header value, `sha256=<hex>`
 * @returns Whether the signature matches
 */
export async function verifySignature(secret: string | undefined, body: string, header: string | null): Promise<boolean> {
  if(!secret || !header?.startsWith('sha256=')) return false;
  return timingSafeEqual(`sha256=${await hmacHex(secret, body)}`, header);
}

/**
 * Reads an `issues` delivery and keeps it only when it added a label.
 * @param payload - The parsed delivery body
 * @param classes - The class labels of the configuration
 * @returns The label just added, the issue and what decides its dispatch, or null for any other delivery
 */
export function parseLabeled(payload: unknown, classes: readonly string[]): LabeledIssue | null {
  return parseLabelChange(payload, 'labeled', classes);
}

/**
 * Reads an `issues` delivery and keeps it only when it took a label off, which is how a mandate is
 * withdrawn: the run label off an issue whose run is open is a stop asked for.
 * @param payload - The parsed delivery body
 * @param classes - The class labels of the configuration
 * @returns The label just taken off, the issue and what it carries, or null for any other delivery
 */
export function parseUnlabeled(payload: unknown, classes: readonly string[]): LabeledIssue | null {
  return parseLabelChange(payload, 'unlabeled', classes);
}

/**
 * The one reading of a delivery that changed a label: the payload of `labeled` and `unlabeled` is
 * the same shape, and the issue it carries is its state after the change.
 * @param payload - The parsed delivery body
 * @param action - The action to keep
 * @param classes - The class labels of the configuration
 * @returns The label that changed and the issue, or null for any other delivery
 */
function parseLabelChange(payload: unknown, action: 'labeled' | 'unlabeled', classes: readonly string[]): LabeledIssue | null {
  if(!isObject(payload)) return null;
  const {action: delivered, label, issue, sender} = payload as IssuesEventPayload;
  if(delivered !== action || typeof label?.name !== 'string' || typeof issue?.number !== 'number') return null;
  const names = labelNames(issue.labels);
  return {
    label: label.name,
    issue: issue.number,
    open: issue.state === 'open',
    assigned: Array.isArray(issue.assignees) && issue.assignees.length > 0,
    labels: names,
    classes: classesOf(names, classes),
    author: authorOf(issue.user, issue.author_association),
    sender: loginOf(sender)
  };
}

/**
 * The labels of an issue that are classes of the configuration: the one reading of an issue's class.
 * @param labels - Every label the issue carries
 * @param classes - The classes of the configuration
 * @returns The labels that are classes
 */
export function classesOf(labels: readonly string[], classes: readonly string[]): string[] {
  return labels.filter(label => classes.includes(label));
}

/**
 * Reads an `issues` delivery and keeps it only when the issue was just created.
 * @param payload - The parsed delivery body
 * @returns The issue with its title, its body and its author, or null for any other delivery
 */
export function parseOpenedIssue(payload: unknown): OpenedIssue | null {
  if(!isObject(payload)) return null;
  const {action, issue, sender} = payload as IssuesEventPayload;
  if(action !== 'opened' || typeof issue?.number !== 'number') return null;
  return {
    issue: issue.number,
    title: stringOf(issue.title),
    body: stringOf(issue.body),
    labels: labelNames(issue.labels),
    author: authorOf(issue.user, issue.author_association),
    sender: loginOf(sender)
  };
}

/**
 * Reads an `issue_comment` delivery and keeps it only when a comment was written.
 * @param payload - The parsed delivery body
 * @returns The issue, its labels, the comment and its author, or null for any other delivery
 */
export function parseIssueComment(payload: unknown): IssueComment | null {
  if(!isObject(payload)) return null;
  const {action, issue, comment, sender} = payload as IssueCommentEventPayload;
  if(action !== 'created' || typeof issue?.number !== 'number' || typeof comment?.body !== 'string') return null;
  return {
    issue: issue.number,
    pull: issue.pull_request !== undefined && issue.pull_request !== null,
    labels: labelNames(issue.labels),
    body: comment.body,
    author: authorOf(comment.user, comment.author_association),
    sender: loginOf(sender)
  };
}

/**
 * Reads a `pull_request` delivery and keeps it only when it added a label.
 * @param payload - The parsed delivery body
 * @returns The label just added, the pull request and its head branch, or null for any other delivery
 */
export function parsePullRequestLabeled(payload: unknown): LabeledPullRequest | null {
  if(!isObject(payload)) return null;
  const {action, label, pull_request: pull, sender} = payload as PullRequestEventPayload;
  if(action !== 'labeled' || typeof label?.name !== 'string' || typeof pull?.number !== 'number' || typeof pull.head?.ref !== 'string') return null;
  return {
    label: label.name,
    pull: pull.number,
    branch: pull.head.ref,
    sameRepository: sameRepository(pull.head, pull.base),
    sender: loginOf(sender)
  };
}

/**
 * Reads a `pull_request` delivery and keeps it only when the pull request was closed, with whether
 * it merged, the issue its head branch delivers and the issues its body declares it closes.
 * @param payload - The parsed delivery body
 * @param issueBranch - The shape of a branch an issue is worked on
 * @param repository - The repository the dispatcher serves, whose issues a body may spell out
 * @returns The closed pull request, or null for any other delivery
 */
export function parseMergedChild(payload: unknown, issueBranch: RegExp, repository: Repository): MergedChild | null {
  if(!isObject(payload)) return null;
  const {action, pull_request: pull} = payload as PullRequestEventPayload;
  if(action !== 'closed' || typeof pull?.number !== 'number') return null;
  return {
    pull: pull.number,
    merged: pull.merged === true,
    base: stringOf(pull.base?.ref),
    child: branchIssue(stringOf(pull.head?.ref), issueBranch),
    closes: closesIssues(stringOf(pull.body), repository),
    ...typeof pull.merged_at === 'string' ? {mergedAt: pull.merged_at} : {}
  };
}

/**
 * Reads a `pull_request` delivery that wrote or ended a pull request: the action, whether it is
 * open, merged or closed without merging, its head branch and its body, which a hook reads.
 * @param payload - The parsed delivery body
 * @returns The pull request, or null for a delivery that neither wrote nor ended it
 */
export function parsePullRequestState(payload: unknown): PullRequestState | null {
  if(!isObject(payload)) return null;
  const {action, pull_request: pull} = payload as PullRequestEventPayload;
  if(typeof action !== 'string' || typeof pull?.number !== 'number') return null;
  const known = STATE_ACTIONS.find(each => each === action);
  if(!known) return null;
  return {
    pull: pull.number,
    action: known,
    state: known === 'closed' ? (pull.merged === true ? 'merged' : 'closed') : 'open',
    branch: stringOf(pull.head?.ref),
    body: stringOf(pull.body),
    sameRepository: sameRepository(pull.head, pull.base)
  };
}

/**
 * The issues of the repository a pull request body declares it closes, deduplicated.
 * @param body - The pull request's body
 * @param repository - The repository the dispatcher serves
 * @returns The issue numbers, in the order the body names them
 */
export function closesIssues(body: string, repository: Repository): number[] {
  const issues = [...body.matchAll(CLOSES_ISSUE)].map(match => readReference(match, 1, repository)).filter(each => each.own && !each.pull).map(each => each.number);
  return [...new Set(issues)];
}

/**
 * The issue a branch delivers: its leading number before a dash, when the branch has the shape of
 * the configuration, the reading of trellis's own hooks, so both name the same issue.
 * @param branch - The head branch
 * @param issueBranch - The shape of a branch an issue is worked on (trellis: `git.issueBranch`)
 * @returns The issue number, or null for a branch of another shape
 */
export function branchIssue(branch: string, issueBranch: RegExp): number | null {
  if(!new RegExp(issueBranch.source, issueBranch.flags.replaceAll(/[gy]/g, '')).test(branch)) return null;
  const match = LEADING_NUMBER.exec(branch);
  return match ? Number(match[1]) : null;
}

/**
 * The names of the labels a delivery or a response carried, the ones it did not spell out left aside.
 * @param labels - The labels as GitHub sent them
 * @returns The names
 */
export function labelNames(labels: unknown): string[] {
  return (Array.isArray(labels) ? labels : []).map(each => (each as {name?: unknown;} | null)?.name).filter((name): name is string => typeof name === 'string');
}

/**
 * Whether the two sides of a pull request name one repository, in any case. A side that names none
 * counts as another, the safe side.
 * @param head - The head side
 * @param base - The base side
 * @returns Whether they do
 */
function sameRepository(head: BranchPayload | undefined, base: BranchPayload | undefined): boolean {
  const name = stringOf(head?.repo?.full_name).toLowerCase();
  return name !== '' && name === stringOf(base?.repo?.full_name).toLowerCase();
}

function authorOf(user: UserPayload | undefined, association: unknown): Author {
  return {login: loginOf(user), association: stringOf(association)};
}

function loginOf(user: UserPayload | undefined): string {
  return stringOf(user?.login);
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}
