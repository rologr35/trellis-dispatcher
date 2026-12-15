import {byEventOrder, CLOSE_DELIVERY_PREFIX, columnsOf, type DeliveryOutcome, type DispatchEvent, type EventRow, type EventStore, eventOrderOf, type FailedClose, failedCloseOf, type FireQuery, type FireStatus, HOLD_WAITING, OUTCOME_CLOSE_FAILED, OUTCOME_DEFERRED, OUTCOME_EXPIRED, OUTCOME_FIRED, OUTCOME_PENDING, OUTCOME_REJECTED, OUTCOME_RELEASE_FAILED, OUTCOME_RELEASING, OUTCOME_RETRIED, recordsKeptLabel, rejectedOf, releaseRef, RETRY_DELIVERY_PREFIX, type RejectedFire, type UnclosedFire, unclosedOf} from '../events';
import type {CheckRuns, GithubClient, GithubComment, GithubIssue, GithubPullRequest, GithubResult, PullsClient, WorkflowRuns} from '../github/api';
import {hmacHex} from '../signature';
import {MIN_PENDING_AGE_MINUTES, MINUTE_MS} from '../time';

/**
 * The fakes and builders a suite of the dispatcher, or of a consumer, builds its cases from: the
 * event store in memory, a GitHub client that records its calls, a fetch that answers from
 * fixtures, and a signed webhook request. None touches a network.
 */

/**
 * Orders rows oldest first, by the ordering of the log.
 * @param a - One row
 * @param b - The other
 * @returns The sort order
 */
function byRowOrder(a: EventRow, b: EventRow): number {
  return byEventOrder(eventOrderOf(a), eventOrderOf(b));
}

/**
 * `later` was written after `earlier`, as the D1 store orders them.
 * @param later - One row
 * @param earlier - The other
 * @returns Whether `later` comes after
 */
function isLater(later: EventRow, earlier: EventRow): boolean {
  return byRowOrder(later, earlier) > 0;
}

/**
 * Two rows are about the same subject: the same issue or the same ref of the first.
 * @param row - The row whose subject counts
 * @param other - The row compared
 * @returns Whether they share it
 */
function sameSubject(row: EventRow, other: EventRow): boolean {
  return (row.issue !== null && other.issue === row.issue) || (row.ref !== null && other.ref === row.ref);
}

/**
 * The moment before which a pending claim is stale: the cutoff, held at least
 * `MIN_PENDING_AGE_MINUTES` before now, as `D1EventStore.expireStalePending` counts it in SQL.
 * @param cutoff - The cutoff asked for
 * @param now - The moment now
 * @returns The moment
 */
function staleBefore(cutoff: Date, now: Date): Date {
  return new Date(Math.min(cutoff.getTime(), now.getTime() - MIN_PENDING_AGE_MINUTES * MINUTE_MS));
}

/** The event store in memory, with the semantics of `D1EventStore` and its rows in the shape of the table. */
export class MemoryEventStore implements EventStore {

  /** The rows, in the order they were written. */
  readonly rows: EventRow[] = [];

  readonly #now: () => Date;

  #nextId = 1;

  /**
   * An empty store.
   * @param now - The clock that stamps the rows, the real one by default
   */
  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  async claim(deliveryId: string): Promise<boolean> {
    if(this.rows.some(row => row.delivery_id === deliveryId)) return false;
    this.#insert({kind: 'skip', outcome: OUTCOME_PENDING}, deliveryId);
    return true;
  }

  async complete(deliveryId: string, event: DispatchEvent): Promise<void> {
    const existing = this.rows.find(row => row.delivery_id === deliveryId);
    if(existing) Object.assign(existing, columnsOf(event));
    else this.#insert(event, deliveryId);
  }

  async append(event: DispatchEvent): Promise<void> {
    this.#insert(event, null);
  }

  async unclosedFires(cutoff: Date): Promise<UnclosedFire[]> {
    const limit = cutoff.toISOString();
    return this.#started()
      .filter(row => row.created_at <= limit && row.alerted_at === null && !this.#closed(row))
      .map(row => unclosedOf(row));
  }

  async markAlerted(id: number): Promise<void> {
    const row = this.rows.find(each => each.id === id);
    if(row) row.alerted_at = this.#stamp();
  }

  async fireStatus(query: FireQuery): Promise<FireStatus> {
    const refs = query.refs ?? [];
    const since = query.startedSince?.toISOString();
    const fires = this.#started().filter(row => query.routines.includes(row.routine ?? '')
      && ((query.issue !== undefined && row.issue === query.issue) || (row.ref !== null && refs.includes(row.ref)))
      && (since === undefined || row.created_at > since));
    const open = fires.find(row => !this.#closed(row));
    return open ? {open: unclosedOf(open), closed: false} : {closed: fires.length > 0};
  }

  async rejectedFires(cutoff: Date, deferredCutoff?: Date): Promise<RejectedFire[]> {
    const limit = cutoff.toISOString();
    const deferredLimit = (deferredCutoff ?? cutoff).toISOString();
    const isRetry = (row: EventRow) => row.delivery_id?.startsWith(RETRY_DELIVERY_PREFIX) ?? false;
    return this.rows
      .filter(row => row.kind === 'fire' && row.outcome === OUTCOME_REJECTED && row.routine !== null && row.fire_text !== null
        && row.created_at >= deferredLimit && (row.created_at >= limit || this.#attempts(RETRY_DELIVERY_PREFIX, row).some(attempt => attempt.outcome === OUTCOME_DEFERRED))
        && row.alerted_at === null && row.delivery_id !== null && !isRetry(row)
        && !this.rows.some(later => later.kind === 'fire' && later.routine === row.routine && sameSubject(row, later) && isLater(later, row)
          && (later.outcome === OUTCOME_FIRED || !isRetry(later)))
        && !this.#attempts(RETRY_DELIVERY_PREFIX, row).some(attempt => attempt.outcome === OUTCOME_PENDING))
      .sort(byRowOrder)
      .map(row => {
        const attempts = this.#attempts(RETRY_DELIVERY_PREFIX, row);
        return rejectedOf(row, attempts.length, attempts.filter(attempt => attempt.outcome === OUTCOME_DEFERRED).length);
      });
  }

  async markRetried(id: number): Promise<void> {
    const row = this.rows.find(each => each.id === id);
    if(row?.outcome === OUTCOME_REJECTED || row?.outcome === OUTCOME_CLOSE_FAILED) row.outcome = OUTCOME_RETRIED;
  }

  async failedCloses(cutoff: Date): Promise<FailedClose[]> {
    const limit = cutoff.toISOString();
    return this.rows
      .filter(row => row.kind === 'skip' && row.outcome === OUTCOME_CLOSE_FAILED && row.issue !== null && row.delivery_id === null
        && row.created_at >= limit && row.alerted_at === null)
      .sort(byRowOrder)
      .map(row => failedCloseOf(row, this.#attempts(CLOSE_DELIVERY_PREFIX, row).length));
  }

  async expireStalePending(cutoff: Date): Promise<number> {
    const limit = staleBefore(cutoff, this.#now()).toISOString();
    const stale = this.rows.filter(row => row.kind === 'skip' && row.outcome === OUTCOME_PENDING && row.created_at < limit);
    for(const row of stale) row.outcome = OUTCOME_EXPIRED;
    return stale.length;
  }

  async outcomeOf(deliveryId: string): Promise<DeliveryOutcome | undefined> {
    const row = this.rows.find(each => each.delivery_id === deliveryId);
    return row ? {outcome: row.outcome ?? '', createdAt: row.created_at} : undefined;
  }

  async holdKeptLabel(issue: number): Promise<boolean> {
    return recordsKeptLabel(this.#latestWait(issue)?.detail);
  }

  async releaseTookLabel(issue: number): Promise<boolean> {
    const held = this.#latestWait(issue);
    if(!held) return false;
    const latest = this.rows.filter(row => row.kind === 'skip' && row.ref === releaseRef(issue)
      && (row.outcome === OUTCOME_RELEASING || row.outcome === OUTCOME_RELEASE_FAILED) && isLater(row, held)).sort(byRowOrder).at(-1);
    return latest?.outcome === OUTCOME_RELEASING;
  }

  async countFires(routines: readonly string[], since: Date): Promise<number> {
    const limit = since.toISOString();
    return this.rows.filter(row => row.kind === 'fire' && row.outcome === OUTCOME_FIRED && routines.includes(row.routine ?? '') && row.created_at > limit).length;
  }

  async reclaim(deliveryId: string, outcome: string): Promise<boolean> {
    const row = this.rows.find(each => each.delivery_id === deliveryId && each.outcome === outcome);
    if(!row) return false;
    row.outcome = OUTCOME_PENDING;
    row.created_at = this.#stamp();
    return true;
  }

  #latestWait(issue: number): EventRow | undefined {
    return this.rows.filter(row => row.kind === 'skip' && row.issue === issue && (row.outcome ?? '').startsWith(HOLD_WAITING)).sort(byRowOrder).at(-1);
  }

  async heldForDependency(): Promise<number[]> {
    const waits = (row: EventRow) => (row.outcome ?? '').startsWith(HOLD_WAITING);
    const held = this.rows.filter(row => row.kind === 'skip' && row.issue !== null && waits(row)
      && !this.rows.some(later => later.issue === row.issue && isLater(later, row)
        && (later.kind === 'fire' || (later.kind === 'skip' && !waits(later) && later.outcome !== OUTCOME_PENDING && later.outcome !== OUTCOME_EXPIRED))));
    return [...new Set(held.map(row => row.issue ?? 0))].sort((a, b) => a - b);
  }

  /**
   * The rows of the attempts of a row: those whose delivery opens with the prefix, its id and a colon.
   * @param prefix - The delivery prefix of the attempts
   * @param row - The row they retry
   * @returns The rows
   */
  #attempts(prefix: string, row: EventRow): EventRow[] {
    return this.rows.filter(each => each.delivery_id?.startsWith(`${prefix}${row.id}:`));
  }

  /**
   * The started fires, oldest first.
   * @returns The rows
   */
  #started(): EventRow[] {
    return this.rows.filter(row => row.kind === 'fire' && row.outcome === OUTCOME_FIRED && row.routine !== null).sort(byRowOrder);
  }

  /**
   * Whether a finish closes a started fire: a later finish of its routine on its issue or ref.
   * @param fire - The fire
   * @returns Whether it is closed
   */
  #closed(fire: EventRow): boolean {
    return this.rows.some(row => row.kind === 'finish' && row.routine === fire.routine && sameSubject(fire, row) && isLater(row, fire));
  }

  /**
   * Writes a new row.
   * @param event - What it records
   * @param deliveryId - Its delivery, or null
   */
  #insert(event: DispatchEvent, deliveryId: string | null): void {
    this.rows.push({
      id: this.#nextId++,
      created_at: this.#stamp(),
      delivery_id: deliveryId,
      alerted_at: null,
      ...columnsOf(event)
    });
  }

  /**
   * The moment now, as the table writes it.
   * @returns ISO 8601
   */
  #stamp(): string {
    return this.#now().toISOString();
  }
}

/** A call the fake GitHub client received. */
export interface GithubCall {
  method: FakeMethod;
  args: unknown[];
}

/**
 * A failure of the fake GitHub client: a status, which flags `invalidCredential` for a 401 or a
 * 403 as the real client does for a token refused, or the status with the flag given otherwise.
 */
export type FakeFailure = number | {status: number; invalidCredential?: boolean;};

/** A method of the fake: of the issue client, or of the merge's reads. */
export type FakeMethod = keyof GithubClient | keyof PullsClient;

/**
 * What the fake GitHub client answers, read at each call, so a suite may change it after building
 * the fake. Only an issue's labels are read once, at the first call that needs them, and then
 * kept as `addLabel` and `removeLabel` change them. A read of an issue it does not hold answers a 404, and of comments or a search,
 * nothing; a write succeeds, except taking off a label an issue it holds does not carry (an issue
 * given without `labels` carries none), which answers a 404 as GitHub does. Labels added or taken
 * off, and a close, show in the issue read afterwards.
 */
export interface FakeGithubData {
  issues?: Record<number, Partial<GithubIssue>>;
  comments?: Record<number, GithubComment[]>;
  /** What every search answers, unless `searchByQuery` is set. */
  search?: Partial<GithubIssue>[];
  /**
   * Answers a search from `issues` instead: the open ones that carry every `label:` the query
   * names and none of its `-label:`, a name quoted or not, oldest first for `sort:created-asc`.
   */
  searchByQuery?: boolean;
  /** The open pull requests, oldest first; `openPullRequests` answers those of its base. */
  pullRequests?: Partial<GithubPullRequest>[];
  /** The check runs of each head, by its sha; a head it does not hold has none. */
  checkRuns?: Record<string, CheckRuns>;
  /** The workflow runs of each head, by its sha; a head it does not hold has none. */
  workflowRuns?: Record<string, WorkflowRuns>;
  /** The jobs of each workflow run, by its id; a run it does not hold has none. */
  workflowJobs?: Record<number, CheckRuns>;
  /** Methods that fail, with the status they fail with. */
  failing?: Partial<Record<FakeMethod, FakeFailure>>;
}

/**
 * An issue with every field, the given ones over an open issue with nothing on it.
 * @param fields - What differs
 * @returns The issue
 */
export function githubIssue(fields: Partial<GithubIssue> = {}): GithubIssue {
  return {
    number: 1,
    title: '',
    body: '',
    open: true,
    assigned: false,
    assignees: [],
    labels: [],
    author: '',
    authorAssociation: '',
    pull: false,
    updatedAt: '',
    createdAt: '',
    ...fields
  };
}

/**
 * An open pull request with every field, the given ones over a ready one of `owner/repo` into `main`.
 * @param fields - What differs
 * @returns The pull request
 */
export function githubPullRequest(fields: Partial<GithubPullRequest> = {}): GithubPullRequest {
  return {
    number: 1,
    title: '',
    body: '',
    draft: false,
    labels: [],
    branch: '',
    headSha: '',
    base: 'main',
    sameRepository: true,
    ...fields
  };
}

/** A GitHub client, and the merge's reads, that answer from data and record every call, in order. */
export class FakeGithub implements GithubClient, PullsClient {

  /** The calls, in the order they came. */
  readonly calls: GithubCall[] = [];

  readonly #data: FakeGithubData;

  /** The labels of each issue it holds once a call read them, as `addLabel` and `removeLabel` leave them. */
  readonly #labels = new Map<number, string[]>();

  /** The issues `close` closed. */
  readonly #closed = new Set<number>();

  /** The assignees of each issue `removeAssignees` changed, as it left them. */
  readonly #assignees = new Map<number, string[]>();

  /**
   * A client over some data.
   * @param data - What it answers
   */
  constructor(data: FakeGithubData = {}) {
    this.#data = data;
  }

  async issue(issue: number): Promise<GithubResult<GithubIssue>> {
    return this.#answer('issue', [issue], () => {
      const found = this.#data.issues?.[issue];
      return found ? this.#held(issue, found) : undefined;
    });
  }

  async comments(issue: number): Promise<GithubResult<GithubComment[]>> {
    return this.#answer('comments', [issue], () => this.#data.comments?.[issue] ?? []);
  }

  async close(issue: number, reason: 'completed' | 'not_planned' = 'completed'): Promise<GithubResult<GithubIssue>> {
    return this.#answer('close', [issue, reason], () => {
      this.#closed.add(issue);
      return this.#held(issue, this.#data.issues?.[issue] ?? {});
    });
  }

  async comment(issue: number, body: string): Promise<GithubResult<null>> {
    return this.#answer('comment', [issue, body], () => null);
  }

  async addLabel(issue: number, label: string): Promise<GithubResult<null>> {
    return this.#answer('addLabel', [issue, label], () => {
      const labels = this.#labelsOf(issue);
      if(labels && !labels.includes(label)) labels.push(label);
      return null;
    });
  }

  async removeLabel(issue: number, label: string): Promise<GithubResult<null>> {
    return this.#answer('removeLabel', [issue, label], () => {
      const labels = this.#labelsOf(issue);
      if(!labels) return null;
      const at = labels.indexOf(label);
      if(at === -1) return undefined;
      labels.splice(at, 1);
      return null;
    });
  }

  async removeAssignees(issue: number, logins: readonly string[]): Promise<GithubResult<null>> {
    return this.#answer('removeAssignees', [issue, logins], () => {
      const current = this.#assignees.get(issue) ?? [...this.#data.issues?.[issue]?.assignees ?? []];
      this.#assignees.set(issue, current.filter(login => !logins.includes(login)));
      return null;
    });
  }

  async search(query: string, pages = 1): Promise<GithubResult<GithubIssue[]>> {
    return this.#answer('search', [query, pages], () => (this.#data.searchByQuery ? this.#byQuery(query) : (this.#data.search ?? []).map(each => githubIssue(each))));
  }

  async openPullRequests(base: string): Promise<GithubResult<GithubPullRequest[]>> {
    return this.#answer('openPullRequests', [base], () => (this.#data.pullRequests ?? []).map(each => githubPullRequest(each)).filter(each => each.base === base));
  }

  async checkRuns(sha: string): Promise<GithubResult<CheckRuns>> {
    return this.#answer('checkRuns', [sha], () => this.#data.checkRuns?.[sha] ?? {total: 0, runs: []});
  }

  async workflowRuns(sha: string): Promise<GithubResult<WorkflowRuns>> {
    return this.#answer('workflowRuns', [sha], () => this.#data.workflowRuns?.[sha] ?? {total: 0, runs: []});
  }

  async workflowJobs(run: number): Promise<GithubResult<CheckRuns>> {
    return this.#answer('workflowJobs', [run], () => this.#data.workflowJobs?.[run] ?? {total: 0, runs: []});
  }

  /**
   * The open issues of its data a query's labels select, as `searchByQuery` reads it.
   * @param query - The query
   * @returns The issues, oldest first when the query sorts so, else in the order of their numbers
   */
  #byQuery(query: string): GithubIssue[] {
    const terms = [...query.matchAll(/(-?)label:(?:"([^"]*)"|(\S+))/g)].map(match => ({without: match[1] === '-', label: match[2] ?? match[3]}));
    const found = Object.entries(this.#data.issues ?? {}).map(([number, fields]) => this.#held(Number(number), fields))
      .filter(issue => issue.open && terms.every(term => issue.labels.includes(term.label) !== term.without));
    return query.includes('sort:created-asc') ? found.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : found;
  }

  /**
   * An issue as it stands now: its data, its labels and assignees as the calls left them, closed if
 * `close` closed it.
   * @param issue - The issue number
   * @param fields - Its data
   * @returns The issue
   */
  #held(issue: number, fields: Partial<GithubIssue>): GithubIssue {
    const assignees = this.#assignees.get(issue);
    const assigned = assignees === undefined ? {} : {assignees: [...assignees], assigned: assignees.length > 0};
    return githubIssue({number: issue, ...fields, labels: [...this.#labelsOf(issue) ?? fields.labels ?? []], ...assigned, ...this.#closed.has(issue) ? {open: false} : {}});
  }

  /**
   * The labels of an issue it holds, read from its data at the first call that needs them.
   * @param issue - The issue number
   * @returns The live list, or undefined for an issue it does not hold
   */
  #labelsOf(issue: number): string[] | undefined {
    const known = this.#labels.get(issue);
    if(known) return known;
    const fields = this.#data.issues?.[issue];
    if(!fields) return undefined;
    const labels = [...fields.labels ?? []];
    this.#labels.set(issue, labels);
    return labels;
  }

  /**
   * Records a call and answers it.
   * @param method - The method called
   * @param args - Its arguments
   * @param read - The data it answers, undefined for a 404
   * @returns The result
   */
  #answer<T>(method: FakeMethod, args: unknown[], read: () => T | undefined): GithubResult<T> {
    this.calls.push({method, args});
    const failing = this.#data.failing?.[method];
    if(failing !== undefined) {
      const status = typeof failing === 'number' ? failing : failing.status;
      const invalidCredential = typeof failing === 'number' ? undefined : failing.invalidCredential;
      return {ok: false, status, error: `${method} failed`, invalidCredential: invalidCredential ?? (status === 401 || status === 403)};
    }
    const data = read();
    return data === undefined ? {ok: false, status: 404, error: 'Not Found', invalidCredential: false} : {ok: true, status: 200, data};
  }
}

/** One answer of `recordingFetch`. */
export interface FetchFixture {
  /** The method it answers, any by default. */
  method?: string;
  /** The URL's path it answers: exact as a string, or a pattern. */
  path: string | RegExp;
  /** 200 by default. */
  status?: number;
  /** Sent as JSON. */
  body?: unknown;
}

/** A request `recordingFetch` received. */
export interface RecordedRequest {
  url: string;
  method: string;
  /** The body as text, absent when there was none. */
  body?: string;
}

/** The statuses a response cannot carry a body with. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** A fetch that records each request it receives. */
export type RecordingFetch = typeof fetch & {readonly requests: RecordedRequest[];};

/**
 * A fetch that answers from fixtures, the first that matches, and a 404 for anything else, and
 * records the URL and method of every request: given to a real `GithubApi`, a suite asserts what
 * reached GitHub, and that nothing reached `/merge` or `/graphql`.
 * @param fixtures - The answers
 * @returns The fetch, with its `requests`
 */
export function recordingFetch(fixtures: readonly FetchFixture[] = []): RecordingFetch {
  const requests: RecordedRequest[] = [];
  const fake = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const body = request.body === null ? undefined : await request.text();
    requests.push({url: request.url, method: request.method, ...body === undefined ? {} : {body}});
    const {pathname} = new URL(request.url);
    const fixture = fixtures.find(each => (each.method === undefined || each.method.toUpperCase() === request.method)
      && (typeof each.path === 'string' ? each.path === pathname : pathname.search(each.path) !== -1));
    if(!fixture) return Response.json({message: 'Not Found'}, {status: 404});
    const status = fixture.status ?? 200;
    if(NULL_BODY_STATUSES.has(status)) return new Response(null, {status});
    return Response.json(fixture.body ?? null, {status});
  };
  return Object.assign(fake, {requests});
}

/** What a signed webhook request carries. */
export interface WebhookRequestOptions {
  /** The webhook secret it is signed with. */
  secret: string;
  /** `X-GitHub-Event`. */
  event: string;
  /** `X-GitHub-Delivery`. */
  delivery: string;
  /** The delivery body, serialized as JSON. */
  payload: unknown;
  /** Where it is sent, `https://dispatcher.example/github` by default. */
  url?: string;
}

/**
 * A webhook request as GitHub sends one, signed in the form `src/github/webhook.ts` verifies:
 * `X-Hub-Signature-256` as `sha256=<hex>` of the body.
 * @param options - The secret, the event, the delivery and the payload
 * @returns The request
 */
export async function signedWebhook(options: WebhookRequestOptions): Promise<Request> {
  const body = JSON.stringify(options.payload);
  return new Request(options.url ?? 'https://dispatcher.example/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': options.event,
      'X-GitHub-Delivery': options.delivery,
      'X-Hub-Signature-256': `sha256=${await hmacHex(options.secret, body)}`
    },
    body
  });
}
