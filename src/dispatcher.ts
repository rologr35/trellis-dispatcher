import {type DispatcherConfig, isRoutineName, type MergeConfig, isStopMark, isTrusted, NAME_LENGTH, type Target} from './config';
import {dependencyVerdict, notReadyLabel, REASONS} from './dependencies';
import {CHAIN_DELIVERY_PREFIX, chainRef, CLOSE_DELIVERY_PREFIX, type DispatchEvent, type RejectedFire, type EventStore, type FireQuery, INVALID_TOKEN_DELIVERY_PREFIX, MERGE_DELIVERY_PREFIX, MERGE_FULL_DELIVERY_PREFIX, HOLD_QUOTA, OUTCOME_CHAIN_FAILED, OUTCOME_CHAIN_TAKEN, OUTCOME_CHAINED, OUTCOME_CLOSE_FAILED, OUTCOME_DEFERRED, OUTCOME_FIRED, OUTCOME_QUOTA_UNREADABLE, OUTCOME_REJECTED, OUTCOME_RELEASE_FAILED, OUTCOME_RELEASING, OUTCOME_RETRIED, PULL_REF_PREFIX, releaseRef, REMOVE_LABEL_CALL, RETRY_DELIVERY_PREFIX, UNBLOCK_DELIVERY_PREFIX, type UnclosedFire} from './events';
import {cloudSession, fireRoutine} from './fire';
import {failureOf, GithubApi, type GithubClient, type GithubIssue, GithubPulls, type GithubResult, type PullsClient} from './github/api';
import {branchIssue, classesOf, type LabeledIssue, type LabeledPullRequest, type MergedChild, parseIssueComment, parseLabeled, parseMergedChild, parsePullRequestLabeled, parsePullRequestState, parseUnlabeled, type PullRequestState, verifySignature} from './github/webhook';
import {holdOf, holdRun, type IssueThread, openDependencies, readThread} from './holds';
import {type ChecksState, checksState, MERGE_CANDIDATES, MERGE_LOOKUPS, type MergeCandidate, type MergeResult, mergeNext, mergeVerdict, pullVerdict, workflowRun, workflowState} from './merge';
import {type FinishReport, type Messages, messages, type RetriedFire, type Subject, WAIT_KINDS} from './messages';
import {afterAnswer, alertFailure, consoleNotifier, logFailedAlert, type Notifier, type NotifyResult, withNotifyFailure} from './notifier';
import {sha256Hex, timingSafeEqual} from './signature';
import {HOUR_MS, MINUTE_MS} from './time';

/**
 * The dispatcher's `fetch`: the GitHub webhook that fires a routine when a person puts the run
 * label on an issue, and closes the fire from what GitHub says; and the routes a run reports its
 * end and its waits to. Every decision is one row of the log, claimed by its delivery first.
 * Its `scheduled`: the passes of a cron tick, which alert the fires that never closed, retry the
 * refused ones and the declared closes that failed, unblock the issues held for a dependency, start
 * the next queued issue with `chain`, and hand a ready pull request to `hooks.merge` with `merge`.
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
  /**
   * In a Worker, `fetch.bind(globalThis)`: a hook that calls `ctx.deps.fetch(…)` calls it as a method
   * of the deps, and an unbound global `fetch` then throws "Illegal invocation". The core calls it with no `this`.
   */
  fetch: typeof fetch;
  now: () => Date;
  /** The GitHub client; by default a real one on `fetch`, from `GITHUB_TOKEN`. */
  github?: GithubClient;
  /** The reads of the merge; by default real ones on `fetch`, from `GITHUB_TOKEN`, built only with `merge` in the configuration. */
  pulls?: PullsClient;
  /**
   * The Worker's `ctx.waitUntil`, bound. With it, the alerts of a GitHub delivery go after the answer,
   * in the order sent, so a notifier that hangs cannot hold the answer for each of them; the rows of
   * those alerts then carry no `alert failed`, which is only logged. The alerts that keep their result
   * (a hook's own send, a failed dependency-hold write, an alert sent once under a claim) stay awaited.
   * Without it all are awaited. The cron passes and `/runs/*` always await theirs.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** What a request is handled with, and what every hook receives. */
export interface Ctx {
  config: DispatcherConfig;
  env: DispatcherEnv;
  deps: Deps;
  /** Null without a token. */
  github: GithubClient | null;
  notifier: Notifier;
  /**
   * Set on the context of a GitHub delivery when `deps.waitUntil` is given: the notifier the core's own
   * alerts go through, which answers `{ok: true}` before the send. `notifier` stays the real one, so a
   * hook that reads the result of its own `ctx.notifier.send` reads what the transport answered.
   */
  alerts?: Notifier;
  messages: Messages;
}

/** A GitHub delivery as a hook receives it. */
export interface GithubDelivery {
  /** `X-GitHub-Event`. */
  event: string;
  /** `X-GitHub-Delivery`: the key the core claims the delivery under when it acts on it. */
  id: string;
  /** The body, parsed. */
  payload: unknown;
}

/** What a consumer adds to the core; every hook is optional. */
export interface DispatcherHooks {
  /** A route the core does not serve. */
  route?(request: Request, url: URL, ctx: Ctx): Promise<Response | null>;
  /** A GitHub event the core does not read. */
  otherEvent?(event: string, payload: unknown, ctx: Ctx): Promise<Response | null>;
  /**
   * An `issues` or `issue_comment` delivery the core answered without claiming it, called after the
   * core, for example: another label, an issue opened, the run label taken off with no fire to close
   * and no wait to withdraw, a comment created that is no stop mark, a comment edited or deleted, a
   * stop mark by an untrusted author or with no fire to close and no wait to withdraw. The payload
   * says which. Its response is the answer, 204 for null. One the core claims while handling it, or
   * finds claimed then, never reaches it, but the core can own the id from an earlier delivery of it
   * (a stop mark redelivered once its fire closed): a hook that writes claims `delivery.id` first,
   * through `ctx.deps.store`, and acts only when that claim answers true, so that one id is the
   * core's or the hook's.
   */
  issueEvent?(delivery: GithubDelivery, ctx: Ctx): Promise<Response | null>;
  /**
   * A reason to skip a run label, asked before its thread is read, and again after the read when the
   * issue then carries another class, with the labels and the class it carries now. It can thus be
   * asked twice for one delivery, and a null answer is no run: the read, a hold or a missing target
   * can still stop it. A brake that limits runs counts the fires of the log, not its own answers.
   */
  brake?(labeled: LabeledIssue, ctx: Ctx): Promise<string | null>;
  /**
   * A run label skipped because the issue carries a `labels.notReady` label, after its skip is
   * logged, with the issue (its labels as the delivery or the read that found the label says) and
   * the first not-ready label it carries. The core sends no alert of its own. Never asked by a retry.
   */
  onNotReady?(labeled: LabeledIssue, label: string, ctx: Ctx): Promise<void>;
  /** A reason to hold a run label, asked after the core's holds. It makes its own writes. */
  hold?(thread: IssueThread, ctx: Ctx): Promise<string | null>;
  /** What follows `#<n>` in the text of a fire. */
  fireSuffix?(ctx: Ctx): Promise<string>;
  /**
   * Takes over a refused fire, a first fire or a retry: a detail logs it as `retried`, unalerted,
   * and the retry pass lists it no more; null leaves it to the core.
   */
  onFireRefused?(subject: Subject, routine: string, status: number, ctx: Ctx): Promise<string | null>;
  /**
   * Whether a refused fire waits for the retry pass unalerted: a first fire is answered 200; a retry
   * is logged `deferred` and spends no attempt, until the last tick of its window gives it up.
   */
  deferRefused?(status: number, ctx: Ctx): Promise<boolean>;
  /**
   * The mandate of a refused fire the retry pass is about to send again: undefined leaves it to the
   * core, which reads the issue against the run label; null says it stands, and the retry fires with
   * no read; a reason withdraws it, logged `withdrawn` as the core's own withdrawal.
   */
  retryMandate?(fire: RejectedFire, ctx: Ctx): Promise<string | null | undefined>;
  /** A started fire with no close past `timings.unclosedAfterHours`: true takes it, and the core marks it with no alert. */
  onUnclosed?(fire: UnclosedFire, ctx: Ctx): Promise<boolean>;
  /**
   * The consumer's own passes of a cron tick, run after the core's, in this order. A `MovablePass`
   * named among them runs that core pass there instead of at its own place; one the configuration
   * does not run is passed over.
   */
  passes?: readonly (Pass | MovablePass)[];
  /**
   * A pull request delivery `parsePullRequestState` reads (`opened`, `reopened`, `edited`, `closed`),
   * redeliveries included, after the core.
   * The core claims `delivery.id` whenever it closes something (a fire, declared issues), so a hook
   * that acts once per delivery claims `HOOK_DELIVERY_PREFIX + delivery.id` instead.
   */
  onPullRequest?(state: PullRequestState, ctx: Ctx, delivery: GithubDelivery): Promise<void>;
  /**
   * A `pull_request` `labeled` delivery of `pullRequest.closeOn.label` that closes a fire, with that
   * fire, after the core claimed `delivery.id` and before it sends the finish alert: a text ends the
   * alert. Not asked for a delivery that closes nothing, nor for the other closes. A hook that throws
   * is logged, and the alert goes without its text. It never claims `delivery.id`, which the core holds.
   */
  onLabelClose?(fire: UnclosedFire, labeled: LabeledPullRequest, ctx: Ctx, delivery: GithubDelivery): Promise<string | null>;
  /**
   * A run's report, after the core logged it, with the body as sent, but for one key: a `session_url`
   * off the cloud session host is blanked to undefined, and one the run did not send stays absent.
   */
  onFinish?(finish: FinishReport, raw: Record<string, unknown>, ctx: Ctx): Promise<void>;
  /**
   * A pull request the rule of the merge accepts, asked before `merge`: a reason leaves it to a
   * person, unlogged, and the pass reads it again on the next tick; null lets it go. Asked only with
   * `merge` in the configuration.
   */
  mergeVeto?(candidate: MergeCandidate, ctx: Ctx): Promise<string | null>;
  /**
   * The merge of a pull request the core picked, with the consumer's own token and call, pinned to
   * `candidate.pull.headSha`: the core holds no call that merges. Required with `merge` in the
   * configuration, never asked without it. One attempt per head: what it answers, or throws, is
   * logged and alerted, and that head is not tried again; but a refusal with `next: 'wait'` is logged
   * unalerted, and one with `next: 'retry'` is logged unalerted and its head tried again on the next
   * tick (with a store that has `reclaim`; without it, it is alerted as a failure). `then` is the
   * deprecated alias of `next`; with both given, `next` is read.
   */
  merge?(candidate: MergeCandidate, ctx: Ctx): Promise<MergeResult>;
  /**
   * The entries the chain tries first, in that order, read from the consumer's own store: asked on
   * each advance once a slot is free and the quota allows. The core's search of `chain.label`
   * follows them, so an issue the quota queued is not lost; null is no entries. One that throws is
   * logged and ends the advance, since the search alone would start another queue.
   * Asked only with `chain` in the configuration.
   */
  chainQueue?(ctx: Ctx, now: Date): Promise<readonly ChainEntry[] | null>;
  /**
   * Asked before each start of the chain, once an issue is picked and before any write: a reason
   * starts nothing on that advance, logged to the console with no row; null lets the start go. One
   * that throws is logged and counts as a reason. Asked only with `chain` in the configuration.
   */
  chainBrake?(issue: number, ctx: Ctx, now: Date): Promise<string | null>;
}

/** An issue of the chain's queue as `hooks.chainQueue` answers it. */
export interface ChainEntry {
  issue: number;
  /**
   * The logins of a cut run's claim, which a chain with `startBy: 'fire'` takes off the issue before
   * it starts it; an issue assigned to anyone else is passed over. Not read with `startBy: 'label'`.
   */
  release?: readonly string[];
}

/** A pass of a cron tick. One that throws is logged, and the next runs. */
export interface Pass {
  name: string;
  run(ctx: Ctx, now: Date): Promise<void>;
}

/** The core passes `hooks.passes` may place among its own: the two optional ones, which read GitHub the most. */
export type MovablePass = 'advanceChain' | 'mergeReady';

/** The names of the movable passes, as `hooks.passes` gives them. */
const MOVABLE_PASSES: readonly MovablePass[] = ['advanceChain', 'mergeReady'];

/** The dispatcher a Worker exports. */
export interface Dispatcher {
  fetch(request: Request, env: DispatcherEnv, deps: Deps): Promise<Response>;
  /**
   * One cron tick: the core passes, then the hook passes.
   * @param now - The tick's moment, which every cutoff and key of the tick counts from
   */
  scheduled(env: DispatcherEnv, deps: Deps, now: Date): Promise<void>;
}

/** GitHub refuses a request with no user agent. */
export const USER_AGENT = 'trellis-dispatcher';

/** The outcome of a run label on a Worker with no GitHub token. */
export const OUTCOME_NO_TOKEN = 'no github token';

/** The outcome of a routine `targets` answered null for. */
export const OUTCOME_NO_TARGET = 'no target';

/** The outcome of a merged pull request whose declared issues the core closed. */
export const OUTCOME_MERGED = 'merged';

/** The outcome of a pull request `hooks.merge` merged. */
export const OUTCOME_AUTO_MERGED = 'auto-merged';

/** The outcome of a pull request `hooks.merge` did not merge. */
export const OUTCOME_MERGE_FAILED = 'merge failed';

/** The outcome of a pull request `hooks.merge` took a step short of a merge on, `next: 'wait'` (or its deprecated alias `then`): no alert, its head spent. */
export const OUTCOME_MERGE_WAITING = 'merge waiting';

/** The outcome of a pull request `hooks.merge` asked to retry, `next: 'retry'` (or its deprecated alias `then`): no alert, its head tried again on the next tick. */
export const OUTCOME_MERGE_DEFERRED = 'merge deferred';

/** The outcome of a held issue whose run label the core put back, or whose unblocking it alerted. */
export const OUTCOME_UNBLOCKED = 'unblocked';

/** The outcome of an unblocking that failed, which the next tick tries again. */
export const OUTCOME_UNBLOCK_FAILED = 'unblock failed';

/** The outcome of a retry dropped because the person withdrew its mandate. */
export const OUTCOME_WITHDRAWN = 'withdrawn';

/** The outcome of an issue whose wait for a dependency a person withdrew, which ends the wait. */
export const OUTCOME_WAIT_WITHDRAWN = 'wait withdrawn';

/** The outcome of an unblocking dropped because the wait ended while the pass worked on it. */
export const OUTCOME_WAIT_ENDED = 'wait ended';

/** The outcome of an alert sent once under its delivery. */
export const OUTCOME_ALERTED = 'alerted';

/** The outcomes a run reports its end with. */
export const FINISH_OUTCOMES = ['pr', 'planned', 'amended', 'noop', 'stopped', 'error'] as const;

/** How many lines of a stop comment its close keeps, and how long. */
const COMMENT_DETAIL_LINES = 2;
const COMMENT_DETAIL_LENGTH = 200;

/** How long a finish's detail may be. */
const FINISH_DETAIL_LENGTH = 2000;

/** What a label asks for: the routine to fire, or why nothing fires. */
type Decision = {fire: true; issueClass: string; routine: string;} | {fire: false; reason: string; issueClass?: string; notReady?: string;};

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
  if(config.merge && !hooks.merge) throw new Error('config.merge needs hooks.merge, which makes the merge: the core holds no call that merges');
  const notifier = options.notifier ?? consoleNotifier;
  const catalogue = messages(config);
  const routes: Readonly<Record<string, (request: Request, ctx: Ctx) => Promise<Response>>> = {
    '/github': (request, ctx) => handleGithub(request, ctx.deps.waitUntil ? {...ctx, alerts: afterAnswer(ctx.notifier, ctx.deps.waitUntil)} : ctx, hooks),
    '/runs/finish': (request, ctx) => handleFinish(request, ctx, hooks),
    '/runs/waiting': (request, ctx) => handleWaiting(request, ctx)
  };
  const contextOf = (env: DispatcherEnv, deps: Deps): Ctx => {
    const token = tokenOf(env);
    const github = deps.github ?? (token === null ? null : new GithubApi(token, deps.fetch, {repository: config.repository, userAgent: USER_AGENT}));
    return {config, env, deps, github, notifier, messages: catalogue};
  };
  const movable: Readonly<Record<MovablePass, Pass | null>> = {
    advanceChain: config.chain ? {name: 'advanceChain', run: (ctx, now) => advanceChain(ctx, now, hooks)} : null,
    mergeReady: config.merge ? {name: 'mergeReady', run: (ctx, now) => mergeReady(ctx, now, hooks)} : null
  };
  const placed = (hooks.passes ?? []).filter(each => typeof each === 'string');
  for(const [at, name] of placed.entries()) {
    if(!MOVABLE_PASSES.includes(name)) throw new Error(`hooks.passes names ${String(name)}, which is no core pass it may place: ${MOVABLE_PASSES.join(', ')}`);
    if(placed.indexOf(name) !== at) throw new Error(`hooks.passes names ${name} twice`);
  }
  const passes: readonly Pass[] = [
    {name: 'expireStalePending', run: expireStalePending},
    {name: 'sweepUnclosed', run: (ctx, now) => sweepUnclosed(ctx, now, hooks)},
    {name: 'retryRejected', run: (ctx, now) => retryRejected(ctx, now, hooks)},
    {name: 'retryDeclaredCloses', run: retryDeclaredCloses},
    {name: 'labelUnblocked', run: labelUnblocked},
    ...[...MOVABLE_PASSES.filter(name => !placed.includes(name)).map(name => movable[name]), ...(hooks.passes ?? []).map(each => typeof each === 'string' ? movable[each] : each)]
      .filter((each): each is Pass => each !== null)
  ];
  return {
    async fetch(request, env, deps) {
      const ctx = contextOf(env, deps);
      const url = new URL(request.url);
      const route = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : undefined;
      if(route) return request.method === 'POST' ? route(request, ctx) : new Response('method not allowed', {status: 405});
      return await hooks.route?.(request, url, ctx) ?? new Response('not found', {status: 404});
    },
    async scheduled(env, deps, now) {
      const ctx = contextOf(env, deps);
      if(!ctx.github) console.error('scheduled: no github token: the passes that read GitHub skip their reads, and a retry fires without reading its issue again');
      for(const pass of passes) {
        try {
          await pass.run(ctx, now);
        } catch(err) {
          console.error(`pass ${pass.name} failed: ${String(err)}`);
        }
      }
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
  if(notReady) return {fire: false, reason: REASONS.carries(notReady), notReady};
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
 * Decides what the run label asks for from the issue as just read: the label still on it, and then
 * `decide` on what it is now. The one reading of a fresh read, for the first fire and its retry.
 * @param read - The issue as GitHub answered it
 * @param config - The labels and the routines
 * @returns The routine to fire, or why nothing fires
 */
function decideRead(read: GithubIssue, config: DispatcherConfig): Decision {
  const {run} = config.labels;
  const {labels} = read;
  if(!labels.includes(run)) return {fire: false, reason: REASONS.takenOff(run)};
  return decide(labeledOf(read, config), config);
}

/**
 * The issue as just read, as a run label's delivery would carry it, with no sender.
 * @param read - The issue as GitHub answered it
 * @param config - The labels
 * @returns The labeled issue
 */
function labeledOf(read: GithubIssue, config: DispatcherConfig): LabeledIssue {
  const {run, classes} = config.labels;
  const {labels} = read;
  return {label: run, issue: read.number, open: read.open, assigned: read.assigned, labels, classes: classesOf(labels, classes), author: {login: read.author, association: read.authorAssociation}, sender: ''};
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
  const delivery: GithubDelivery = {event, id: deliveryId, payload};
  if(event === 'pull_request') return fromPullRequest(delivery, ctx, hooks);
  const answered = event === 'issues' ? await fromIssue(payload, deliveryId, ctx, hooks) : await fromComment(payload, deliveryId, ctx, hooks);
  return answered ?? await hooks.issueEvent?.(delivery, ctx) ?? noContent();
}

/**
 * An `issues` delivery: the run label put starts a run, and taken off closes it.
 * @param payload - The delivery
 * @param deliveryId - Its id
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer, or null when the core did not claim the delivery
 */
async function fromIssue(payload: unknown, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks): Promise<Response | null> {
  const {config} = ctx;
  const withdrawn = parseUnlabeled(payload, config.labels.classes);
  if(withdrawn) {
    if(withdrawn.label !== config.labels.run) return null;
    return await closeFire({routines: executorRoutines(config), issue: withdrawn.issue}, 'stopped', ctx.messages.withdrawn, deliveryId, ctx, hooks)
      ?? (await tookKeptLabel(withdrawn.issue, ctx.deps.store) ? await withdrawWait(withdrawn.issue, withdrawn.sender, undefined, deliveryId, ctx) : null);
  }
  const labeled = parseLabeled(payload, config.labels.classes);
  if(!labeled || labeled.label !== config.labels.run) return null;
  if(!await ctx.deps.store.claim(deliveryId)) return duplicate();
  return runLabel(labeled, deliveryId, ctx, hooks);
}

/**
 * Whether a run label taken off an issue was a person's removal of one a dependency hold left on:
 * one the hold could not take off and no release has taken since. Judged by the log, never by the
 * sender, since the core's token can be the account of the person.
 * @param issue - The issue
 * @param store - The log
 * @returns Whether it was
 */
async function tookKeptLabel(issue: number, store: EventStore): Promise<boolean> {
  return await store.holdKeptLabel(issue) && !await store.releaseTookLabel(issue);
}

/**
 * The run label on a claimed delivery: decided, braked, read, decided again on the read (and braked
 * again for another class), held, and fired when nothing stops it. The read is the newer truth: a delivery late, redelivered or already
 * withdrawn fires nothing, and the class the issue carries now is the one fired.
 * @param labeled - The issue as the delivery carried it
 * @param deliveryId - The claimed delivery
 * @param ctx - The context
 * @param hooks - The hooks
 * @param options - `chained`: a start of the chain, whose pick asked `hooks.brake` already, with the class it judged
 * @returns The answer
 */
async function runLabel(labeled: LabeledIssue, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks, options: {chained?: {issueClass: string | undefined;};} = {}): Promise<Response> {
  const subject = {issue: labeled.issue};
  const decision = decide(labeled, ctx.config);
  if(!decision.fire) return notReadyAfter(await skip(deliveryId, {...subject, issueClass: decision.issueClass, outcome: decision.reason}, ctx), decision, labeled, ctx, hooks);
  const delivered = {...subject, issueClass: decision.issueClass};
  const braked = options.chained ? null : await hooks.brake?.(labeled, ctx) ?? null;
  if(braked !== null) return skip(deliveryId, {...delivered, outcome: braked}, ctx);
  if(!ctx.github) return skip(deliveryId, {...delivered, outcome: OUTCOME_NO_TOKEN}, ctx, ctx.messages.notRead(subject, OUTCOME_NO_TOKEN));
  const read = await readThread(ctx.github, labeled.issue);
  if(!read.ok) return skip(deliveryId, {...delivered, outcome: read.reason}, ctx, ctx.messages.notRead(subject, read.reason));
  const fresh = decideRead(read.thread.issue, ctx.config);
  if(!fresh.fire) {
    // A label already off decides nothing, so its row names no `issue`: with one it would end a
    // dependency hold, such as the one whose own write took the label off.
    if(fresh.reason === REASONS.takenOff(ctx.config.labels.run)) return skip(deliveryId, {outcome: fresh.reason, detail: `#${labeled.issue}`}, ctx, undefined, subject);
    const now = {...labeled, labels: read.thread.issue.labels};
    return notReadyAfter(await skip(deliveryId, {...subject, issueClass: fresh.issueClass, outcome: fresh.reason}, ctx), fresh, now, ctx, hooks);
  }
  const {issueClass, routine} = fresh;
  if(issueClass !== (options.chained ? options.chained.issueClass : decision.issueClass)) {
    // The brake judged the delivery's class: the one that would fire now is put to it too.
    const rebraked = await hooks.brake?.({...labeled, labels: read.thread.issue.labels, classes: [issueClass]}, ctx) ?? null;
    if(rebraked !== null) return skip(deliveryId, {...subject, issueClass, outcome: rebraked}, ctx);
  }
  const held = await holdOf(read.thread, {...ctx, github: ctx.github});
  if(held) return skip(deliveryId, {...subject, issueClass, outcome: held.outcome, detail: held.detail}, ctx);
  const hooked = await hooks.hold?.(read.thread, ctx) ?? null;
  if(hooked !== null) return skip(deliveryId, {...subject, issueClass, outcome: hooked}, ctx);
  const actor = labeled.sender || undefined;
  const target = ctx.config.targets(routine, actor, ctx.env);
  if(target === null) return skip(deliveryId, {...subject, issueClass, routine, outcome: OUTCOME_NO_TARGET, actor}, ctx, ctx.messages.noTarget(subject, routine));
  const quota = await quotaHold(read.thread, issueClass, {...ctx, github: ctx.github});
  if(quota) return skip(deliveryId, {...subject, issueClass, routine, outcome: quota.outcome, detail: quota.detail, actor}, ctx);
  await unqueue(read.thread.issue, {...ctx, github: ctx.github});
  const suffix = await hooks.fireSuffix?.(ctx) ?? '';
  return fire({deliveryId, subject, issueClass, routine, target, text: `#${labeled.issue}${suffix}`, actor}, ctx, hooks);
}

/**
 * The hold of a run at the quota, with its writes made: the run label off, and a comment, or with
 * `chain` the chain label on, so the chain fires it once the window frees (with `startBy: 'fire'`
 * the run label stays on, since that chain fires what carries both); an issue of a class only a
 * person starts, which the chain never starts, gets the comment. A store that cannot count holds
 * every run, unwritten, alerted once a day. A retry never comes here: its first fire was checked.
 * @param thread - The issue about to fire
 * @param issueClass - The class it fires as
 * @param ctx - The context, with its client
 * @returns The hold, or null when the run may fire
 */
async function quotaHold(thread: IssueThread, issueClass: string, ctx: Ctx & {github: GithubClient;}): Promise<{outcome: string; detail?: string;} | null> {
  const {quota, chain, labels} = ctx.config;
  if(!quota) return null;
  const now = ctx.deps.now();
  const spent = await quotaSpent(ctx, now);
  if(spent === false) return null;
  if(spent === undefined) {
    await quotaUnreadable(ctx, now);
    return {outcome: OUTCOME_QUOTA_UNREADABLE};
  }
  const outcome = `${HOLD_QUOTA}${quota.fires} fires in ${quota.windowHours} h`;
  if(chain && !labels.humanOnlyClasses.includes(issueClass)) return holdRun(thread, ctx, outcome, [chain.label], undefined, {keepRun: chain.startBy === 'fire'});
  return holdRun(thread, ctx, outcome, [], ctx.messages.quotaHold(quota.fires, quota.windowHours));
}

/**
 * Alerts once a day a quota the store cannot count.
 * @param ctx - The context
 * @param now - The moment
 */
async function quotaUnreadable(ctx: Ctx, now: Date): Promise<void> {
  await alertOnce(ctx, `quota-unreadable:${now.toISOString().slice(0, 10)}`, ctx.messages.quotaUnreadable());
}

/**
 * Whether the quota is spent: the executor fires of its window at or above its count.
 * @param ctx - The context
 * @param now - The moment the window ends at
 * @returns Whether it is, false with no quota, undefined when the store cannot count
 */
async function quotaSpent(ctx: Ctx, now: Date): Promise<boolean | undefined> {
  const {quota} = ctx.config;
  if(!quota) return false;
  const {store} = ctx.deps;
  if(!store.countFires) return undefined;
  return await store.countFires(executorRoutines(ctx.config), before(now, quota.windowHours * HOUR_MS)) >= quota.fires;
}

/**
 * Tells `hooks.onNotReady` of a run label skipped for a not-ready label, once its skip is logged.
 * A hook that throws is logged: the delivery is claimed and decided, and its answer stands.
 * @param response - The answer of the skip
 * @param decision - What the run label was decided as
 * @param labeled - The issue, with the labels the decision read
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer of the skip
 */
async function notReadyAfter(response: Response, decision: Decision, labeled: LabeledIssue, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  if(decision.fire || decision.notReady === undefined || !hooks.onNotReady) return response;
  try {
    await hooks.onNotReady(labeled, decision.notReady, ctx);
  } catch(err) {
    console.error(`onNotReady of #${labeled.issue} failed: ${String(err)}`);
  }
  return response;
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
  const result = await fireRoutine(dispatch.target, dispatch.text, ctx.deps.fetch);
  let outcome = result.ok ? OUTCOME_FIRED : OUTCOME_REJECTED;
  let detail: string | undefined;
  let deferred = false;
  let tokenRefused = false;
  if(!result.ok) {
    const refusal = failureOf(result);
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
  } else {
    const comment = await sessionComment(subject, result.sessionUrl, routine, ctx);
    detail = comment.failure;
    tokenRefused = comment.invalidCredential === true;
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
  if(tokenRefused) await invalidToken(ctx, ctx.deps.now());
  if(deferred) return new Response(`deferred ${routine}`);
  return result.ok ? new Response(`fired ${routine}`) : new Response('fire rejected', {status: 502});
}

/**
 * Closes an issue unless it is closed already or is a pull request, which GitHub's own closing
 * words never close: the one reading of a declared close, at the merge and in its retry.
 * @param github - The client
 * @param issue - The issue
 * @param read - The issue as already read, if it was
 * @returns Whether this call closed it, or the failure worded by the call that failed
 */
async function closeIfOpen(github: GithubClient, issue: number, read?: GithubResult<GithubIssue>): Promise<{ok: true; closed: boolean;} | {ok: false; failure: string; invalidCredential?: boolean;}> {
  const state = read ?? await github.issue(issue);
  if(!state.ok || !state.data) return {ok: false, failure: `issue ${failureOf(state)}`, invalidCredential: state.invalidCredential};
  if(!state.data.open || state.data.pull) return {ok: true, closed: false};
  const closed = await github.close(issue);
  return closed.ok ? {ok: true, closed: true} : {ok: false, failure: `close ${failureOf(closed)}`, invalidCredential: closed.invalidCredential};
}

/**
 * Comments the session line of a fire on its issue, when configured.
 * @param subject - What the fire is about
 * @param sessionUrl - Its session
 * @param routine - Its routine
 * @param ctx - The context
 * @returns The failure of the comment for the row's detail, and whether GitHub refused the token
 */
async function sessionComment(subject: Subject, sessionUrl: string | undefined, routine: string, ctx: Ctx): Promise<{failure?: string; invalidCredential?: boolean;}> {
  if(!ctx.config.sessionComment || !sessionUrl || subject.issue === undefined || !ctx.github) return {};
  const written = await ctx.github.comment(subject.issue, ctx.messages.sessionLine(sessionUrl, routine, ctx.deps.now()));
  return written.ok ? {} : {failure: `session comment on #${subject.issue} failed: ${failureOf(written)}`, invalidCredential: written.invalidCredential};
}

/**
 * Logs a claimed delivery that fires nothing, alerting it when an alert is given.
 * @param deliveryId - The claimed delivery
 * @param event - The skip, without its kind
 * @param ctx - The context
 * @param alert - The alert to send first, if any; its failure goes in the row's detail unless the alert is sent after the answer
 * @param subject - What an alert of a failed write names, when the row does not carry it
 * @returns 200 with the reason
 */
async function skip(deliveryId: string, event: Omit<DispatchEvent, 'kind'>, ctx: Ctx, alert?: string, subject?: Subject): Promise<Response> {
  const detail = alert === undefined ? event.detail : withNotifyFailure(event.detail, await notify(ctx, alert));
  await record(deliveryId, {kind: 'skip', ...event, detail}, ctx, subject);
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
 * @param hooks - The hooks, for the chain's advance after the close
 * @param extra - What ends the alert, given the fire it closes
 * @returns The answer, or null when no fire is open
 */
async function closeFire(query: FireQuery, outcome: string, detail: string | undefined, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks, extra?: (open: UnclosedFire) => Promise<string | null>): Promise<Response | null> {
  const {open} = await ctx.deps.store.fireStatus(query);
  if(!open) return null;
  if(!await ctx.deps.store.claim(deliveryId)) return duplicate();
  const report: FinishReport = {issue: open.issue, ref: open.ref, routine: open.routine, outcome, detail, sessionUrl: open.sessionUrl};
  const alert = await notify(ctx, ctx.messages.finish(report, await extra?.(open) ?? undefined));
  await record(deliveryId, {kind: 'finish', ...report, detail: withNotifyFailure(detail, alert)}, ctx);
  await chainAfter(ctx, hooks);
  return new Response(`closed ${open.routine}`);
}

/**
 * An `issue_comment` delivery: a stop mark on its first line, by a trusted author, closes the run,
 * or withdraws the wait of an issue with none open.
 * @param payload - The delivery
 * @param deliveryId - Its id
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer, or null when the core did not claim the delivery
 */
async function fromComment(payload: unknown, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks): Promise<Response | null> {
  const comment = parseIssueComment(payload);
  if(!comment || !isTrusted(ctx.config, comment.author.association)) return null;
  if(!isStopMark(ctx.config, comment.body)) return null;
  const detail = firstLines(comment.body.split('\n').slice(1)) || undefined;
  return await closeFire({routines: executorRoutines(ctx.config), issue: comment.issue}, 'stopped', detail, deliveryId, ctx, hooks)
    ?? await withdrawWait(comment.issue, comment.sender, detail, deliveryId, ctx);
}

/**
 * Ends the wait of an issue held for a dependency, on a person's word, so that no pass resumes it.
 * The delivery is claimed only when there is a wait to end.
 * @param issue - The issue
 * @param sender - Who withdrew it, empty when the delivery did not say
 * @param detail - What the event says
 * @param deliveryId - The delivery
 * @param ctx - The context
 * @returns The answer, or null when the issue waits for nothing
 */
async function withdrawWait(issue: number, sender: string, detail: string | undefined, deliveryId: string, ctx: Ctx): Promise<Response | null> {
  if(!(await ctx.deps.store.heldForDependency()).includes(issue)) return null;
  if(!await ctx.deps.store.claim(deliveryId)) return duplicate();
  const row = {kind: 'skip', issue, outcome: OUTCOME_WAIT_WITHDRAWN, actor: sender || undefined, detail} as const;
  // Written before the alert, unlike other skips: the unblock pass runs on the row, not on the
  // message, and a wait whose row failed stands, which the person is told: a redelivery is a duplicate.
  if(!await record(deliveryId, row, ctx)) {
    await notify(ctx, ctx.messages.waitNotWithdrawn({issue}));
    return new Response('wait withdrawal not recorded');
  }
  const alert = await notify(ctx, ctx.messages.waitWithdrawn({issue}));
  if(!alert.ok) await record(deliveryId, {...row, detail: withNotifyFailure(detail, alert)}, ctx);
  return new Response(`skipped: ${OUTCOME_WAIT_WITHDRAWN}`);
}

/**
 * A `pull_request` delivery: one from an issue branch of this repository, never a fork's, opened or
 * labelled as configured, closes the run of its issue; a merge closes the issues it declares, when configured; and the hook sees it.
 * @param delivery - The delivery
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns The answer
 */
async function fromPullRequest(delivery: GithubDelivery, ctx: Ctx, hooks: DispatcherHooks): Promise<Response> {
  const {id: deliveryId, payload} = delivery;
  const {pullRequest} = ctx.config;
  let response: Response | null = null;
  const labeled = parsePullRequestLabeled(payload);
  if(labeled?.sameRepository && pullRequest.closeOn.label !== undefined && labeled.label === pullRequest.closeOn.label) {
    const {onLabelClose} = hooks;
    const extra = onLabelClose && (async (fire: UnclosedFire) => {
      try {
        return await onLabelClose(fire, labeled, ctx, delivery);
      } catch(err) {
        console.error(`onLabelClose of pr #${labeled.pull} failed: ${String(err)}`);
        return null;
      }
    });
    response = await closePull(labeled.branch, labeled.pull, deliveryId, ctx, hooks, extra);
  }
  const state = parsePullRequestState(payload);
  if(state?.action === 'opened' && state.sameRepository && pullRequest.closeOn.opened) response = await closePull(state.branch, state.pull, deliveryId, ctx, hooks);
  const merged = pullRequest.closeDeclared ? parseMergedChild(payload, pullRequest.issueBranch, ctx.config.repository) : null;
  if(merged?.merged) response = await closeDeclared(merged, deliveryId, ctx);
  if(state) await hooks.onPullRequest?.(state, ctx, delivery);
  return response ?? noContent();
}

/**
 * Closes the run of the issue a pull request's branch delivers.
 * @param branch - The head branch
 * @param pull - The pull request
 * @param deliveryId - The delivery
 * @param ctx - The context
 * @param hooks - The hooks, for the chain's advance after the close
 * @param extra - What ends the alert, given the fire it closes: the label path's hook
 * @returns The answer, or null when the branch names no issue or no fire is open
 */
async function closePull(branch: string, pull: number, deliveryId: string, ctx: Ctx, hooks: DispatcherHooks, extra?: (open: UnclosedFire) => Promise<string | null>): Promise<Response | null> {
  const issue = branchIssue(branch, ctx.config.pullRequest.issueBranch);
  if(issue === null) return null;
  return closeFire({routines: executorRoutines(ctx.config), issue}, 'pr', `PR #${pull}`, deliveryId, ctx, hooks, extra);
}

/**
 * Closes the issues a merged pull request declares that are still open, once per delivery. A
 * read or a close that fails is logged and alerted, and its own `close failed` row is what the
 * close retry pass of the cron tries again.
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
  const ref = pullRef(merged.pull);
  const closed: number[] = [];
  const failed: string[] = [];
  for(const issue of merged.closes) {
    const result = await closeIfOpen(github, issue);
    if(result.ok) {
      if(result.closed) closed.push(issue);
      continue;
    }
    const {failure} = result;
    console.error(`closing #${issue} of pr #${merged.pull} failed: ${failure}`);
    const alert = await notify(ctx, ctx.messages.closeFailed(issue, merged.pull, failure));
    failed.push(withNotifyFailure(`failed #${issue}: ${failure}`, alert) ?? '');
    await log({kind: 'skip', issue, ref, outcome: OUTCOME_CLOSE_FAILED, detail: failure}, ctx);
  }
  const detail = [closed.length > 0 ? `closed ${closed.map(each => `#${each}`).join(', ')}` : '', ...failed].filter(Boolean).join('; ');
  await record(deliveryId, {kind: 'skip', ref, outcome: OUTCOME_MERGED, detail: detail || undefined}, ctx);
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
  if(ref !== undefined && !shortString(ref, NAME_LENGTH)) return badRequest('ref must be a short string');
  if(issue === undefined && ref === undefined) return badRequest('issue or ref is required');
  if(!isRoutineName(routine)) return badRequest('routine must be a short string');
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
  await hooks.onFinish?.(report, 'session_url' in body ? {...body, session_url: report.sessionUrl} : body, ctx);
  // Only a report that closes a fire frees a slot: one a GitHub event closed already advanced the chain.
  if(open) await chainAfter(ctx, hooks);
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
 * Expires the claims whose Worker is gone, so no hold or retry waits on them.
 * @param ctx - The context
 * @param now - The tick's moment
 */
async function expireStalePending(ctx: Ctx, now: Date): Promise<void> {
  const expired = await ctx.deps.store.expireStalePending(before(now, ctx.config.timings.pendingAfterMinutes * MINUTE_MS));
  if(expired > 0) console.log(`expired ${expired} stale claim${expired === 1 ? '' : 's'}`);
}

/**
 * Alerts each started fire that no close reached past `timings.unclosedAfterHours`, once.
 * @param ctx - The context
 * @param now - The tick's moment
 * @param hooks - The hooks
 */
async function sweepUnclosed(ctx: Ctx, now: Date, hooks: DispatcherHooks): Promise<void> {
  const hours = ctx.config.timings.unclosedAfterHours;
  await eachIsolated('sweepUnclosed', await ctx.deps.store.unclosedFires(before(now, hours * HOUR_MS)), async fire => {
    if(await hooks.onUnclosed?.(fire, ctx)) await ctx.deps.store.markAlerted(fire.id);
    else await alertAndMark(ctx, fire.id, ctx.messages.unclosed(fire, hours));
  });
}

/**
 * Sends each refused fire again, under a delivery per attempt, with the routine of its actor;
 * withdraws it while the same routine has a fire open on its subject, or once its mandate is gone;
 * asks the refusal hooks as a first fire does; gives up, alerted once, at `timings.maxRetries`
 * attempts, a deferred one not counted, or on the last tick of its window once one was deferred.
 * @param ctx - The context
 * @param now - The tick's moment
 * @param hooks - The hooks
 */
async function retryRejected(ctx: Ctx, now: Date, hooks: DispatcherHooks): Promise<void> {
  const {store} = ctx.deps;
  const {maxRetries, retryWindowHours, cronMinutes, unclosedAfterHours} = ctx.config.timings;
  // A fire once deferred is listed for a second window, so a tick that finds it past the first gives it up.
  const listed = await store.rejectedFires(before(now, retryWindowHours * HOUR_MS), before(now, 2 * retryWindowHours * HOUR_MS));
  await eachIsolated('retryRejected', listed, async fire => {
    const deferred = fire.deferred ?? 0;
    const attempt = fire.retries - deferred + 1;
    const retried: RetriedFire = {issue: fire.issue, ref: fire.ref, routine: fire.routine, fireText: fire.fireText};
    // A fire once deferred stays listed past its window, so a missed last tick still gives it up here.
    if(deferred > 0 && fire.createdAt !== undefined && Date.parse(fire.createdAt) + retryWindowHours * HOUR_MS < now.getTime()) {
      await alertAndMark(ctx, fire.id, ctx.messages.retryGivenUp(retried, `${OUTCOME_DEFERRED} (${retryWindowHours}h)`));
      return;
    }
    if(attempt > maxRetries) {
      await alertAndMark(ctx, fire.id, ctx.messages.retryGivenUp(retried, `${fire.retries - deferred}/${maxRetries}`));
      return;
    }
    const deliveryId = `${RETRY_DELIVERY_PREFIX}${fire.id}:${fire.retries + 1}`;
    const subject: Subject = {issue: fire.issue, ref: fire.ref};
    const {open} = await store.fireStatus({routines: [fire.routine], issue: fire.issue, refs: fire.ref === undefined ? undefined : [fire.ref], startedSince: before(now, unclosedAfterHours * HOUR_MS)});
    const mandate = open ? {withdrawn: REASONS.running(fire.routine)} : await mandateOf(fire, ctx, hooks);
    if(mandate.tokenRefused) await invalidToken(ctx, now);
    if(!await store.claim(deliveryId)) return;
    if(mandate.withdrawn !== undefined) {
      // No `issue` on this row: it does not decide the run label, so it must not end a dependency
      // hold. The issue is in `detail`, and in the subject an alert of a failed write names.
      const withdrawal = {kind: 'skip', ref: fire.ref, routine: fire.routine, actor: fire.actor, outcome: OUTCOME_WITHDRAWN, detail: `${fire.issue === undefined ? '' : `#${fire.issue}: `}${mandate.withdrawn}`} as const;
      await record(deliveryId, withdrawal, ctx, subject);
      await store.markAlerted(fire.id);
      return;
    }
    const row = {issue: fire.issue, ref: fire.ref, issueClass: fire.issueClass, routine: fire.routine, actor: fire.actor};
    const target = ctx.config.targets(fire.routine, fire.actor, ctx.env);
    if(target === null) {
      await record(deliveryId, {kind: 'skip', ...row, outcome: OUTCOME_NO_TARGET}, ctx);
      await alertAndMark(ctx, fire.id, ctx.messages.retryGivenUp(retried, OUTCOME_NO_TARGET));
      return;
    }
    const result = await fireRoutine(target, fire.fireText, ctx.deps.fetch);
    if(result.ok) {
      const comment = await sessionComment(retried, result.sessionUrl, fire.routine, ctx);
      await record(deliveryId, {kind: 'fire', ...row, sessionUrl: result.sessionUrl, outcome: OUTCOME_FIRED, detail: comment.failure, fireText: fire.fireText}, ctx);
      await store.markRetried(fire.id);
      await notify(ctx, ctx.messages.retryAccepted(retried, attempt, result.sessionUrl));
      if(comment.invalidCredential) await invalidToken(ctx, now);
      return;
    }
    const refusal = failureOf(result);
    const resumed = await hooks.onFireRefused?.(subject, fire.routine, result.status, ctx) ?? null;
    if(resumed !== null) {
      await record(deliveryId, {kind: 'fire', ...row, outcome: OUTCOME_RETRIED, detail: `${refusal} | ${resumed}`, fireText: fire.fireText}, ctx);
      await store.markRetried(fire.id);
      return;
    }
    const defers = await hooks.deferRefused?.(result.status, ctx) ?? false;
    await record(deliveryId, {kind: 'fire', ...row, outcome: defers ? OUTCOME_DEFERRED : OUTCOME_REJECTED, detail: refusal, fireText: fire.fireText}, ctx);
    // A deferral spends a tick of the window and no attempt, so a fire once deferred can leave the
    // window before `maxRetries`: its last tick there gives it up.
    const lastTick = fire.createdAt !== undefined && Date.parse(fire.createdAt) + retryWindowHours * HOUR_MS < now.getTime() + cronMinutes * MINUTE_MS;
    if((defers || deferred > 0) && lastTick) await alertAndMark(ctx, fire.id, ctx.messages.retryGivenUp(retried, `${refusal} (${retryWindowHours}h)`));
    else if(!defers && attempt >= maxRetries) await alertAndMark(ctx, fire.id, ctx.messages.retryGivenUp(retried, `${refusal} (${attempt}/${maxRetries})`));
  });
}

/**
 * Whether the mandate of a refused fire still stands: the issue read again and decided as a fresh
 * run label would be. The retry is withdrawn when `decideRead` refuses it now (the run label off,
 * or what `decide` refuses), or when the class it carries now fires another routine: that class's routine is fired by
 * the person's own label change, never by a retry. A fire with no issue, no client, or a read that
 * fails stands: the label the person put still stands as far as the core knows. That only:
 * the brake and the holds of a fresh label are not applied here.
 * @param fire - The refused fire
 * @param ctx - The context
 * @returns Why the retry is withdrawn, if it is, and whether GitHub refused the token
 */
async function mandateOf(fire: RejectedFire, ctx: Ctx, hooks: DispatcherHooks): Promise<{withdrawn?: string; tokenRefused?: boolean;}> {
  const hooked = await hooks.retryMandate?.(fire, ctx);
  if(hooked === null) return {};
  if(hooked !== undefined) return {withdrawn: hooked};
  if(fire.issue === undefined || !ctx.github) return {};
  const read = await ctx.github.issue(fire.issue);
  if(!read.ok || !read.data) return {tokenRefused: read.invalidCredential === true};
  const decision = decideRead(read.data, ctx.config);
  if(!decision.fire) return {withdrawn: decision.reason};
  return decision.routine === fire.routine ? {} : {withdrawn: REASONS.reclassed(decision.routine)};
}

/**
 * Closes again each issue a merged pull request declares and whose close failed, reading it first
 * so a read refused for the token spends no attempt (any other failed read spends one, so an issue
 * gone for good is given up); gives up, alerted once, at `timings.maxRetries`.
 * @param ctx - The context
 * @param now - The tick's moment
 */
async function retryDeclaredCloses(ctx: Ctx, now: Date): Promise<void> {
  const {github} = ctx;
  if(!github) return;
  const {store} = ctx.deps;
  const {maxRetries, retryWindowHours} = ctx.config.timings;
  let refused = false;
  await eachIsolated('retryDeclaredCloses', await store.failedCloses(before(now, retryWindowHours * HOUR_MS)), async failed => {
    if(refused) return;
    const {issue, pull} = failed;
    const attempt = failed.retries + 1;
    if(attempt > maxRetries) {
      await alertAndMark(ctx, failed.id, ctx.messages.closeFailed(issue, pull, `${failed.retries}/${maxRetries}`));
      return;
    }
    const read = await github.issue(issue);
    if(read.invalidCredential) {
      refused = true;
      return invalidToken(ctx, now);
    }
    const deliveryId = `${CLOSE_DELIVERY_PREFIX}${failed.id}:${attempt}`;
    if(!await store.claim(deliveryId)) return;
    const row = {issue, ref: pullRef(pull)};
    const closed = await closeIfOpen(github, issue, read);
    if(closed.ok) {
      await store.markRetried(failed.id);
      await record(deliveryId, {kind: 'skip', ...row, outcome: read.data?.pull ? REASONS.pull : REASONS.closed}, ctx);
      return;
    }
    const {failure} = closed;
    await record(deliveryId, {kind: 'skip', ...row, outcome: OUTCOME_CLOSE_FAILED, detail: failure}, ctx);
    if(closed.invalidCredential) {
      refused = true;
      return invalidToken(ctx, now);
    }
    if(attempt >= maxRetries) await alertAndMark(ctx, failed.id, ctx.messages.closeFailed(issue, pull, `${failure} (${attempt}/${maxRetries})`));
  });
}

/**
 * Unblocks each issue held for a dependency whose dependencies all closed: at `start = label` it
 * puts the run label back, and otherwise, or when the issue is a person's to start, it alerts once.
 * A hold that could not take the run label off is judged without it and released: the label is
 * taken off first, so that putting it back is a delivery that fires as any other. A write of a
 * release that fails is alerted once a day per issue, and the next tick finds the issue again.
 * @param ctx - The context
 * @param now - The tick's moment
 */
async function labelUnblocked(ctx: Ctx, now: Date): Promise<void> {
  const {github, config} = ctx;
  if(!github) return;
  const {store} = ctx.deps;
  const {run} = config.labels;
  let refused = false;
  await eachIsolated('labelUnblocked', await store.heldForDependency(), async issue => {
    if(refused) return;
    const read = await readThread(github, issue);
    if(!read.ok) {
      if(read.invalidCredential) {
        refused = true;
        return invalidToken(ctx, now);
      }
      console.error(`unblocking #${issue}: ${read.reason}`);
      return;
    }
    const {thread} = read;
    if(!thread.issue.open || thread.issue.pull) {
      await log({kind: 'skip', issue, outcome: thread.issue.pull ? REASONS.pull : REASONS.closed}, ctx);
      return;
    }
    const waiting = await openDependencies(thread, {...ctx, github});
    // `release` outlives the label: a release that took it off and could not put it back is still one.
    const release = waiting.length === 0 && await store.holdKeptLabel(issue);
    const kept = release && thread.issue.labels.includes(run);
    const judged = kept ? {...thread.issue, labels: thread.issue.labels.filter(label => label !== run)} : thread.issue;
    const verdict = dependencyVerdict(judged, waiting, config);
    if(verdict.act === 'none') return;
    const deliveryId = `${UNBLOCK_DELIVERY_PREFIX}${issue}:${now.toISOString()}`;
    if(!await store.claim(deliveryId)) return;
    const own = {kind: 'skip', ref: releaseRef(issue)} as const;
    const failed = (failure: string) => record(deliveryId, {...own, outcome: OUTCOME_UNBLOCK_FAILED, detail: failure}, ctx);
    const stuck = async (failure: string) => {
      await failed(failure);
      if(release) await alertOnce(ctx, `${UNBLOCK_DELIVERY_PREFIX}alert:${issue}:${now.toISOString().slice(0, 10)}`, ctx.messages.releaseFailed({issue}, failure));
    };
    const unwritten = async (call: string, result: GithubResult<null>) => {
      await stuck(`${call} ${failureOf(result)}`);
      if(result.invalidCredential) {
        refused = true;
        await invalidToken(ctx, now);
      }
    };
    // A person can withdraw the wait since the pass listed it, so it is asked before each write.
    const ended = async () => !(await store.heldForDependency()).includes(issue);
    const dropped = async () => {
      await record(deliveryId, {...own, outcome: OUTCOME_WAIT_ENDED}, ctx);
    };
    if(await ended()) return dropped();
    if(kept) {
      // Written before the removal, whose delivery can arrive at once, and by `append`, not `log`:
      // a removal the log does not know of would read as a person's, so it is not made.
      try {
        await store.append({...own, outcome: OUTCOME_RELEASING});
      } catch(err) {
        return stuck(`${OUTCOME_RELEASING} not logged: ${String(err)}`);
      }
      const removed = await github.removeLabel(issue, run);
      if(!removed.ok && removed.status !== 404) {
        // A row of its own: the claim's keeps the moment of the claim, earlier than `releasing`.
        await log({...own, outcome: OUTCOME_RELEASE_FAILED, detail: failureOf(removed)}, ctx);
        return unwritten(REMOVE_LABEL_CALL, removed);
      }
    }
    if(kept && await ended()) return dropped();
    if(verdict.act === 'label' && config.start === 'label') {
      const added = await github.addLabel(issue, run);
      if(!added.ok) return unwritten('addLabel', added);
      await record(deliveryId, {kind: 'skip', issue, outcome: OUTCOME_UNBLOCKED, detail: `labelled ${run}`}, ctx);
      return;
    }
    const reason = verdict.act === 'human' ? verdict.reason : ctx.messages.personStarts;
    const alert = await notify(ctx, ctx.messages.unblocked({issue}, thread.issue.title, reason));
    if(alert.ok) await record(deliveryId, {kind: 'skip', issue, outcome: OUTCOME_UNBLOCKED, detail: reason}, ctx);
    else await failed(alertFailure(alert));
  });
}

/**
 * Advances the chain after a run ended, on a webhook or the finish route: one that throws is logged,
 * and the answer stands.
 * @param ctx - The context
 * @param hooks - The hooks, the chain's queue and brake among them
 */
async function chainAfter(ctx: Ctx, hooks: DispatcherHooks): Promise<void> {
  if(!ctx.config.chain) return;
  try {
    await advanceChain(ctx, ctx.deps.now(), hooks);
  } catch(err) {
    console.error(`advanceChain failed: ${String(err)}`);
  }
}

/**
 * The continuous mode: starts the first queued issue the run label would fire, when a slot is free
 * and the quota is not spent. In order: the repair (with `startBy: 'label'`) of an issue an earlier
 * advance left with both labels; the slot and the quota; the queue, `hooks.chainQueue`'s entries then the core's
 * search, oldest first; the pick, each entry read again until one is `startable` (with `'fire'`, one
 * whose executor fire is still open, or that `hooks.brake` refuses, passed over); `hooks.chainBrake` on it; and its start.
 * With `startBy: 'label'` the start puts the run label on, then takes the chain label off, so a
 * failure between the two leaves both, never neither, and the run label's own delivery fires it;
 * its row has no `issue`, so it ends no wait for a dependency. With `'fire'`, `startFired`.
 * @param ctx - The context
 * @param now - The moment of the advance
 * @param hooks - The hooks, the chain's queue and brake among them
 */
async function advanceChain(ctx: Ctx, now: Date, hooks: DispatcherHooks): Promise<void> {
  const {github, config} = ctx;
  const {chain} = config;
  if(!chain || !github) return;
  const {store} = ctx.deps;
  const {run} = config.labels;
  const fires = chain.startBy === 'fire';
  if(!fires) {
    const doubled = await github.search(`is:issue is:open label:${quoted(chain.label)} label:${quoted(run)}`);
    if(doubled.invalidCredential) return invalidToken(ctx, now);
    for(const hit of doubled.data ?? []) {
      // The search index lags: only an issue that carries both labels as read now is repaired.
      const read = await github.issue(hit.number);
      if(!read.data?.labels.includes(run) || !read.data.labels.includes(chain.label)) continue;
      const removed = await github.removeLabel(hit.number, chain.label);
      if(!removed.ok && removed.status !== 404) console.error(`advanceChain: taking ${chain.label} off #${hit.number} failed: ${failureOf(removed)}`);
    }
  }
  const routines = executorRoutines(config);
  // Every open fire, one logged after the moment of the tick included: a retry of this tick, a webhook's.
  const inFlight = (await store.unclosedFires(LAST_MOMENT)).filter(fire => routines.includes(fire.routine)).length;
  if(inFlight >= chain.maxInFlight) return;
  const spent = await quotaSpent(ctx, now);
  if(spent === undefined) await quotaUnreadable(ctx, now);
  if(spent !== false) return;
  const queue = await chainQueueOf(ctx, now, hooks, github);
  if(!queue) return;
  for(const entry of queue) {
    const read = await github.issue(entry.issue);
    if(read.invalidCredential) return invalidToken(ctx, now);
    if(!read.ok || !read.data || !startable(read.data, config, entry)) continue;
    if(fires && ((await store.fireStatus({routines, issue: entry.issue})).open || await labelBraked(startView(read.data, config, entry.release), ctx, hooks))) continue;
    if(await chainBraked(entry.issue, ctx, now, hooks)) return;
    return fires ? startFired(entry, read.data, ctx, github, now, hooks) : startChained(entry.issue, ctx, github, now);
  }
}

/**
 * The queue of an advance: the entries of `hooks.chainQueue`, then the core's search, oldest first,
 * of `chain.label`, without the human label and the classes only a person starts (with `startBy:
 * 'label'` without the run label, with `'fire'` with it), an issue the hook named not listed twice.
 * A search that fails leaves the hook's entries, if any.
 * @param ctx - The context
 * @param now - The moment of the advance
 * @param hooks - The hooks
 * @param github - The client
 * @returns The entries, each with whether the search listed it; null when the advance ends
 */
async function chainQueueOf(ctx: Ctx, now: Date, hooks: DispatcherHooks, github: GithubClient): Promise<QueuedEntry[] | null> {
  const {chain, labels} = ctx.config;
  if(!chain) return null;
  let hooked: QueuedEntry[] = [];
  if(hooks.chainQueue) {
    try {
      hooked = (await hooks.chainQueue(ctx, now) ?? []).map(entry => ({...entry, listed: false}));
    } catch(err) {
      console.error(`advanceChain: chainQueue threw: ${String(err)}`);
      return null;
    }
  }
  const run = ` ${chain.startBy === 'fire' ? '' : '-'}label:${quoted(labels.run)}`;
  const excluded = [labels.human, ...labels.humanOnlyClasses].map(label => ` -label:${quoted(label)}`).join('');
  const listed = await github.search(`is:issue is:open label:${quoted(chain.label)}${run}${excluded} sort:created-asc`);
  if(!listed.ok) {
    if(listed.invalidCredential) {
      await invalidToken(ctx, now);
      return null;
    }
    console.error(`advanceChain: searching the queue failed: ${failureOf(listed)}`);
    return hooked.length > 0 ? hooked : null;
  }
  const searched = (listed.data ?? []).filter(hit => !hooked.some(entry => entry.issue === hit.number)).map(hit => ({issue: hit.number, listed: true}));
  return [...hooked, ...searched];
}

/**
 * Takes `chain.label` off an issue about to fire, with a chain that starts by firing: its queue is
 * the issues that carry both labels, so one a person fired by its run label would be fired again
 * once its run ended. A removal that fails is logged, and the fire goes.
 * @param issue - The issue as just read
 * @param ctx - The context, with its client
 */
async function unqueue(issue: GithubIssue, ctx: Ctx & {github: GithubClient;}): Promise<void> {
  const {chain} = ctx.config;
  if(chain?.startBy !== 'fire' || !issue.labels.includes(chain.label)) return;
  const removed = await ctx.github.removeLabel(issue.number, chain.label);
  if(!removed.ok && removed.status !== 404) console.error(`taking ${chain.label} off #${issue.number} before its fire failed: ${failureOf(removed)}`);
}

/** An entry of an advance's queue, and whether the core's search listed it. */
interface QueuedEntry extends ChainEntry {
  listed: boolean;
}

/**
 * Whether `hooks.brake` refuses an issue a chain that starts by firing picked, as it would its run
 * label's delivery: asked at the pick, before any write, so a refused issue keeps its labels and the
 * next entry is tried. One that throws is logged and counts as a refusal.
 * @param read - The issue as its start will fire it (`startView`)
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns Whether it refuses
 */
async function labelBraked(read: GithubIssue, ctx: Ctx, hooks: DispatcherHooks): Promise<boolean> {
  if(!hooks.brake) return false;
  try {
    const reason = await hooks.brake(labeledOf(read, ctx.config), ctx);
    if(reason === null) return false;
    console.error(`advanceChain: brake passes over #${read.number}: ${reason}`);
  } catch(err) {
    console.error(`advanceChain: brake of #${read.number} threw: ${String(err)}`);
  }
  return true;
}

/**
 * Whether `hooks.chainBrake` holds the start of an issue: a reason, or a hook that throws, is logged.
 * @param issue - The picked issue
 * @param ctx - The context
 * @param now - The moment of the advance
 * @param hooks - The hooks
 * @returns Whether it holds
 */
async function chainBraked(issue: number, ctx: Ctx, now: Date, hooks: DispatcherHooks): Promise<boolean> {
  if(!hooks.chainBrake) return false;
  try {
    const reason = await hooks.chainBrake(issue, ctx, now);
    if(reason === null) return false;
    console.error(`advanceChain: chainBrake holds #${issue}: ${reason}`);
  } catch(err) {
    console.error(`advanceChain: chainBrake of #${issue} threw: ${String(err)}`);
  }
  return true;
}

/** A moment after every row, as an ISO string compares: the cutoff that lists every open fire. */
const LAST_MOMENT = new Date('9999-12-31T23:59:59.999Z');

/**
 * Whether the chain may start a queued issue as just read: of no class only a person starts, and an
 * issue; carrying the chain label when the core's search listed it (a hook's queue is its own truth).
 * With `startBy: 'label'` it does not carry the run label, and `decide` would fire it were the run
 * label on it. With `'fire'` it carries the run label, an issue whose every assignee is released
 * reads as unassigned, and the run label as read fires it.
 * @param read - The issue as GitHub answered it
 * @param config - The configuration, with its chain
 * @param from - Whether the search listed it, and the logins its entry releases
 * @returns Whether it may
 */
function startable(read: GithubIssue, config: DispatcherConfig, from: {listed: boolean; release?: readonly string[];}): boolean {
  const {run} = config.labels;
  if(!config.chain || read.pull || (from.listed && !read.labels.includes(config.chain.label))) return false;
  if(read.labels.some(label => config.labels.humanOnlyClasses.includes(label))) return false;
  if(config.chain.startBy !== 'fire') return !read.labels.includes(run) && decideRead({...read, labels: [...read.labels, run]}, config).fire;
  return decideRead(startView(read, config, from.release), config).fire;
}

/**
 * An issue a chain that starts by firing picked, as its start will fire it: without `chain.label`,
 * which the start takes off, and unassigned when every assignee is among the logins its entry releases.
 * @param read - The issue as the pick read it
 * @param config - The configuration, with its chain
 * @param release - The logins its entry releases
 * @returns The issue as the start sees it
 */
function startView(read: GithubIssue, config: DispatcherConfig, release: readonly string[] | undefined): GithubIssue {
  const released = releasedOf(read, release);
  const unclaimed = read.assigned && released.length > 0 && released.length === read.assignees.length;
  const labels = read.labels.filter(label => label !== config.chain?.label);
  return {...read, labels, ...unclaimed ? {assigned: false} : {}};
}

/**
 * The assignees of an issue an entry releases, compared without case.
 * @param read - The issue
 * @param release - The logins the entry releases
 * @returns The assignees among them, as the issue spells them
 */
function releasedOf(read: GithubIssue, release: readonly string[] | undefined): string[] {
  const logins = (release ?? []).map(login => login.toLowerCase());
  return read.assignees.filter(login => logins.includes(login.toLowerCase()));
}

/**
 * Starts a queued issue: the run label on, then the chain label off, under a claim of its own.
 * @param issue - The issue
 * @param ctx - The context
 * @param github - The client
 * @param now - The moment of the advance
 */
async function startChained(issue: number, ctx: Ctx, github: GithubClient, now: Date): Promise<void> {
  const {run} = ctx.config.labels;
  const label = ctx.config.chain?.label ?? '';
  const deliveryId = `${CHAIN_DELIVERY_PREFIX}${issue}:${now.toISOString()}`;
  if(!await ctx.deps.store.claim(deliveryId)) return;
  const own = {kind: 'skip', ref: chainRef(issue)} as const;
  const added = await github.addLabel(issue, run);
  if(!added.ok) {
    const failure = failureOf(added);
    await record(deliveryId, {...own, outcome: OUTCOME_CHAIN_FAILED, detail: failure}, ctx);
    await alertOnce(ctx, `${CHAIN_DELIVERY_PREFIX}alert:${issue}:${now.toISOString().slice(0, 10)}`, ctx.messages.chainFailed({issue}, `addLabel ${failure}`));
    if(added.invalidCredential) await invalidToken(ctx, now);
    return;
  }
  // A 404 is a chain label a concurrent repair took off: done.
  const removed = await github.removeLabel(issue, label);
  const kept = !removed.ok && removed.status !== 404 ? `${REMOVE_LABEL_CALL} ${failureOf(removed)}` : undefined;
  await record(deliveryId, {...own, outcome: OUTCOME_CHAINED, detail: kept}, ctx);
}

/**
 * Starts a queued issue that carries the run label by firing it, under a claim of its own: the chain
 * label taken off, the logins its entry releases taken off and the issue read again, then the run
 * label's path on the issue as last read, with no sender and `hooks.brake` asked again only for a
 * class other than the one the pick judged, so its row (`fire` or `skip`) carries the issue under the
 * claim. A chain label already gone (a 404) stops it before any write, logged `chain taken`. A
 * release, a read or a chain label's removal that fails is logged `chain failed`, alerted once a
 * day, and fires nothing; a failed release leaves the chain label off, for the hook's queue lists the issue again.
 * @param entry - The entry, with the logins it releases
 * @param read - The issue as the pick read it
 * @param ctx - The context
 * @param github - The client
 * @param now - The moment of the advance
 * @param hooks - The hooks
 */
async function startFired(entry: ChainEntry, read: GithubIssue, ctx: Ctx, github: GithubClient, now: Date, hooks: DispatcherHooks): Promise<void> {
  const {issue} = entry;
  const label = ctx.config.chain?.label ?? '';
  const deliveryId = `${CHAIN_DELIVERY_PREFIX}${issue}:${now.toISOString()}`;
  if(!await ctx.deps.store.claim(deliveryId)) return;
  const failed = async (failure: string, invalid = false): Promise<void> => {
    await record(deliveryId, {kind: 'skip', ref: chainRef(issue), outcome: OUTCOME_CHAIN_FAILED, detail: failure}, ctx);
    await alertOnce(ctx, `${CHAIN_DELIVERY_PREFIX}alert:${issue}:${now.toISOString().slice(0, 10)}`, ctx.messages.chainStartFailed({issue}, failure));
    if(invalid) await invalidToken(ctx, now);
  };
  if(read.labels.includes(label)) {
    // A 404 is a chain label gone since the read, before any write: another start took the issue, or
    // a person unqueued it. Either way this start stops.
    const removed = await github.removeLabel(issue, label);
    if(!removed.ok && removed.status === 404) return void await record(deliveryId, {kind: 'skip', ref: chainRef(issue), outcome: OUTCOME_CHAIN_TAKEN}, ctx);
    if(!removed.ok) return failed(`${REMOVE_LABEL_CALL} ${failureOf(removed)}`, removed.invalidCredential);
  }
  // Past here only an entry of `hooks.chainQueue` can fail (a release), and that queue lists it
  // again without the chain label: putting the label back could queue an issue another start fired.
  let current = read;
  const released = releasedOf(read, entry.release);
  if(released.length > 0) {
    if(!github.removeAssignees) return failed('removeAssignees: the GitHub client has no such call');
    const removed = await github.removeAssignees(issue, released);
    if(!removed.ok) return failed(`removeAssignees ${failureOf(removed)}`, removed.invalidCredential);
    const again = await github.issue(issue);
    if(!again.ok || !again.data) return failed(`issue ${failureOf(again)}`, again.invalidCredential);
    current = again.data;
  }
  const judged = decideRead(startView(read, ctx.config, entry.release), ctx.config).issueClass;
  await runLabel(labeledOf({...current, labels: current.labels.filter(each => each !== label)}, ctx.config), deliveryId, ctx, hooks, {chained: {issueClass: judged}});
}

/**
 * A label as a search names it, in quotes.
 * @param label - The label
 * @returns The quoted label
 */
function quoted(label: string): string {
  return `"${label}"`;
}

/**
 * The merge of a ready pull request: the open pull requests into `merge.base`, oldest first, that
 * `pullVerdict` accepts, a head already attempted passed over before any read (but one `hooks.merge`
 * asked to retry); for each of at most `merge.candidates` (`MERGE_CANDIDATES` by default), the
 * checks of its head (`checksOf`), then, when they are green, the thread of its issue. The first
 * that `mergeVerdict` accepts and `hooks.mergeVeto` lets go is claimed under its head, or claimed
 * again for a retry, and handed to `hooks.merge`, and the pass ends: a merge puts every other
 * candidate behind its base. A read GitHub refused for the token ends the pass with the alert of the token.
 * @param ctx - The context
 * @param now - The tick's moment
 * @param hooks - The hooks, `merge` among them
 */
async function mergeReady(ctx: Ctx, now: Date, hooks: DispatcherHooks): Promise<void> {
  const {config, deps, github} = ctx;
  const {merge} = config;
  if(!merge || !hooks.merge) return;
  const pulls = deps.pulls ?? pullsOf(ctx);
  if(!pulls || !github) {
    console.error('mergeReady: no github token: nothing merges');
    return;
  }
  const refused = async (failed: GithubResult<unknown>, what: string): Promise<boolean> => {
    if(failed.invalidCredential) {
      await invalidToken(ctx, now);
      return true;
    }
    console.error(`mergeReady: ${what} failed: ${failureOf(failed)}`);
    return false;
  };
  const listed = await pulls.openPullRequests(merge.base);
  if(!listed.ok) {
    await refused(listed, 'listing the pull requests');
    return;
  }
  let heldIssues: Promise<number[]> | undefined;
  const held = () => heldIssues ??= deps.store.heldForDependency();
  let read = 0;
  let lookups = 0;
  const limit = merge.candidates ?? MERGE_CANDIDATES;
  for(const pull of listed.data ?? []) {
    if(read >= limit) return;
    const listedVerdict = pullVerdict(pull, config);
    if(!listedVerdict.eligible) continue;
    if(lookups >= MERGE_LOOKUPS) {
      // Heads already tried, oldest first, keep this one and those after it unread on every tick: a person is told.
      await alertOnce(ctx, `${MERGE_FULL_DELIVERY_PREFIX}${now.toISOString().slice(0, 10)}`, ctx.messages.mergeLookupsFull(lookups - read));
      return;
    }
    const deliveryId = `${MERGE_DELIVERY_PREFIX}${pull.number}:${pull.headSha}`;
    lookups++;
    // A head `hooks.merge` asked to retry is read again as one never tried.
    const tried = (await deps.store.outcomeOf(deliveryId))?.outcome;
    if(tried !== undefined && tried !== OUTCOME_MERGE_DEFERRED) continue;
    read++;
    const reading = await checksOf(pulls, pull.headSha, merge);
    if(!reading.ok) {
      if(await refused(reading.failed, `reading the checks of pr #${pull.number}`)) return;
      continue;
    }
    const {checks} = reading;
    if(checks !== 'success') continue;
    const thread = await readThread(github, listedVerdict.issue);
    if(!thread.ok) {
      if(thread.invalidCredential) return invalidToken(ctx, now);
      console.error(`mergeReady: reading #${listedVerdict.issue} of pr #${pull.number} failed: ${thread.reason}`);
      continue;
    }
    const verdict = mergeVerdict({pull, thread: thread.thread, checks}, config);
    if(!verdict.eligible || (await held()).includes(listedVerdict.issue)) continue;
    const candidate: MergeCandidate = {pull, thread: thread.thread, checks, issueClass: verdict.issueClass};
    if(await vetoed(candidate, ctx, hooks)) continue;
    const claimed = tried === undefined ? await deps.store.claim(deliveryId) : await deps.store.reclaim?.(deliveryId, OUTCOME_MERGE_DEFERRED) ?? false;
    if(!claimed) continue;
    await attemptMerge(candidate, listedVerdict.issue, deliveryId, ctx, hooks.merge);
    return;
  }
}

/**
 * The checks of a head as the merge reads them: its check runs, or with `merge.workflow` the jobs of
 * the run of that workflow `workflowRun` picks. A client without the workflow reads reads them as
 * `missing`, and says so.
 * @param pulls - The reads of the merge
 * @param sha - The head
 * @param merge - The merge, its checks and its workflow
 * @returns The state, or the read that failed
 */
async function checksOf(pulls: PullsClient, sha: string, merge: MergeConfig): Promise<{ok: true; checks: ChecksState;} | {ok: false; failed: GithubResult<unknown>;}> {
  const {workflow} = merge;
  if(workflow === undefined) {
    const runs = await pulls.checkRuns(sha);
    return runs.ok ? {ok: true, checks: checksState(runs.data ?? {total: 0, runs: []}, merge.checks)} : {ok: false, failed: runs};
  }
  if(!pulls.workflowRuns || !pulls.workflowJobs) {
    console.error(`mergeReady: merge.workflow is ${workflow}, and the reads of the merge have no workflow reads: its checks read as missing`);
    return {ok: true, checks: 'missing'};
  }
  const runs = await pulls.workflowRuns(sha);
  if(!runs.ok) return {ok: false, failed: runs};
  const run = workflowRun(runs.data?.runs ?? [], workflow);
  if(!run) return {ok: true, checks: 'missing'};
  const jobs = await pulls.workflowJobs(run.id);
  if(!jobs.ok) return {ok: false, failed: jobs};
  return {ok: true, checks: workflowState(run, jobs.data ?? {total: 0, runs: []}, merge.checks)};
}

/**
 * Whether `hooks.mergeVeto` leaves a pull request to a person. A veto that throws is logged and
 * counts as a veto, so one pull request it cannot judge holds none behind it.
 * @param candidate - The pull request, its thread and its checks
 * @param ctx - The context
 * @param hooks - The hooks
 * @returns Whether it is vetoed
 */
async function vetoed(candidate: MergeCandidate, ctx: Ctx, hooks: DispatcherHooks): Promise<boolean> {
  try {
    return (await hooks.mergeVeto?.(candidate, ctx) ?? null) !== null;
  } catch(err) {
    console.error(`mergeReady: mergeVeto of pr #${candidate.pull.number} threw: ${String(err)}`);
    return true;
  }
}

/**
 * Hands a claimed pull request to `hooks.merge`, then logs what it answered: one row per head, which
 * no pass lists again but a `merge deferred` one. A merge and a failure are alerted; a refusal with
 * `next: 'wait'` (`merge waiting`) or `next: 'retry'` (`merge deferred`), or the deprecated `then`
 * for either, is not, unless the store cannot claim a head again (no `reclaim`), when a retry is a
 * failure, as before.
 * @param candidate - The pull request, its thread and its checks
 * @param issue - The issue its branch delivers
 * @param deliveryId - The claim of its head
 * @param ctx - The context
 * @param merge - The hook that merges
 */
async function attemptMerge(candidate: MergeCandidate, issue: number, deliveryId: string, ctx: Ctx, merge: NonNullable<DispatcherHooks['merge']>): Promise<void> {
  const {pull} = candidate;
  let result: MergeResult;
  try {
    result = await merge(candidate, ctx);
  } catch(err) {
    result = {ok: false, reason: String(err)};
  }
  // No `issue` on the row: a row of an issue ends its wait for a dependency, and a merge is no decision on it.
  const row = {kind: 'skip', ref: pullRef(pull.number)} as const;
  if(result.ok) {
    const alert = await notify(ctx, ctx.messages.autoMerged(pull.number, issue, pull.title));
    await record(deliveryId, {...row, outcome: OUTCOME_AUTO_MERGED, detail: withNotifyFailure(`#${issue}`, alert)}, ctx);
    return;
  }
  const detail = `#${issue}: ${result.reason}`;
  const next = mergeNext(result);
  const quiet = next === 'wait' ? OUTCOME_MERGE_WAITING : next === 'retry' && typeof ctx.deps.store.reclaim === 'function' ? OUTCOME_MERGE_DEFERRED : undefined;
  if(quiet !== undefined) {
    await record(deliveryId, {...row, outcome: quiet, detail}, ctx);
    return;
  }
  const alert = await notify(ctx, ctx.messages.mergeFailed(pull.number, issue, pull.title, result.reason));
  await record(deliveryId, {...row, outcome: OUTCOME_MERGE_FAILED, detail: withNotifyFailure(detail, alert)}, ctx);
}

/**
 * The reads of the merge on the Worker's token, or null without one.
 * @param ctx - The context
 * @returns The reads
 */
function pullsOf(ctx: Ctx): PullsClient | null {
  const token = tokenOf(ctx.env);
  return token === null ? null : new GithubPulls(token, ctx.deps.fetch, {repository: ctx.config.repository, userAgent: USER_AGENT});
}

/**
 * The ref of a pull request's row.
 * @param pull - The pull request's number
 * @returns `pr#<n>`
 */
function pullRef(pull: number): string {
  return `${PULL_REF_PREFIX}${pull}`;
}

/**
 * The Worker's GitHub token, or null when it has none.
 * @param env - The bindings and secrets
 * @returns The token
 */
function tokenOf(env: DispatcherEnv): string | null {
  return typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN !== '' ? env.GITHUB_TOKEN : null;
}

/**
 * Alerts that GitHub refused the token, at most once a day. It never throws: it runs after the
 * work it reports on, which a failure of the alert must not undo.
 * @param ctx - The context
 * @param now - The tick's moment
 */
async function invalidToken(ctx: Ctx, now: Date): Promise<void> {
  try {
    await alertOnce(ctx, `${INVALID_TOKEN_DELIVERY_PREFIX}${now.toISOString().slice(0, 10)}`, ctx.messages.invalidToken());
  } catch(err) {
    console.error(`alert of the refused token failed: ${String(err)}`);
  }
}

/**
 * Sends an alert once per delivery: the claim decides who sends it, and its row says how it went.
 * Always awaited, even on a delivery whose other alerts go after the answer: the claim is spent, so
 * a failure only the log knew would lose the alert for good.
 * @param ctx - The context
 * @param deliveryId - The delivery the alert is sent under
 * @param message - The alert
 * @returns Whether this call claimed it
 */
async function alertOnce(ctx: Ctx, deliveryId: string, message: string): Promise<boolean> {
  if(!await ctx.deps.store.claim(deliveryId)) return false;
  const alert = await notify({...ctx, alerts: undefined}, message);
  await record(deliveryId, {kind: 'skip', outcome: OUTCOME_ALERTED, detail: withNotifyFailure(undefined, alert)}, ctx);
  return true;
}

/**
 * Sends an alert about a row and marks the row alerted when it went out, so a failed alert is sent
 * again on the next tick and a sent one never.
 * @param ctx - The context
 * @param id - The row
 * @param message - The alert
 */
async function alertAndMark(ctx: Ctx, id: number, message: string): Promise<void> {
  if((await notify(ctx, message)).ok) await ctx.deps.store.markAlerted(id);
}

/**
 * Runs a pass's work item by item, so one that throws is logged and the next still runs: a row
 * that always throws would otherwise stop every row after it, on every tick.
 * @param pass - The pass, for the log
 * @param items - The items, in the order the pass lists them
 * @param work - What the pass does with one
 */
async function eachIsolated<T extends number | {id: number; issue?: number;}>(pass: string, items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  for(const item of items) {
    try {
      await work(item);
    } catch(err) {
      const name = typeof item === 'number' ? `#${item}` : item.issue === undefined ? `row ${item.id}` : `#${item.issue}`;
      console.error(`${pass}: ${name} failed: ${String(err)}`);
    }
  }
}

/**
 * A moment some time before another.
 * @param now - The moment
 * @param ms - How long before
 * @returns The earlier moment
 */
function before(now: Date, ms: number): Date {
  return new Date(now.getTime() - ms);
}

/**
 * The JSON body of a request that carries the finish secret.
 * @param request - The request
 * @param ctx - The context
 * @returns The body, or the 401 or 400 to answer
 */
async function authorizedBody(request: Request, ctx: Ctx): Promise<Record<string, unknown> | Response> {
  const secret = ctx.env.FINISH_SECRET;
  const sent = request.headers.get('Authorization') ?? '';
  if(typeof secret !== 'string' || secret === '' || !timingSafeEqual(await sha256Hex(sent), await sha256Hex(`Bearer ${secret}`))) {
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
 * @param subject - What an alert of a failed write names, when the row does not carry it
 * @returns Whether it was written
 */
async function record(deliveryId: string, event: DispatchEvent, ctx: Ctx, subject?: Subject): Promise<boolean> {
  return written(() => ctx.deps.store.complete(deliveryId, event), deliveryId, event, ctx, subject);
}

/**
 * Appends a row of no delivery, logged and alerted when it cannot be written, as `record` does.
 * @param event - The row
 * @param ctx - The context
 */
async function log(event: DispatchEvent, ctx: Ctx): Promise<void> {
  await written(() => ctx.deps.store.append(event), 'an appended row', event, ctx);
}

/**
 * Writes a row; one that cannot be written is logged and alerted.
 * @param write - The write
 * @param what - What the row is, for the log
 * @param event - The row
 * @param ctx - The context
 * @param subject - What the alert names; the row's own issue and ref by default
 * @returns Whether it was written
 */
async function written(write: () => Promise<void>, what: string, event: DispatchEvent, ctx: Ctx, subject: Subject = {issue: event.issue, ref: event.ref}): Promise<boolean> {
  try {
    await write();
    return true;
  } catch(err) {
    console.error(`writing the row of ${what} (${event.outcome}) failed: ${String(err)}`);
    await notify(ctx, ctx.messages.logFailed(subject, event.routine, event.outcome, String(err)));
    return false;
  }
}

/**
 * Sends an alert, logging a failure. On a GitHub delivery with `deps.waitUntil` the send happens after
 * the answer: the result is then `{ok: true}`, and a failure is only logged, so the row keeps no trace of it.
 * @param ctx - The context
 * @param message - The alert
 * @returns How it went
 */
async function notify(ctx: Ctx, message: string): Promise<NotifyResult> {
  const result = await (ctx.alerts ?? ctx.notifier).send(message);
  logFailedAlert(result);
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

function positiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function shortString(value: unknown, max: number): value is string {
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
