import {type DispatcherConfig, isTrusted, type Target} from './config';
import {notReadyLabel, REASONS} from './dependencies';
import {type DispatchEvent, type EventStore, type FireQuery, OUTCOME_FIRED, OUTCOME_REJECTED, OUTCOME_RETRIED} from './events';
import {fireRoutine} from './fire';
import {GithubApi, type GithubClient} from './github/api';
import {branchIssue, type LabeledIssue, type MergedChild, parseIssueComment, parseLabeled, parseMergedChild, parsePullRequestLabeled, parsePullRequestState, parseUnlabeled, type PullRequestState, verifySignature} from './github/webhook';
import {holdOf, type IssueThread, readThread} from './holds';
import {type FinishReport, type Messages, messages, type Subject, WAIT_KINDS} from './messages';
import {consoleNotifier, type Notifier, type NotifyResult, withNotifyFailure} from './notifier';
import {timingSafeEqual} from './signature';

/**
 * The dispatcher's `fetch`: the GitHub webhook that fires a routine when a person puts the run
 * label on an issue, and closes the fire from what GitHub says; and the routes a run reports its
 * end and its waits to. Every decision is one row of the log, claimed by its delivery first.
 */

/** The Worker's bindings and secrets the core reads; a consumer's own pass through to its hooks and `targets`. */
export type DispatcherEnv = Record<string, unknown> & {
  /** Checks `POST /github`. */
  GITHUB_WEBHOOK_SECRET?: string;
  /** The fine-grained token of the GitHub client. */
  GITHUB_TOKEN?: string;
  /** Checks `POST /runs/finish` and `POST /runs/waiting`. */
  FINISH_SECRET?: string;
};

/** What the dispatcher works with, injected so a suite fakes it. */
export interface Deps {
  store: EventStore;
  fetch: typeof fetch;
  now: () => Date;
  /** The GitHub client; by default a real one on `fetch`, from `GITHUB_TOKEN`. */
  github?: GithubClient;
}

/** What a request is handled with, and what every hook receives. */
export interface Ctx {
  config: DispatcherConfig;
  env: DispatcherEnv;
  deps: Deps;
  /** Null without a token. */
  github: GithubClient | null;
  notifier: Notifier;
  messages: Messages;
}

/** What a consumer adds to the core; every hook is optional. */
export interface DispatcherHooks {
  /** A route the core does not serve. */
  route?(request: Request, url: URL, ctx: Ctx): Promise<Response | null>;
  /** A GitHub event the core does not read. */
  otherEvent?(event: string, payload: unknown, ctx: Ctx): Promise<Response | null>;
  /** A reason to skip a run label, asked before its thread is read. */
  brake?(labeled: LabeledIssue, ctx: Ctx): Promise<string | null>;
  /** A reason to hold a run label, asked after the core's holds. It makes its own writes. */
  hold?(thread: IssueThread, ctx: Ctx): Promise<string | null>;
  /** What follows `#<n>` in the text of a fire. */
  fireSuffix?(ctx: Ctx): Promise<string>;
  /** Takes over a refused fire: a detail logs it as `retried`, unalerted; null leaves it to the core. */
  onFireRefused?(subject: Subject, routine: string, status: number, ctx: Ctx): Promise<string | null>;
  /** Whether a refused fire waits for the retry pass unalerted, answered 200. */
  deferRefused?(status: number, ctx: Ctx): Promise<boolean>;
  /** Every pull request delivery `parsePullRequestState` reads, redeliveries included. */
  onPullRequest?(state: PullRequestState, ctx: Ctx): Promise<void>;
  /** A run's report, after the core logged it, with the body as sent. */
  onFinish?(finish: FinishReport, raw: Record<string, unknown>, ctx: Ctx): Promise<void>;
}

/** The dispatcher a Worker exports. */
export interface Dispatcher {
  fetch(request: Request, env: DispatcherEnv, deps: Deps): Promise<Response>;
}

/** GitHub refuses a request with no user agent. */
export const USER_AGENT = 'trellis-dispatcher';

/** The outcome of a run label on a Worker with no GitHub token. */
export const OUTCOME_NO_TOKEN = 'no github token';

/** The outcome of a routine `targets` answered null for. */
export const OUTCOME_NO_TARGET = 'no target';

/** The outcome of a merged pull request whose declared issues the core closed. */
export const OUTCOME_MERGED = 'merged';

/** The outcomes a run reports its end with. */
export const FINISH_OUTCOMES = ['pr', 'planned', 'amended', 'noop', 'stopped', 'error'] as const;

/** The link of a cloud session a fire, a finish or a wait may carry; any other is left out of the alert, the row and the comment. */
const SESSION_URL = /^https:\/\/claude\.ai\/code\/[\w-]{1,100}$/;

/** How many lines of a stop comment its close keeps, and how long. */
const COMMENT_DETAIL_LINES = 2;
const COMMENT_DETAIL_LENGTH = 200;

/** How long a finish's detail may be. */
const FINISH_DETAIL_LENGTH = 2000;

/** What a label asks for: the routine to fire, or why nothing fires. */
type Decision = {fire: true; issueClass: string; routine: string;} | {fire: false; reason: string; issueClass?: string;};

/** A claimed delivery's fire. */
interface Dispatch {
  deliveryId: string;
  subject: Subject;
  issueClass: string;
  routine: string;
  target: NonNullable<Target>;
  text: string;
  actor?: string;
}

/**
 * The dispatcher of a configuration.
 * @param config - The configuration, as `readConfig` answered it
 * @param options - The hooks, and the notifier (the Worker's log by default)
 * @returns The dispatcher
 */
export function createDispatcher(config: DispatcherConfig, options: {hooks?: DispatcherHooks; notifier?: Notifier;} = {}): Dispatcher {
  const hooks = options.hooks ?? {};
  const notifier = options.notifier ?? consoleNotifier;
  const catalogue = messages(config);
  const routes: Readonly<Record<string, (request: Request, ctx: Ctx) => Promise<Response>>> = {
    '/github': (request, ctx) => handleGithub(request, ctx, hooks),
    '/runs/finish': (request, ctx) => handleFinish(request, ctx, hooks),
    '/runs/waiting': (request, ctx) => handleWaiting(request, ctx)
  };
  return {
    async fetch(request, env, deps) {
      const token = typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN !== '' ? env.GITHUB_TOKEN : null;
      const github = deps.github ?? (token === null ? null : new GithubApi(token, deps.fetch, {repository: config.repository, userAgent: USER_AGENT}));
      const ctx: Ctx = {config, env, deps, github, notifier, messages: catalogue};
      const url = new URL(request.url);
      const route = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined;
      if(route) return request.method === 'POST' ? route(request, ctx) : new Response('method not allowed', {status: 405});
      return await hooks.route?.(request, url, ctx) ?? new Response('not found', {status: 404});
    }
  };
}

/**
 * Decides what the run label asks for, from the delivery alone.
 * @param labeled - The issue as the delivery carried it
 * @param config - The labels and the routines
 * @returns The routine to fire, or why nothing fires
 */
export function decide(labeled: LabeledIssue, config: DispatcherConfig): Decision {
  if(!labeled.open) return {fire: false, reason: REASONS.closed};
  if(labeled.assigned) return {fire: false, reason: REASONS.assigned};
  const notReady = notReadyLabel(labeled.labels, config);
  if(notReady) return {fire: false, reason: REASONS.carries(notReady)};
  if(labeled.classes.length !== 1) {
    return {fire: false, issueClass: labeled.classes.join(',') || undefined, reason: labeled.classes.length === 0 ? REASONS.noClass : REASONS.manyClasses};
  }
  const [issueClass] = labeled.classes;
  const routine = Object.hasOwn(config.routines.executor, issueClass) ? config.routines.executor[issueClass] : undefined;
  if(!routine) return {fire: false, issueClass, reason: `no executor routine for class ${issueClass}`};
  if(labeled.labels.includes(config.labels.human)) return {fire: false, issueClass, reason: REASONS.human(config.labels.human)};
  return {fire: true, issueClass, routine};
}

/**
 * The repository webhook: verifies and routes a delivery.
 * @param request - The delivery
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns 401 on a bad signature, 400 on a delivery it cannot read, 204 for what it ignores
 */
async function handleGithub(request: Request, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const body = await request.text();
  const secret = typeof ctx.env.GITHUB_WEBHOOK_SECRET === 'string' ? ctx.env.GITHUB_WEBHOOK_SECRET : undefined;
  if(!await verifySignature(secret, body, request.headers.get('X-Hub-Signature-256'))) return new Response('bad signature', {status: 401});
  const event = request.headers.get('X-GitHub-Event') ?? '';
  if(event === 'ping') return new Response('pong');
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return new Response('body is not JSON', {status: 400});
  }
  if(event !== 'issues' && event !== 'pull_request' && event !== 'issue_comment') {
    return await hooks.otherEvent?.(event, payload, ctx) ?? new Response(null, {status: 204});
  }
  const deliveryId = request.headers.get('X-GitHub-Delivery');
  if(!deliveryId) return new Response('missing delivery id', {status: 400});
  if(event === 'issues') return fromIssue(payload, deliveryId, ctx, hooks);
  if(event === 'issue_comment') return fromComment(payload, deliveryId, ctx);
  return fromPullRequest(payload, deliveryId, ctx, hooks);
}

/**
 * An `issues` delivery: the run label put starts a run, and taken off closes it.
 * @param payload - The delivery
 * @param deliveryId - Its id
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer
 */
async function fromIssue(payload: unknown, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const {config} = ctx;
  const withdrawn = parseUnlabeled(payload, config.labels.classes);
  if(withdrawn) {
    if(withdrawn.label !== config.labels.run) return noContent();
    return await closeFire({routines: executorRoutines(config), issue: withdrawn.issue}, 'stopped', ctx.messages.withdrawn, deliveryId, ctx) ?? noContent();
  }
  const labeled = parseLabeled(payload, config.labels.classes);
  if(!labeled || labeled.label !== config.labels.run) return noContent();
  if(!await ctx.deps.store.claim(deliveryId)) return duplicate();
  return runLabel(labeled, deliveryId, ctx, hooks);
}

/**
 * The run label on a claimed delivery: decided, braked, read, held, and fired when nothing stops it.
 * @param labeled - The issue as the delivery carried it
 * @param deliveryId - The claimed delivery
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer
 */
async function runLabel(labeled: LabeledIssue, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const subject = {issue: labeled.issue};
  const decision = decide(labeled, ctx.config);
  if(!decision.fire) return skip(deliveryId, {...subject, issueClass: decision.issueClass, outcome: decision.reason}, ctx);
  const {issueClass, routine} = decision;
  const braked = await hooks.brake?.(labeled, ctx) ?? null;
  if(braked !== null) return skip(deliveryId, {...subject, issueClass, outcome: braked}, ctx);
  if(!ctx.github) return skip(deliveryId, {...subject, issueClass, outcome: OUTCOME_NO_TOKEN}, ctx, ctx.messages.notRead(subject, OUTCOME_NO_TOKEN));
  const read = await readThread(ctx.github, labeled.issue);
  if(!read.ok) return skip(deliveryId, {...subject, issueClass, outcome: read.reason}, ctx, ctx.messages.notRead(subject, read.reason));
  const held = await holdOf(read.thread, {...ctx, github: ctx.github});
  if(held) return skip(deliveryId, {...subject, issueClass, outcome: held.outcome, detail: held.detail}, ctx);
  const hooked = await hooks.hold?.(read.thread, ctx) ?? null;
  if(hooked !== null) return skip(deliveryId, {...subject, issueClass, outcome: hooked}, ctx);
  const actor = labeled.sender || undefined;
  const target = ctx.config.targets(routine, actor, ctx.env);
  if(target === null) return skip(deliveryId, {...subject, issueClass, routine, outcome: OUTCOME_NO_TARGET, actor}, ctx, ctx.messages.noTarget(subject, routine));
  const suffix = await hooks.fireSuffix?.(ctx) ?? '';
  return fire({deliveryId, subject, issueClass, routine, target, text: `#${labeled.issue}${suffix}`, actor}, ctx, hooks);
}

/**
 * Fires a claimed delivery's routine and logs the fire with its text, which the retry pass repeats.
 * A refusal is alerted, since no run exists to report it, unless a hook takes it over.
 * @param dispatch - The delivery, its subject, the routine, its target and the text
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns 200 when the run started or was deferred, 502 when it was refused
 */
async function fire(dispatch: Dispatch, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const {subject, routine} = dispatch;
  const fired = await fireRoutine(dispatch.target, dispatch.text, ctx.deps.fetch);
  const result = {...fired, sessionUrl: cloudSession(fired.sessionUrl)};
  let outcome = result.ok ? OUTCOME_FIRED : OUTCOME_REJECTED;
  let detail: string | undefined;
  let deferred = false;
  if(!result.ok) {
    const refusal = `${result.status} ${result.error ?? ''}`.trim();
    const resumed = await hooks.onFireRefused?.(subject, routine, result.status, ctx) ?? null;
    if(resumed !== null) {
      outcome = OUTCOME_RETRIED;
      detail = `${refusal} | ${resumed}`;
    } else if(await hooks.deferRefused?.(result.status, ctx)) {
      detail = refusal;
      deferred = true;
    } else {
      const alert = await notify(ctx, ctx.messages.rejected(subject, routine, refusal, {minutes: ctx.config.timings.cronMinutes, max: ctx.config.timings.maxRetries}));
      detail = withNotifyFailure(refusal, alert);
    }
  } else if(ctx.config.sessionComment && result.sessionUrl && subject.issue !== undefined && ctx.github) {
    const written = await ctx.github.comment(subject.issue, ctx.messages.sessionLine(result.sessionUrl, routine, ctx.deps.now()));
    if(!written.ok) detail = `session comment on #${subject.issue} failed: ${written.status} ${written.error ?? ''}`.trim();
  }
  await record(dispatch.deliveryId, {
    kind: 'fire',
    ...subject,
    issueClass: dispatch.issueClass,
    routine,
    sessionUrl: result.sessionUrl,
    outcome,
    detail,
    fireText: dispatch.text,
    actor: dispatch.actor
  }, ctx);
  if(deferred) return new Response(`deferred ${routine}`);
  return result.ok ? new Response(`fired ${routine}`) : new Response('fire rejected', {status: 502});
}

/**
 * Logs a claimed delivery that fires nothing, alerting it when an alert is given.
 * @param deliveryId - The claimed delivery
 * @param event - The skip, without its kind
 * @param ctx - The context
 * @param alert - The alert to send first, if any
 * @returns 200 with the reason
 */
async function skip(deliveryId: string, event: Omit<DispatchEvent, 'kind'>, ctx: Ctx, alert?: string): Promise<Response> {
  const detail = alert === undefined ? event.detail : withNotifyFailure(event.detail, await notify(ctx, alert));
  await record(deliveryId, {kind: 'skip', ...event, detail}, ctx);
  return new Response(`skipped: ${event.outcome}`);
}

/**
 * Closes the fire a GitHub event just ended, when one is open: the alert and the `finish` row the
 * run's own report would write. The delivery is claimed only when there is something to close.
 * @param query - The routines and what the run is about
 * @param outcome - The outcome of the finish
 * @param detail - What the event says
 * @param deliveryId - The delivery
 * @param ctx - The context
 * @returns The answer, or null when no fire is open
 */
async function closeFire(query: FireQuery, outcome: string, detail: string | undefined, deliveryId: string, ctx: Ctx): Promise<Response | null> {
  const {open} = await ctx.deps.store.fireStatus(query);
  if(!open) return null;
  if(!await ctx.deps.store.claim(deliveryId)) return duplicate();
  const report: FinishReport = {issue: open.issue, ref: open.ref, routine: open.routine, outcome, detail, sessionUrl: open.sessionUrl};
  const alert = await notify(ctx, ctx.messages.finish(report));
  await record(deliveryId, {kind: 'finish', ...report, detail: withNotifyFailure(detail, alert)}, ctx);
  return new Response(`closed ${open.routine}`);
}

/**
 * An `issue_comment` delivery: a stop mark on its first line, by a trusted author, closes the run.
 * @param payload - The delivery
 * @param deliveryId - Its id
 * @param ctx - The context
 * @returns The answer
 */
async function fromComment(payload: unknown, deliveryId: string, ctx: Ctx): Promise<Response> {
  const comment = parseIssueComment(payload);
  if(!comment || !isTrusted(ctx.config, comment.author.association)) return noContent();
  const [first, ...rest] = comment.body.split('\n');
  if(!ctx.config.marks.stop.includes(first.trim())) return noContent();
  return await closeFire({routines: executorRoutines(ctx.config), issue: comment.issue}, 'stopped', firstLines(rest) || undefined, deliveryId, ctx) ?? noContent();
}

/**
 * A `pull_request` delivery: one from an issue branch, opened or labelled as configured, closes the
 * run of its issue; a merge closes the issues it declares, when configured; and the hook sees it.
 * @param payload - The delivery
 * @param deliveryId - Its id
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer
 */
async function fromPullRequest(payload: unknown, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const {pullRequest} = ctx.config;
  let response: Response | null = null;
  const labeled = parsePullRequestLabeled(payload);
  if(labeled && pullRequest.closeOn.label !== undefined && labeled.label === pullRequest.closeOn.label) {
    response = await closePull(labeled.branch, labeled.pull, deliveryId, ctx);
  }
  const state = parsePullRequestState(payload);
  if(state?.action === 'opened' && pullRequest.closeOn.opened) response = await closePull(state.branch, state.pull, deliveryId, ctx);
  const merged = pullRequest.closeDeclared ? parseMergedChild(payload, pullRequest.issueBranch, ctx.config.repository) : null;
  if(merged?.merged) response = await closeDeclared(merged, deliveryId, ctx);
  if(state) await hooks.onPullRequest?.(state, ctx);
  return response ?? noContent();
}

/**
 * Closes the run of the issue a pull request's branch delivers.
 * @param branch - The head branch
 * @param pull - The pull request
 * @param deliveryId - The delivery
 * @param ctx - The context
 * @returns The answer, or null when the branch names no issue or no fire is open
 */
async function closePull(branch: string, pull: number, deliveryId: string, ctx: Ctx): Promise<Response | null> {
  const issue = branchIssue(branch, ctx.config.pullRequest.issueBranch);
  if(issue === null) return null;
  return closeFire({routines: executorRoutines(ctx.config), issue}, 'pr', `PR #${pull}`, deliveryId, ctx);
}

/**
 * Closes the issues a merged pull request declares that are still open, once per delivery. A
 * read or a close that fails is logged and alerted; it is not retried.
 * @param merged - The merged pull request
 * @param deliveryId - The delivery
 * @param ctx - The context
 * @returns The answer
 */
async function closeDeclared(merged: MergedChild, deliveryId: string, ctx: Ctx): Promise<Response | null> {
  const {github} = ctx;
  if(!github) {
    console.error(`closing the issues of pr #${merged.pull}: no github token`);
    return null;
  }
  if(!await ctx.deps.store.claim(deliveryId)) return duplicate();
  const closed: number[] = [];
  const failed: string[] = [];
  for(const issue of merged.closes) {
    const read = await github.issue(issue);
    const result = read.ok && read.data?.open ? await github.close(issue) : read;
    if(result.ok) {
      if(read.data?.open) closed.push(issue);
      continue;
    }
    const failure = `${result === read ? 'issue' : 'close'} ${result.status} ${result.error ?? ''}`.trim();
    console.error(`closing #${issue} of pr #${merged.pull} failed: ${failure}`);
    const alert = await notify(ctx, ctx.messages.closeFailed(issue, merged.pull, failure));
    failed.push(withNotifyFailure(`failed #${issue}: ${failure}`, alert) ?? '');
  }
  const detail = [closed.length > 0 ? `closed ${closed.map(each => `#${each}`).join(', ')}` : '', ...failed].filter(Boolean).join('; ');
  await record(deliveryId, {kind: 'skip', ref: `pr#${merged.pull}`, outcome: OUTCOME_MERGED, detail: detail || undefined}, ctx);
  return new Response(`${OUTCOME_MERGED} pr#${merged.pull}`);
}

/**
 * `POST /runs/finish`: the report a run sends at its end, alerted unless GitHub already closed it.
 * @param request - The report
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns 200, 401 without the secret, 400 on a report out of shape
 */
async function handleFinish(request: Request, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const body = await authorizedBody(request, ctx);
  if(body instanceof Response) return body;
  const {issue, ref, routine, outcome, detail, session_url: sessionUrl} = body;
  if(issue !== undefined && !positiveInteger(issue)) return badRequest('issue must be a positive integer');
  if(ref !== undefined && !shortString(ref, 100)) return badRequest('ref must be a short string');
  if(issue === undefined && ref === undefined) return badRequest('issue or ref is required');
  if(typeof routine !== 'string' || routine === '') return badRequest('routine is required');
  if(typeof outcome !== 'string' || !(FINISH_OUTCOMES as readonly string[]).includes(outcome)) return badRequest(`outcome must be one of ${FINISH_OUTCOMES.join(', ')}`);
  const report: FinishReport = {
    issue: issue as number | undefined,
    ref: ref as string | undefined,
    routine,
    outcome,
    sessionUrl: cloudSession(sessionUrl),
    detail: typeof detail === 'string' ? detail.slice(0, FINISH_DETAIL_LENGTH) : undefined
  };
  const {open, closed} = await ctx.deps.store.fireStatus({routines: [routine], issue: report.issue, refs: report.ref === undefined ? undefined : [report.ref]});
  const alert = !open && closed ? null : await notify(ctx, ctx.messages.finish(report));
  await ctx.deps.store.append({kind: 'finish', ...report, detail: alert ? withNotifyFailure(report.detail, alert) : report.detail});
  await hooks.onFinish?.(report, {...body, session_url: report.sessionUrl}, ctx);
  return new Response('recorded');
}

/**
 * `POST /runs/waiting`: a cloud session that waits for a person. Only the alert, no row.
 * @param request - The wait
 * @param ctx - The context
 * @returns 200, 401 without the secret, 400 on a wait out of shape, 502 when the alert fails
 */
async function handleWaiting(request: Request, ctx: Ctx): Promise<Response> {
  const body = await authorizedBody(request, ctx);
  if(body instanceof Response) return body;
  const {issue, branch, type, message, session_url: sessionUrl} = body;
  if(issue !== undefined && !positiveInteger(issue)) return badRequest('issue must be a positive integer');
  if(branch !== undefined && !shortString(branch, 200)) return badRequest('branch must be a short string');
  if(issue === undefined && branch === undefined) return badRequest('issue or branch is required');
  if(typeof type !== 'string' || !Object.hasOwn(WAIT_KINDS, type)) return badRequest(`type must be one of ${Object.keys(WAIT_KINDS).join(', ')}`);
  if(typeof message !== 'string' || message.trim() === '') return badRequest('message is required');
  const alert = await notify(ctx, ctx.messages.waiting({
    issue: issue as number | undefined,
    branch: branch as string | undefined,
    type,
    message: message.trim(),
    sessionUrl: cloudSession(sessionUrl)
  }));
  if(!alert.ok) return new Response(alert.error ?? 'alert failed', {status: 502});
  return new Response('sent');
}

/**
 * The JSON body of a request that carries the finish secret.
 * @param request - The request
 * @param ctx - The context
 * @returns The body, or the 401 or 400 to answer
 */
async function authorizedBody(request: Request, ctx: Ctx): Promise<Record<string, unknown> | Response> {
  const secret = ctx.env.FINISH_SECRET;
  if(typeof secret !== 'string' || secret === '' || !timingSafeEqual(request.headers.get('Authorization') ?? '', `Bearer ${secret}`)) {
    return new Response('unauthorized', {status: 401});
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest('body is not JSON');
  }
  if(typeof body !== 'object' || body === null || Array.isArray(body)) return badRequest('body is not a JSON object');
  return body as Record<string, unknown>;
}

/**
 * Writes a claimed delivery's row. A row that cannot be written is logged and alerted, so the
 * decision it records is not lost silently; the answer stays that of the decision.
 * @param deliveryId - The claimed delivery
 * @param event - The row
 * @param ctx - The context
 */
async function record(deliveryId: string, event: DispatchEvent, ctx: Ctx): Promise<void> {
  try {
    await ctx.deps.store.complete(deliveryId, event);
  } catch(err) {
    console.error(`writing the row of ${deliveryId} (${event.outcome}) failed: ${String(err)}`);
    await notify(ctx, ctx.messages.logFailed({issue: event.issue, ref: event.ref}, event.routine, event.outcome, String(err)));
  }
}

/**
 * Sends an alert, logging a failure.
 * @param ctx - The context
 * @param message - The alert
 * @returns How it went
 */
async function notify(ctx: Ctx, message: string): Promise<NotifyResult> {
  const result = await ctx.notifier.send(message);
  if(!result.ok) console.error(`alert failed: ${result.error ?? 'unknown'}`);
  return result;
}

/**
 * The routines a run label fires, each once.
 * @param config - The routines
 * @returns Their names
 */
function executorRoutines(config: DispatcherConfig): string[] {
  return [...new Set(Object.values(config.routines.executor))];
}

/**
 * The first lines of a comment, which the close it causes keeps as its detail.
 * @param lines - The lines after the mark
 * @returns The detail
 */
function firstLines(lines: readonly string[]): string {
  return lines.map(line => line.trim()).filter(Boolean).slice(0, COMMENT_DETAIL_LINES).join(' ').slice(0, COMMENT_DETAIL_LENGTH);
}

/**
 * A session URL a run sent, when it is a cloud session's; any other is left out of the alert and the row.
 * @param value - What the body carried
 * @returns The URL, or undefined
 */
function cloudSession(value: unknown): string | undefined {
  return typeof value === 'string' && SESSION_URL.test(value) ? value : undefined;
}

function positiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function shortString(value: unknown, max: number): boolean {
  return typeof value === 'string' && value !== '' && value.length <= max;
}

function badRequest(reason: string): Response {
  return new Response(reason, {status: 400});
}

function duplicate(): Response {
  return new Response('duplicate delivery');
}

function noContent(): Response {
  return new Response(null, {status: 204});
}
