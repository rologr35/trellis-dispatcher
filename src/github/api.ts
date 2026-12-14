import type {Repository} from '../config';
import {labelNames} from './webhook';


/**
 * The few GitHub calls the dispatcher makes, on one repository, behind one fine-grained token
 * (issues read and write, pull requests and metadata read). Every call answers a typed result and
 * never throws, so a GitHub that is down or a token that lost a permission is a logged detail and
 * not a 500 of the Worker. No call merges, updates a branch, writes a variable or talks GraphQL:
 * the core cannot merge, by construction.
 */

/** The API this client talks to. */
const API = 'https://api.github.com';

/** How many issues or comments one page asks for. */
const PAGE = 100;

/** How many pages of comments a read walks at most: a thousand comments, more than any thread a plan lives in. */
const MAX_COMMENT_PAGES = 10;

/** How much of a failed response travels in the result. */
const ERROR_LENGTH = 300;

/** What a call answers: the data when it went through, the status and the reason when it did not. */
export interface GithubResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  /**
   * Whether GitHub refused the token, as `refusesToken` reads it: the token expired or lost a
   * permission. A token that lost the repository itself gets a 404, which
   * GitHub answers alike for an issue that does not exist, so it is not flagged here.
   */
  invalidCredential?: boolean;
}

/**
 * What a call that failed says, its status and its error: the one wording of a failure in a row or an alert.
 * @param result - The call's result, of GitHub or of a routine's fire
 * @returns The failure
 */
export function failureOf(result: {status: number; error?: string;}): string {
  return `${result.status} ${result.error ?? ''}`.trim();
}

/** An issue as the dispatcher reads it: what decides a label, a close, a dependency or a trust. */
export interface GithubIssue {
  number: number;
  title: string;
  body: string;
  open: boolean;
  assigned: boolean;
  /** Who it is assigned to. */
  assignees: string[];
  labels: string[];
  /** Who wrote its body, empty when the API did not say. */
  author: string;
  /** The `author_association` of the body's author, empty when the API did not say. */
  authorAssociation: string;
  /** Whether the API answered with a pull request, which shares the issue numbering and is not one. */
  pull: boolean;
  /** When anything last touched it, ISO 8601, empty when the API did not say. */
  updatedAt: string;
  /** When it was opened, ISO 8601, empty when the API did not say. */
  createdAt: string;
  /** When a pull request was merged, ISO 8601, absent for an issue or a pull request not merged. */
  mergedAt?: string;
}

/** A comment on an issue, with what says whether its text counts. */
export interface GithubComment {
  body: string;
  /** Empty when the API did not say. */
  author: string;
  /** Empty when the API did not say. */
  authorAssociation: string;
  /** ISO 8601, empty when the API did not say. */
  createdAt: string;
}

/** Who the client is and what it works on. */
export interface GithubApiOptions {
  repository: Repository;
  /** GitHub refuses a request with no user agent. */
  userAgent: string;
}

interface IssuePayload {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  state?: unknown;
  assignees?: unknown;
  labels?: unknown;
  user?: {login?: unknown;};
  author_association?: unknown;
  pull_request?: {merged_at?: unknown;} | null;
  updated_at?: unknown;
  created_at?: unknown;
}

interface CommentPayload {
  body?: unknown;
  user?: {login?: unknown;};
  author_association?: unknown;
  created_at?: unknown;
}

interface SearchPayload {
  items?: unknown;
}

/**
 * The calls the dispatcher makes, as a type a fake can implement: the private fields of
 * `GithubApi` make a fake unassignable to the class itself.
 */
export type GithubClient = Pick<GithubApi, 'issue' | 'comments' | 'close' | 'comment' | 'addLabel' | 'removeLabel' | 'search'>;

/** The client of the calls the dispatcher makes on GitHub, all of them on one repository. */
export class GithubApi {

  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #repository: string;
  readonly #userAgent: string;

  /**
   * The client of one token on one repository.
   * @param token - The fine-grained token
   * @param fetchImpl - The fetch to use, called with no `this`
   * @param options - The repository and the user agent
   */
  constructor(token: string, fetchImpl: typeof fetch, options: GithubApiOptions) {
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#repository = `${options.repository.owner}/${options.repository.name}`;
    this.#userAgent = options.userAgent;
  }

  /**
   * Reads one issue.
   * @param issue - The issue number
   * @returns The issue
   */
  async issue(issue: number): Promise<GithubResult<GithubIssue>> {
    return this.#call(`/repos/${this.#repository}/issues/${issue}`, {}, payload => readIssue(payload));
  }

  /**
   * Reads an issue's comments, oldest first, which is what makes the last line written the one
   * that counts. It walks the pages, so an issue with more than a hundred comments is read whole, up
   * to `MAX_COMMENT_PAGES`; past it the read fails rather than answer a thread without its last comments.
   * @param issue - The issue number
   * @returns The comments
   */
  async comments(issue: number): Promise<GithubResult<GithubComment[]>> {
    const found: GithubComment[] = [];
    for(let page = 1; page <= MAX_COMMENT_PAGES + 1; page++) {
      const read = await this.#call(`/repos/${this.#repository}/issues/${issue}/comments?per_page=${PAGE}&page=${page}`, {}, payload => listOf(payload).map(each => readComment(each)));
      if(!read.ok) return read;
      const listed = read.data ?? [];
      if(page > MAX_COMMENT_PAGES && listed.length > 0) break;
      found.push(...listed);
      if(listed.length < PAGE) return {ok: true, status: read.status, data: found};
    }
    return {ok: false, status: 200, error: `more than ${MAX_COMMENT_PAGES * PAGE} comments`};
  }

  /**
   * Closes an issue, as completed or as not planned.
   * @param issue - The issue number
   * @param reason - Why it closes
   * @returns The issue as it was left
   */
  async close(issue: number, reason: 'completed' | 'not_planned' = 'completed'): Promise<GithubResult<GithubIssue>> {
    return this.#call(`/repos/${this.#repository}/issues/${issue}`, {
      method: 'PATCH',
      body: {state: 'closed', state_reason: reason}
    }, payload => readIssue(payload));
  }

  /**
   * Comments on an issue, or on a pull request, whose conversation is the same endpoint.
   * @param issue - The issue or pull request number
   * @param body - The comment
   * @returns Whether it was written
   */
  async comment(issue: number, body: string): Promise<GithubResult<null>> {
    return this.#call(`/repos/${this.#repository}/issues/${issue}/comments`, {method: 'POST', body: {body}}, () => null);
  }

  /**
   * Adds one label to an issue, leaving the ones it carries.
   * @param issue - The issue number
   * @param label - The label to add
   * @returns Whether it was added
   */
  async addLabel(issue: number, label: string): Promise<GithubResult<null>> {
    return this.#call(`/repos/${this.#repository}/issues/${issue}/labels`, {method: 'POST', body: {labels: [label]}}, () => null);
  }

  /**
   * Takes one label off an issue, leaving the others. A 404 is a label somebody took off meanwhile.
   * @param issue - The issue number
   * @param label - The label to take off
   * @returns Whether it was taken off
   */
  async removeLabel(issue: number, label: string): Promise<GithubResult<null>> {
    return this.#call(`/repos/${this.#repository}/issues/${issue}/labels/${encodeURIComponent(label)}`, {method: 'DELETE'}, () => null);
  }

  /**
   * Searches the issues of this repository, a page of a hundred at a time up to `pages`, stopping
   * at the first page that comes back short.
   * @param query - The search, without the `repo:` qualifier, which this adds
   * @param pages - How many pages to walk at most, one by default
   * @returns The issues the search answered, pull requests included and marked as such
   */
  async search(query: string, pages = 1): Promise<GithubResult<GithubIssue[]>> {
    const q = encodeURIComponent(`repo:${this.#repository} ${query}`);
    const found: GithubIssue[] = [];
    let status = 200;
    for(let page = 1; page <= pages; page++) {
      const suffix = page === 1 ? '' : `&page=${page}`;
      const read = await this.#call(`/search/issues?q=${q}&per_page=${PAGE}${suffix}`, {}, (payload) => {
        const {items} = (payload ?? {}) as SearchPayload;
        return listOf(items).map(item => readIssue(item));
      });
      if(!read.ok) return read;
      status = read.status;
      found.push(...read.data ?? []);
      if((read.data ?? []).length < PAGE) break;
    }
    return {ok: true, status, data: found};
  }

  /**
   * One call, with the token and the headers GitHub asks for. Never throws: a network failure, a
   * status the API refused or a body that is not the JSON it promised comes back as the result.
   * @param path - The path, from the API's root
   * @param options - The method and the JSON body, a GET with neither by default
   * @param read - What the parsed response means for the caller
   * @returns The result
   */
  async #call<T>(path: string, options: {method?: string; body?: unknown;}, read: (payload: unknown) => T): Promise<GithubResult<T>> {
    // Called with no `this`: a Worker's global fetch throws "Illegal invocation" as a method of the client.
    const fetchImpl = this.#fetch;
    let response: Response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        method: options.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${this.#token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': this.#userAgent,
          ...options.body === undefined ? {} : {'Content-Type': 'application/json'}
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
      });
    } catch(err) {
      return {ok: false, status: 0, error: String(err)};
    }
    let text: string;
    try {
      text = await response.text();
    } catch(err) {
      return {ok: false, status: response.status, error: `unreadable body: ${String(err)}`};
    }
    if(!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: text.slice(0, ERROR_LENGTH) || `HTTP ${response.status}`,
        invalidCredential: refusesToken(response, text)
      };
    }
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      return {ok: false, status: response.status, error: `not JSON: ${text.slice(0, ERROR_LENGTH)}`};
    }
    try {
      return {ok: true, status: response.status, data: read(payload)};
    } catch(err) {
      return {ok: false, status: response.status, error: `unexpected payload: ${String(err)}`};
    }
  }

}

/**
 * An issue as the API answered it, the fields it did not spell out left at their empty value: a
 * missing one is never a reason to act.
 * @param payload - The issue as the API answered it
 * @returns The issue
 */
function readIssue(payload: unknown): GithubIssue {
  const {number, title, body, state, assignees, labels, user, author_association: association, pull_request: pull, updated_at: updatedAt, created_at: createdAt} = (payload ?? {}) as IssuePayload;
  const logins = listOf(assignees).map(each => (each as {login?: unknown;} | null)?.login).filter((login): login is string => typeof login === 'string');
  return {
    number: typeof number === 'number' ? number : 0,
    title: stringOf(title),
    body: stringOf(body),
    open: state === 'open',
    assigned: logins.length > 0,
    assignees: logins,
    labels: labelNames(labels),
    author: stringOf(user?.login),
    authorAssociation: stringOf(association),
    pull: pull !== undefined && pull !== null,
    updatedAt: stringOf(updatedAt),
    createdAt: stringOf(createdAt),
    ...typeof pull?.merged_at === 'string' ? {mergedAt: pull.merged_at} : {}
  };
}

/**
 * A comment as the API answered it.
 * @param payload - The comment as the API answered it
 * @returns The comment
 */
function readComment(payload: unknown): GithubComment {
  const {body, user, author_association: association, created_at: createdAt} = (payload ?? {}) as CommentPayload;
  return {body: stringOf(body), author: stringOf(user?.login), authorAssociation: stringOf(association), createdAt: stringOf(createdAt)};
}

/**
 * Whether GitHub refused the token: a 401, or a 403 that says nothing else. A 403 of a rate limit,
 * primary or secondary, of an archived repository or of a locked issue is not the token's; any
 * other 403 is, since GitHub words the token's refusals many ways (a missing permission, an SSO,
 * an OAuth or lifetime policy). The one reading of `GithubResult.invalidCredential`, exported so a
 * consumer's own calls read a refusal as the core's do.
 * @param response - The response, its status and headers
 * @param text - Its body
 * @returns Whether the token was refused
 */
export function refusesToken(response: {status: number; headers: Headers;}, text: string): boolean {
  if(response.status === 401) return true;
  if(response.status !== 403) return false;
  const {headers} = response;
  return !(headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after') || /rate limit|abuse detection|secondary|archived|is locked/i.test(text));
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
