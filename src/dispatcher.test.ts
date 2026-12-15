import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type DispatcherConfig, type DispatcherConfigInput, readConfig, TRELLIS_STOP_MARK} from './config';
import {createDispatcher, type Ctx, type Deps, type DispatcherHooks, type GithubDelivery, type MovablePass, OUTCOME_AUTO_MERGED, OUTCOME_MERGE_DEFERRED, OUTCOME_MERGE_FAILED, OUTCOME_MERGE_WAITING, OUTCOME_UNBLOCK_FAILED, OUTCOME_UNBLOCKED, OUTCOME_WAIT_ENDED, OUTCOME_WAIT_WITHDRAWN, OUTCOME_WITHDRAWN} from './dispatcher';
import {CHAIN_DELIVERY_PREFIX, chainRef, CLOSE_DELIVERY_PREFIX, type EventStore, HOLD_GATE, HOLD_NO_GATES, HOLD_WAITING, HOOK_DELIVERY_PREFIX, INVALID_TOKEN_DELIVERY_PREFIX, OUTCOME_CHAIN_FAILED, OUTCOME_CHAIN_TAKEN, OUTCOME_CHAINED, OUTCOME_CLOSE_FAILED, OUTCOME_DEFERRED, OUTCOME_EXPIRED, OUTCOME_FIRED, OUTCOME_PENDING, OUTCOME_QUOTA_UNREADABLE, OUTCOME_REJECTED, OUTCOME_RELEASING, OUTCOME_RETRIED, releaseRef, RETRY_DELIVERY_PREFIX} from './events';
import type {LabeledIssue} from './github/webhook';
import {OUTCOME_UNTRUSTED} from './holds';
import {MERGE_CANDIDATES, MERGE_LOOKUPS, type MergeCandidate, type MergeResult} from './merge';
import {messages} from './messages';
import type {Notifier} from './notifier';
import {MINUTE_MS} from './time';
import {FakeGithub, type FakeGithubData, githubIssue, MemoryEventStore, recordingFetch, type FetchFixture, signedWebhook} from './testing';

const SECRET = 'webhook-secret';
const FINISH = 'finish-secret';
const ENV = {GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_TOKEN: 'gh-token', FINISH_SECRET: FINISH};
const PLAN = 'The plan.\n\nGates: none.';
const SESSION = 'https://claude.ai/code/s1';

const INPUT: DispatcherConfigInput = {
  repository: {owner: 'owner', name: 'repo'},
  labels: {run: 'autonomy-run', notReady: ['not-ready']},
  routines: {executor: {S: 'run-s', M: 'run-m', L: 'run-m', X: 'run-none'}},
  targets: (routine, actor) => (routine === 'run-none' ? null : {url: `https://fire.example/${routine}${actor ? `/${actor}` : ''}`, token: 't'})
};

function configOf(input: Partial<DispatcherConfigInput> = {}): DispatcherConfig {
  const read = readConfig({...INPUT, ...input});
  if(!('config' in read)) throw new Error(read.invalid.join(', '));
  return read.config;
}

/** A notifier that keeps what it sends, and answers what `result` says. */
function recordingNotifier(): Notifier & {sent: string[]; result: {ok: boolean; error?: string;};} {
  const notifier = {
    sent: [] as string[],
    result: {ok: true} as {ok: boolean; error?: string;},
    send: async (message: string) => {
      notifier.sent.push(message);
      return notifier.result;
    }
  };
  return notifier;
}

/** The fire endpoints: every routine accepts with a session, unless `status` says otherwise. */
function fireFixtures(status = 200): FetchFixture[] {
  return [{method: 'POST', path: /^\/run-/, status, body: status === 200 ? {claude_code_session_url: SESSION} : {error: 'busy'}}];
}

interface Harness {
  store: MemoryEventStore;
  github: FakeGithub;
  fetch: ReturnType<typeof recordingFetch>;
  notifier: ReturnType<typeof recordingNotifier>;
  config: DispatcherConfig;
  deps: Deps;
  /** What the request handed to `waitUntil`, when the harness gives one. */
  background: Promise<unknown>[];
  /** Waits for what the request left in the background. */
  settle(): Promise<void>;
  send(event: string, payload: unknown, delivery?: string): Promise<Response>;
  post(path: string, body: unknown, secret?: string, method?: string): Promise<Response>;
  /** Moves the clock on by some minutes and runs one cron tick at that moment. */
  tick(minutes?: number): Promise<void>;
}

/** The moment every harness starts at. */
const START = new Date('2026-12-07T10:00:00Z');

let deliveries = 0;

function harness(options: {config?: Partial<DispatcherConfigInput>; github?: FakeGithubData; fires?: FetchFixture[]; hooks?: DispatcherHooks; env?: Record<string, unknown>; noGithub?: boolean; waitUntil?: boolean;} = {}): Harness {
  const clock = {at: START};
  const store = new MemoryEventStore(() => clock.at);
  const github = new FakeGithub({issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}}, ...options.github});
  const fetch = recordingFetch(options.fires ?? fireFixtures());
  const notifier = recordingNotifier();
  const config = configOf(options.config);
  const background: Promise<unknown>[] = [];
  const deps: Deps = {store, fetch, now: () => clock.at, ...options.noGithub ? {} : {github, pulls: github}, ...options.waitUntil ? {waitUntil: promise => void background.push(promise)} : {}};
  const dispatcher = createDispatcher(config, {hooks: options.hooks, notifier});
  const env = options.env ?? ENV;
  return {
    store, github, fetch, notifier, config, deps, background,
    settle: async () => void await Promise.all(background),
    send: async (event, payload, delivery = `d-${++deliveries}`) => dispatcher.fetch(await signedWebhook({secret: SECRET, event, delivery, payload}), env, deps),
    post: async (path, body, secret = FINISH, method = 'POST') => dispatcher.fetch(new Request(`https://dispatcher.example${path}`, {
      method,
      headers: {Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json'},
      ...method === 'GET' ? {} : {body: typeof body === 'string' ? body : JSON.stringify(body)}
    }), env, deps),
    tick: async (minutes = 15) => {
      clock.at = new Date(clock.at.getTime() + minutes * MINUTE_MS);
      await dispatcher.scheduled(env, deps, clock.at);
    }
  };
}

/** An `issues` delivery that changed a label on issue 7. */
function labeled(fields: {action?: string; label?: string; labels?: string[]; sender?: string; state?: string; assignees?: unknown[]; issue?: number;} = {}): unknown {
  const labels = fields.labels ?? ['autonomy-run', 'M'];
  return {
    action: fields.action ?? 'labeled',
    label: {name: fields.label ?? 'autonomy-run'},
    sender: {login: fields.sender ?? 'alice'},
    issue: {number: fields.issue ?? 7, state: fields.state ?? 'open', assignees: fields.assignees ?? [], labels: labels.map(name => ({name})), user: {login: 'alice'}, author_association: 'OWNER'}
  };
}

function comment(body: string, association = 'MEMBER', issue = 7): unknown {
  return {action: 'created', sender: {login: 'alice'}, issue: {number: issue, labels: [{name: 'autonomy-run'}]}, comment: {body, user: {login: 'alice'}, author_association: association}};
}

function pull(fields: {action: string; label?: string; branch?: string; merged?: boolean; body?: string; head?: string;}): unknown {
  return {
    action: fields.action,
    sender: {login: 'alice'},
    ...fields.label ? {label: {name: fields.label}} : {},
    pull_request: {number: 20, merged: fields.merged ?? false, body: fields.body ?? '', head: {ref: fields.branch ?? '7-thing', repo: {full_name: fields.head ?? 'owner/repo'}}, base: {ref: 'main', repo: {full_name: 'owner/repo'}}}
  };
}

/** The last row written. */
function lastRow(store: MemoryEventStore) {
  return store.rows.at(-1);
}

/** Fires the run label on issue 7 and answers the harness, its started fire logged. */
async function started(options: Parameters<typeof harness>[0] = {}): Promise<Harness> {
  const h = harness(options);
  expect((await h.send('issues', labeled())).status).toBe(200);
  expect(lastRow(h.store)?.outcome).toBe(OUTCOME_FIRED);
  return h;
}

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('routes', () => {
  it('refuses a bad signature with 401', async () => {
    const h = harness();
    const request = await signedWebhook({secret: 'other', event: 'issues', delivery: 'd', payload: labeled()});
    expect((await createDispatcher(h.config).fetch(request, ENV, h.deps)).status).toBe(401);
    expect((await createDispatcher(h.config).fetch(await signedWebhook({secret: SECRET, event: 'issues', delivery: 'd', payload: {}}), {...ENV, GITHUB_WEBHOOK_SECRET: ''}, h.deps)).status).toBe(401);
  });

  it('answers pong to a ping', async () => {
    expect(await (await harness().send('ping', {zen: 'x'})).text()).toBe('pong');
  });

  it('refuses a delivery with no id, and a body that is not JSON, with 400', async () => {
    const h = harness();
    const dispatcher = createDispatcher(h.config);
    const request = await signedWebhook({secret: SECRET, event: 'issues', delivery: 'd', payload: labeled()});
    request.headers.delete('X-GitHub-Delivery');
    expect((await dispatcher.fetch(request, ENV, h.deps)).status).toBe(400);
    const body = 'not json';
    const {hmacHex} = await import('./signature');
    const bad = new Request('https://dispatcher.example/github', {method: 'POST', body, headers: {'X-GitHub-Event': 'issues', 'X-GitHub-Delivery': 'd', 'X-Hub-Signature-256': `sha256=${await hmacHex(SECRET, body)}`}});
    expect((await dispatcher.fetch(bad, ENV, h.deps)).status).toBe(400);
  });

  it('answers 405 to another method on a core path', async () => {
    const h = harness();
    for(const path of ['/github', '/runs/finish', '/runs/waiting']) expect((await h.post(path, null, FINISH, 'GET')).status).toBe(405);
  });

  it('hands an unknown path to the route hook, then answers 404', async () => {
    const route = vi.fn(async (_request: Request, url: URL) => (url.pathname === '/mine' ? new Response('mine') : null));
    const h = harness({hooks: {route}});
    expect(await (await h.post('/mine', {})).text()).toBe('mine');
    expect((await h.post('/other', {})).status).toBe(404);
  });

  it('never lets the route hook shadow a core route', async () => {
    const route = vi.fn(async () => new Response('shadow'));
    const h = harness({hooks: {route}});
    expect(await (await h.send('ping', {})).text()).toBe('pong');
    expect(route).not.toHaveBeenCalled();
  });

  it('hands another event to otherEvent, and answers 204 without it', async () => {
    const otherEvent = vi.fn(async (event: string) => new Response(event));
    expect(await (await harness({hooks: {otherEvent}}).send('workflow_job', {a: 1})).text()).toBe('workflow_job');
    expect(otherEvent).toHaveBeenCalledWith('workflow_job', {a: 1}, expect.objectContaining({config: expect.anything()}));
    expect((await harness().send('workflow_job', {a: 1})).status).toBe(204);
  });
});

describe('the claim', () => {
  it('answers a redelivery as a duplicate and fires nothing', async () => {
    const h = harness();
    await h.send('issues', labeled(), 'same');
    const again = await h.send('issues', labeled(), 'same');
    expect(await again.text()).toBe('duplicate delivery');
    expect(h.fetch.requests.filter(each => each.url.startsWith('https://fire.example'))).toHaveLength(1);
  });

  it('does not reclaim the redelivery of a refused fire', async () => {
    const h = harness({fires: fireFixtures(503)});
    expect((await h.send('issues', labeled(), 'same')).status).toBe(502);
    expect(await (await h.send('issues', labeled(), 'same')).text()).toBe('duplicate delivery');
    expect(h.fetch.requests).toHaveLength(1);
    expect(lastRow(h.store)?.outcome).toBe(OUTCOME_REJECTED);
  });

  it('claims no label other than the run label', async () => {
    const h = harness();
    expect((await h.send('issues', labeled({label: 'bug'}))).status).toBe(204);
    expect(h.store.rows).toEqual([]);
  });
});

describe('the decision on a run label', () => {
  it.each<[string, Parameters<typeof labeled>[0], string]>([
    ['closed', {state: 'closed'}, 'closed'],
    ['assigned', {assignees: [{login: 'bob'}]}, 'assigned'],
    ['no class', {labels: ['autonomy-run']}, 'no class label'],
    ['two classes', {labels: ['autonomy-run', 'S', 'M']}, 'more than one class label'],
    ['the human label', {labels: ['autonomy-run', 'M', 'human']}, 'label human runs in a session, never alone'],
    ['a not-ready label', {labels: ['autonomy-run', 'M', 'not-ready']}, 'carries not-ready']
  ])('skips %s', async (_name, fields, outcome) => {
    const h = harness();
    const response = await h.send('issues', labeled(fields));
    expect(await response.text()).toBe(`skipped: ${outcome}`);
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 7, outcome});
    expect(h.fetch.requests).toEqual([]);
  });

  it('skips a class with no executor routine', async () => {
    const h = harness({config: {labels: {run: 'autonomy-run', notReady: ['not-ready'], classes: ['S', 'M', 'Q']}}});
    await h.send('issues', labeled({labels: ['autonomy-run', 'Q']}));
    expect(lastRow(h.store)).toMatchObject({outcome: 'no executor routine for class Q', class: 'Q'});
  });

  it('skips what the brake answers', async () => {
    const h = harness({hooks: {brake: async () => 'braked'}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', outcome: 'braked'});
    expect(h.fetch.requests).toEqual([]);
  });

  it('skips and alerts with no GitHub token', async () => {
    const h = harness({noGithub: true, env: {...ENV, GITHUB_TOKEN: ''}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 7, outcome: 'no github token'});
    expect(h.notifier.sent).toEqual([messages(h.config).notRead({issue: 7}, 'no github token')]);
    expect(h.fetch.requests).toEqual([]);
  });

  it('skips and alerts a thread it cannot read', async () => {
    const h = harness({github: {failing: {comments: 502}}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({outcome: 'thread unreadable: 502'});
    expect(h.notifier.sent).toEqual([messages(h.config).notRead({issue: 7}, 'thread unreadable: 502')]);
    expect(h.fetch.requests).toEqual([]);
  });

  it('skips an untrusted plan', async () => {
    const h = harness({github: {issues: {7: {body: PLAN, authorAssociation: 'NONE', labels: ['autonomy-run', 'M']}}}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_UNTRUSTED});
    expect(h.fetch.requests).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['a dependency', `Depends on: #3\n\n${PLAN}`, `${HOLD_WAITING}#3`],
    ['a gate', 'Gates: money', `${HOLD_GATE}money`],
    ['no Gates line', 'The plan.', HOLD_NO_GATES]
  ])('holds %s and fires nothing', async (_name, body, outcome) => {
    const h = harness({github: {issues: {7: {body, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}, 3: {open: true}}}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 7, outcome});
    expect(h.github.calls.map(call => call.method)).toContain('removeLabel');
    expect(h.fetch.requests).toEqual([]);
  });

  it('skips what the hold hook answers, given the thread', async () => {
    const hold = vi.fn(async () => 'held by hook');
    const h = harness({hooks: {hold}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({outcome: 'held by hook'});
    expect(hold).toHaveBeenCalledWith(expect.objectContaining({issue: expect.objectContaining({number: 7, body: PLAN})}), expect.anything());
    expect(h.fetch.requests).toEqual([]);
  });

  it('logs and alerts a routine with no target, never fired', async () => {
    const h = harness({github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'X']}}}, config: {labels: {run: 'autonomy-run', notReady: ['not-ready'], classes: ['S', 'M', 'L', 'X']}}});
    await h.send('issues', labeled({labels: ['autonomy-run', 'X']}));
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', outcome: 'no target', routine: 'run-none'});
    expect(h.notifier.sent).toEqual([messages(h.config).noTarget({issue: 7}, 'run-none')]);
    expect(h.fetch.requests).toEqual([]);
  });
});

describe('onNotReady', () => {
  it('is called after the skip of a run label on an issue the delivery says carries a not-ready label', async () => {
    const rows: (string | null | undefined)[] = [];
    const onNotReady = vi.fn(async (_labeled: unknown, _label: string, ctx: Ctx) => {
      rows.push((ctx.deps.store as MemoryEventStore).rows.at(-1)?.outcome);
    });
    const h = harness({hooks: {onNotReady}});
    expect(await (await h.send('issues', labeled({labels: ['autonomy-run', 'M', 'not-ready']}))).text()).toBe('skipped: carries not-ready');
    expect(onNotReady).toHaveBeenCalledTimes(1);
    expect(onNotReady).toHaveBeenCalledWith(expect.objectContaining({issue: 7, labels: ['autonomy-run', 'M', 'not-ready']}), 'not-ready', expect.anything());
    expect(rows).toEqual(['carries not-ready']);
  });

  it('is called when the read finds the not-ready label, with the labels the issue carries now', async () => {
    const onNotReady = vi.fn(async () => undefined);
    const h = harness({hooks: {onNotReady}, github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M', 'not-ready']}}}});
    expect(await (await h.send('issues', labeled())).text()).toBe('skipped: carries not-ready');
    expect(onNotReady).toHaveBeenCalledWith(expect.objectContaining({issue: 7, labels: ['autonomy-run', 'M', 'not-ready']}), 'not-ready', expect.anything());
  });

  it('is not called for another skip, nor by a retry of an issue that carries the label', async () => {
    const onNotReady = vi.fn(async () => undefined);
    const h = harness({hooks: {onNotReady}});
    await h.send('issues', labeled({labels: ['autonomy-run']}));
    await h.send('issues', labeled({labels: ['autonomy-run', 'M', 'human']}));
    const {h: retrying} = await refused({hooks: {onNotReady}});
    await retrying.github.addLabel(7, 'not-ready');
    await retrying.tick();
    expect(lastRow(retrying.store)?.outcome).toBe(OUTCOME_WITHDRAWN);
    expect(onNotReady).not.toHaveBeenCalled();
  });

  it('answers the skip when the hook throws, its row written', async () => {
    const h = harness({hooks: {onNotReady: async () => {
      throw new Error('boom');
    }}});
    expect(await (await h.send('issues', labeled({labels: ['autonomy-run', 'M', 'not-ready']}))).text()).toBe('skipped: carries not-ready');
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', outcome: 'carries not-ready'});
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('onNotReady'));
  });
});

describe('the fire', () => {
  it('sends #n with the suffix, and logs it with its actor, text and session', async () => {
    const h = harness({hooks: {fireSuffix: async () => ' continuous'}});
    const response = await h.send('issues', labeled({sender: 'bob'}), 'fire-1');
    expect(await response.text()).toBe('fired run-m');
    expect(h.fetch.requests).toEqual([{url: 'https://fire.example/run-m/bob', method: 'POST', body: JSON.stringify({text: '#7 continuous'})}]);
    expect(lastRow(h.store)).toMatchObject({delivery_id: 'fire-1', kind: 'fire', issue: 7, class: 'M', routine: 'run-m', session_url: SESSION, outcome: OUTCOME_FIRED, fire_text: '#7 continuous', actor: 'bob'});
  });

  it('logs no actor for an empty login', async () => {
    const h = harness();
    await h.send('issues', labeled({sender: ''}));
    expect(lastRow(h.store)?.actor).toBeNull();
    expect(h.fetch.requests[0].url).toBe('https://fire.example/run-m');
  });

  it('logs the fire even when the alert of a refused token throws', async () => {
    const h = harness({config: {sessionComment: true}, github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}}, failing: {comment: 401}}});
    const claim = h.store.claim.bind(h.store);
    vi.spyOn(h.store, 'claim').mockImplementation(async delivery => {
      if(delivery.startsWith(INVALID_TOKEN_DELIVERY_PREFIX)) throw new Error('d1 down');
      return claim(delivery);
    });
    expect((await h.send('issues', labeled())).status).toBe(200);
    expect(h.store.rows.find(row => row.kind === 'fire')?.outcome).toBe(OUTCOME_FIRED);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('d1 down'));
  });

  it('alerts the token once when GitHub refuses the session comment for it', async () => {
    const h = harness({config: {sessionComment: true}, github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}}, failing: {comment: 401}}});
    expect((await h.send('issues', labeled())).status).toBe(200);
    await h.send('issues', labeled());
    expect(h.store.rows.find(row => row.kind === 'fire')).toMatchObject({outcome: OUTCOME_FIRED, detail: 'session comment on #7 failed: 401 comment failed'});
    expect(h.notifier.sent).toEqual([messages(h.config).invalidToken()]);
  });

  it('comments the session line only with sessionComment', async () => {
    const off = harness();
    await off.send('issues', labeled());
    expect(off.github.calls.filter(call => call.method === 'comment')).toEqual([]);
    const on = harness({config: {sessionComment: true}});
    await on.send('issues', labeled());
    expect(on.github.calls.filter(call => call.method === 'comment')).toEqual([{method: 'comment', args: [7, messages(on.config).sessionLine(SESSION, 'run-m', on.deps.now())]}]);
  });

  it('writes a failed session comment into the detail', async () => {
    const h = harness({config: {sessionComment: true}, github: {failing: {comment: 500}}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_FIRED, detail: 'session comment on #7 failed: 500 comment failed'});
  });
});

describe('the session URL of a fire', () => {
  it('is kept only when it is a cloud session', async () => {
    const h = harness({fires: [{method: 'POST', path: /^\/run-/, body: {claude_code_session_url: 'https://evil.example/x'}}], config: {sessionComment: true}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_FIRED, session_url: null});
    expect(h.github.calls.filter(call => call.method === 'comment')).toEqual([]);
  });
});

describe('a refused fire', () => {
  it('is rejected, alerted, answered 502 and listed for the retry', async () => {
    const h = harness({fires: fireFixtures(503)});
    expect((await h.send('issues', labeled({sender: 'bob'}))).status).toBe(502);
    expect(lastRow(h.store)).toMatchObject({kind: 'fire', outcome: OUTCOME_REJECTED, detail: '503 {"error":"busy"}', actor: 'bob'});
    expect(h.notifier.sent).toEqual([messages(h.config).rejected({issue: 7}, 'run-m', '503 {"error":"busy"}', {minutes: 15, max: 8})]);
    expect(await h.store.rejectedFires(new Date(0))).toEqual([expect.objectContaining({issue: 7, routine: 'run-m', fireText: '#7', actor: 'bob'})]);
  });

  it('is retried, not alerted, when onFireRefused answers', async () => {
    const onFireRefused = vi.fn(async () => 'resumed later');
    const h = harness({fires: fireFixtures(429), hooks: {onFireRefused}});
    await h.send('issues', labeled());
    expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_RETRIED, detail: '429 {"error":"busy"} | resumed later'});
    expect(onFireRefused).toHaveBeenCalledWith({issue: 7}, 'run-m', 429, expect.anything());
    expect(h.notifier.sent).toEqual([]);
  });

  it('is deferred, not alerted, and answered 200 when deferRefused says so', async () => {
    const h = harness({fires: fireFixtures(429), hooks: {deferRefused: async status => status === 429}});
    const response = await h.send('issues', labeled());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('deferred run-m');
    expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_REJECTED});
    expect(h.notifier.sent).toEqual([]);
  });
});

describe('closing a fire', () => {
  it('closes the open fire when the run label comes off, as withdrawn', async () => {
    const h = await started();
    const response = await h.send('issues', labeled({action: 'unlabeled', labels: ['M']}));
    expect(await response.text()).toBe('closed run-m');
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', issue: 7, routine: 'run-m', outcome: 'stopped', detail: messages(h.config).withdrawn, session_url: SESSION});
    expect(h.notifier.sent.at(-1)).toBe(messages(h.config).finish({issue: 7, routine: 'run-m', outcome: 'stopped', detail: messages(h.config).withdrawn, sessionUrl: SESSION}));
  });

  it('closes on trellis stop mark from a trusted author, with the next lines as detail', async () => {
    const h = await started();
    await h.send('issue_comment', comment('<!-- trellis:stopped -->\n**Done**: half\n\nnext\nnot this'));
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', outcome: 'stopped', detail: '**Done**: half next'});
  });

  it('ignores a stop mark by an outsider', async () => {
    const h = await started();
    expect((await h.send('issue_comment', comment('<!-- trellis:stopped -->\nstop', 'NONE'))).status).toBe(204);
    expect(lastRow(h.store)?.kind).toBe('fire');
  });

  it('closes on pull_request opened from an issue branch only with closeOn.opened', async () => {
    const off = await started();
    expect((await off.send('pull_request', pull({action: 'opened'}))).status).toBe(204);
    expect(lastRow(off.store)?.kind).toBe('fire');
    const on = await started({config: {pullRequest: {closeOn: {opened: true}}}});
    await on.send('pull_request', pull({action: 'opened'}));
    expect(lastRow(on.store)).toMatchObject({kind: 'finish', issue: 7, outcome: 'pr', detail: 'PR #20'});
  });

  it('closes on closeOn.label from an issue branch, and on no other label', async () => {
    const h = await started({config: {pullRequest: {closeOn: {label: 'ready'}}}});
    expect((await h.send('pull_request', pull({action: 'labeled', label: 'bug'}))).status).toBe(204);
    expect((await h.send('pull_request', pull({action: 'labeled', label: 'ready', branch: 'feature'}))).status).toBe(204);
    expect(lastRow(h.store)?.kind).toBe('fire');
    await h.send('pull_request', pull({action: 'labeled', label: 'ready'}));
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', outcome: 'pr', detail: 'PR #20'});
  });

  it('writes no row when no fire is open', async () => {
    const h = harness();
    expect((await h.send('issues', labeled({action: 'unlabeled', labels: ['M']}))).status).toBe(204);
    expect((await h.send('issue_comment', comment('<!-- trellis:stopped -->'))).status).toBe(204);
    expect(h.store.rows).toEqual([]);
  });
});

describe('the first fire reads the issue again', () => {
  type Issue = NonNullable<FakeGithubData['issues']>[number];
  const read = (fields: Issue) => harness({github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M'], ...fields}}}});

  it.each<[string, Issue, string]>([
    ['closed', {open: false}, 'closed'],
    ['assigned', {assigned: true}, 'assigned'],
    ['given a not-ready label', {labels: ['autonomy-run', 'M', 'not-ready']}, 'carries not-ready']
  ])('skips an issue %s since its delivery, and writes nothing on it', async (_name, fields, outcome) => {
    const h = read(fields);
    expect(await (await h.send('issues', labeled())).text()).toBe(`skipped: ${outcome}`);
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 7, outcome});
    expect(h.fetch.requests).toEqual([]);
    expect(h.github.calls.map(call => call.method).sort()).toEqual(['comments', 'issue']);
  });

  it.each<[string, Issue]>([
    ['an open', {labels: ['M']}],
    ['a closed', {labels: ['M'], open: false}]
  ])('skips as taken off %s issue that lost the run label, in a row that ends no dependency hold', async (_name, fields) => {
    const h = read(fields);
    await h.store.append({kind: 'skip', issue: 7, outcome: `${HOLD_WAITING}#3`});
    expect(await (await h.send('issues', labeled())).text()).toBe('skipped: autonomy-run taken off');
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: null, outcome: 'autonomy-run taken off', detail: '#7'});
    expect(await h.store.heldForDependency()).toEqual([7]);
    expect(h.fetch.requests).toEqual([]);
  });

  it('fires the routine of the class the issue carries now', async () => {
    const h = read({labels: ['autonomy-run', 'S']});
    expect(await (await h.send('issues', labeled())).text()).toBe('fired run-s');
    expect(lastRow(h.store)).toMatchObject({kind: 'fire', class: 'S', routine: 'run-s'});
  });

  it('asks the brake again about a class that changed, with what the issue carries now', async () => {
    const brake = vi.fn(async (asked: {classes: string[];}) => (asked.classes.includes('S') ? 'no S today' : null));
    const h = harness({hooks: {brake}, github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'S']}}}});
    expect(await (await h.send('issues', labeled())).text()).toBe('skipped: no S today');
    expect(brake).toHaveBeenLastCalledWith(expect.objectContaining({labels: ['autonomy-run', 'S'], classes: ['S'], sender: 'alice'}), expect.anything());
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 7, class: 'S', outcome: 'no S today'});
    expect(h.fetch.requests).toEqual([]);
  });

  it('asks the brake once about a class that did not change', async () => {
    const brake = vi.fn(async () => null);
    await started({hooks: {brake}});
    expect(brake).toHaveBeenCalledTimes(1);
  });
});

describe('a pull request from a fork', () => {
  it.each<[string, Parameters<typeof pull>[0]]>([
    ['opened', {action: 'opened'}],
    ['labelled', {action: 'labeled', label: 'ready'}]
  ])('closes no fire when it is %s, and one of the base repository does', async (_name, fields) => {
    const h = await started({config: {pullRequest: {closeOn: {opened: true, label: 'ready'}}}});
    expect((await h.send('pull_request', pull({...fields, head: 'outsider/repo'}))).status).toBe(204);
    expect(lastRow(h.store)?.kind).toBe('fire');
    expect(await (await h.send('pull_request', pull(fields))).text()).toBe('closed run-m');
  });
});

describe('the finish secret', () => {
  it('is compared by the digests of both sides, which are as long whatever was sent', async () => {
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const h = harness();
    const report = {issue: 7, routine: 'run-m', outcome: 'pr'};
    expect((await h.post('/runs/finish', report, `${FINISH}-and-more`)).status).toBe(401);
    expect(digest).toHaveBeenCalledTimes(2);
    expect((await h.post('/runs/finish', report)).status).toBe(200);
  });
});

describe('closeDeclared', () => {
  it('closes no pull request a body declares', async () => {
    const h = harness({config: {pullRequest: {closeDeclared: true}}, github: {issues: {9: {pull: true}}}});
    await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #9'}));
    expect(h.github.calls.map(call => call.method)).toEqual(['issue']);
    expect(lastRow(h.store)).toMatchObject({outcome: 'merged', detail: null});
  });

  it('closes no pull request in the retry of a close that failed, and logs what it is', async () => {
    const failing: NonNullable<FakeGithubData['failing']> = {issue: 500};
    const h = harness({config: {pullRequest: {closeDeclared: true}}, github: {issues: {9: {pull: true}}, failing}});
    await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #9'}));
    delete failing.issue;
    await h.tick();
    expect(h.github.calls.map(call => call.method)).not.toContain('close');
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 9, outcome: 'a pull request'});
    expect(await h.store.failedCloses(new Date(0))).toEqual([]);
  });

  const merged = pull({action: 'closed', merged: true, body: 'Closes #3, closes #4, fixes #5'});

  it('is off by default', async () => {
    const h = harness({github: {issues: {3: {open: true}}}});
    expect((await h.send('pull_request', merged)).status).toBe(204);
    expect(h.github.calls).toEqual([]);
    expect(h.store.rows).toEqual([]);
  });

  it('closes the open issues a merged pull request declares, under a ref', async () => {
    const h = harness({config: {pullRequest: {closeDeclared: true}}, github: {issues: {3: {open: true}, 4: {open: false}, 5: {open: true}}}});
    await h.send('pull_request', merged);
    expect(h.github.calls.filter(call => call.method === 'close').map(call => call.args[0])).toEqual([3, 5]);
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: null, ref: 'pr#20', outcome: 'merged', detail: 'closed #3, #5'});
  });

  it('logs and alerts a close that fails', async () => {
    const h = harness({config: {pullRequest: {closeDeclared: true}}, github: {issues: {3: {open: true}}, failing: {close: 500}}});
    await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #3'}));
    expect(h.store.rows.find(row => row.outcome === 'merged')?.detail).toBe('failed #3: close 500 close failed');
    expect(h.notifier.sent).toEqual([messages(h.config).closeFailed(3, 20, 'close 500 close failed')]);
    expect(errors).toHaveBeenCalled();
  });
});

describe('onPullRequest', () => {
  it('is called with the state, and again on a redelivery', async () => {
    const onPullRequest = vi.fn(async () => undefined);
    const h = harness({hooks: {onPullRequest}, config: {pullRequest: {closeDeclared: true}}});
    await h.send('pull_request', pull({action: 'closed', merged: true}), 'pr-1');
    await h.send('pull_request', pull({action: 'closed', merged: true}), 'pr-1');
    expect(onPullRequest).toHaveBeenCalledTimes(2);
    expect(onPullRequest).toHaveBeenCalledWith(expect.objectContaining({pull: 20, action: 'closed', state: 'merged'}), expect.anything(), {event: 'pull_request', id: 'pr-1', payload: pull({action: 'closed', merged: true})});
    await h.send('pull_request', pull({action: 'labeled', label: 'x'}));
    expect(onPullRequest).toHaveBeenCalledTimes(2);
  });

  it('claims a key of its own once per delivery, apart from the core\'s claim of the merge', async () => {
    const claims: boolean[] = [];
    const onPullRequest = vi.fn(async (_state: unknown, ctx: Ctx, delivery: GithubDelivery) => {
      const key = `${HOOK_DELIVERY_PREFIX}${delivery.id}`;
      const claimed = await ctx.deps.store.claim(key);
      claims.push(claimed);
      if(claimed) await ctx.deps.store.complete(key, {kind: 'skip', outcome: 'continued', detail: 'pr #20'});
    });
    const h = harness({hooks: {onPullRequest}, config: {pullRequest: {closeDeclared: true}}, github: {issues: {3: {open: true}}}});
    expect(await (await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #3'}), 'pr-9')).text()).toBe('merged pr#20');
    expect(await (await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #3'}), 'pr-9')).text()).toBe('duplicate delivery');
    expect(claims).toEqual([true, false]);
    expect(h.store.rows.find(row => row.delivery_id === 'pr-9')?.outcome).toBe('merged');
    expect(h.store.rows.filter(row => row.delivery_id === `${HOOK_DELIVERY_PREFIX}pr-9`).map(row => row.outcome)).toEqual(['continued']);
  });
});

describe('onLabelClose', () => {
  const READY = {config: {pullRequest: {closeOn: {opened: true, label: 'ready'}}}} as const;

  it('is called with the fire the label closes, and its text ends the finish alert', async () => {
    const onLabelClose = vi.fn(async () => 'Summary\n- one');
    const h = await started({...READY, hooks: {onLabelClose}});
    h.notifier.sent.length = 0;
    expect((await h.send('pull_request', pull({action: 'labeled', label: 'ready'}), 'pr-l')).status).toBe(200);
    expect(onLabelClose).toHaveBeenCalledTimes(1);
    expect(onLabelClose).toHaveBeenCalledWith(
      expect.objectContaining({issue: 7, routine: 'run-m', sessionUrl: SESSION}),
      expect.objectContaining({label: 'ready', pull: 20, branch: '7-thing'}),
      expect.anything(),
      {event: 'pull_request', id: 'pr-l', payload: pull({action: 'labeled', label: 'ready'})}
    );
    const report = {issue: 7, routine: 'run-m', outcome: 'pr', detail: 'PR #20', sessionUrl: SESSION};
    expect(h.notifier.sent).toEqual([messages(h.config).finish(report, 'Summary\n- one')]);
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', delivery_id: 'pr-l', outcome: 'pr'});
  });

  it('is not called on a redelivery, another label or a close by opened', async () => {
    const onLabelClose = vi.fn(async () => 'more');
    const h = await started({...READY, hooks: {onLabelClose}});
    await h.send('pull_request', pull({action: 'labeled', label: 'bug'}));
    await h.send('pull_request', pull({action: 'opened'}));
    expect(lastRow(h.store)?.kind).toBe('finish');
    await h.send('pull_request', pull({action: 'labeled', label: 'ready'}));
    expect(onLabelClose).not.toHaveBeenCalled();
  });

  it('closes the fire with the alert of the core when the hook throws', async () => {
    const h = await started({...READY, hooks: {onLabelClose: async () => {
      throw new Error('boom');
    }}});
    h.notifier.sent.length = 0;
    expect((await h.send('pull_request', pull({action: 'labeled', label: 'ready'}))).status).toBe(200);
    expect(h.notifier.sent).toEqual([messages(h.config).finish({issue: 7, routine: 'run-m', outcome: 'pr', detail: 'PR #20', sessionUrl: SESSION})]);
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', outcome: 'pr'});
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('onLabelClose'));
  });
});

describe('POST /runs/finish', () => {
  const report = {issue: 7, routine: 'run-m', outcome: 'pr', detail: 'PR #20', session_url: SESSION, weight: 3};

  it('refuses a missing, wrong or empty secret with 401', async () => {
    expect((await harness().post('/runs/finish', report, 'wrong')).status).toBe(401);
    const h = harness({env: {...ENV, FINISH_SECRET: ''}});
    expect((await h.post('/runs/finish', report, '')).status).toBe(401);
  });

  it.each<[string, unknown]>([
    ['not JSON', 'nope'],
    ['an issue that is not a positive integer', {...report, issue: 0}],
    ['a ref too long', {...report, ref: 'x'.repeat(101)}],
    ['neither issue nor ref', {routine: 'run-m', outcome: 'pr'}],
    ['no routine', {...report, routine: ''}],
    ['a routine too long', {...report, routine: 'r'.repeat(101)}],
    ['a blank routine', {...report, routine: '   '}],
    ['an unknown outcome', {...report, outcome: 'merged'}]
  ])('refuses %s with 400', async (_name, body) => {
    expect((await harness().post('/runs/finish', body)).status).toBe(400);
  });

  it('alerts, appends a finish row, and calls onFinish with the raw body', async () => {
    const onFinish = vi.fn(async () => undefined);
    const h = await started({hooks: {onFinish}});
    const response = await h.post('/runs/finish', {...report, detail: 'x'.repeat(2100)});
    expect(await response.text()).toBe('recorded');
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', issue: 7, routine: 'run-m', outcome: 'pr', session_url: SESSION, detail: 'x'.repeat(2000)});
    expect(h.notifier.sent.at(-1)).toContain('#7 run-m: pull request opened');
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({issue: 7, routine: 'run-m', outcome: 'pr'}), expect.objectContaining({weight: 3}), expect.anything());
  });

  it('leaves out a session URL that is not a cloud session', async () => {
    const h = harness();
    await h.post('/runs/finish', {...report, session_url: 'https://evil.example/x'});
    expect(lastRow(h.store)?.session_url).toBeNull();
    expect(h.notifier.sent[0]).not.toContain('evil');
    const onFinish = vi.fn(async () => undefined);
    await harness({hooks: {onFinish}}).post('/runs/finish', {...report, session_url: 'https://evil.example/x'});
    expect(onFinish).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({session_url: undefined, weight: 3}), expect.anything());
  });

  it('hands onFinish no session_url the run did not send', async () => {
    const raws: Record<string, unknown>[] = [];
    await harness({hooks: {onFinish: async (_finish, raw) => {
      raws.push(raw);
    }}}).post('/runs/finish', {issue: 7, routine: 'run-m', outcome: 'pr'});
    expect(raws.map(raw => Object.keys(raw))).toEqual([['issue', 'routine', 'outcome']]);
  });

  it('does not alert again a fire GitHub already closed', async () => {
    const h = await started();
    await h.send('issues', labeled({action: 'unlabeled', labels: ['M']}));
    const before = h.notifier.sent.length;
    await h.post('/runs/finish', report);
    expect(h.notifier.sent).toHaveLength(before);
    expect(lastRow(h.store)).toMatchObject({kind: 'finish', outcome: 'pr'});
  });

  it('answers 500 when the row cannot be appended, the alert sent', async () => {
    const h = harness();
    h.store.append = async () => {
      throw new Error('D1 down');
    };
    await expect(h.post('/runs/finish', report)).rejects.toThrow('D1 down');
    expect(h.notifier.sent).toHaveLength(1);
  });
});

describe('POST /runs/waiting', () => {
  const wait = {issue: 7, branch: '7-thing', type: 'permission_prompt', message: 'Bash rm', session_url: SESSION};

  it('refuses a wrong secret with 401', async () => {
    expect((await harness().post('/runs/waiting', wait, 'wrong')).status).toBe(401);
  });

  it.each<[string, unknown]>([
    ['not JSON', 'nope'],
    ['an issue that is not a positive integer', {...wait, issue: -1}],
    ['a branch too long', {...wait, branch: 'b'.repeat(201)}],
    ['neither issue nor branch', {type: 'permission_prompt', message: 'x'}],
    ['an unknown type', {...wait, type: 'idle'}],
    ['an empty message', {...wait, message: ' '}]
  ])('refuses %s with 400', async (_name, body) => {
    expect((await harness().post('/runs/waiting', body)).status).toBe(400);
  });

  it('alerts the wait and writes no row, leaving out an unknown session URL', async () => {
    const h = harness();
    expect(await (await h.post('/runs/waiting', {...wait, session_url: 'https://evil.example/x'})).text()).toBe('sent');
    expect(h.notifier.sent).toEqual([messages(h.config).waiting({issue: 7, branch: '7-thing', type: 'permission_prompt', message: 'Bash rm'})]);
    expect(h.store.rows).toEqual([]);
  });

  it('answers 502 when the notifier fails', async () => {
    const h = harness();
    h.notifier.result = {ok: false, error: 'down'};
    expect((await h.post('/runs/waiting', wait)).status).toBe(502);
  });
});

describe('alerts after the answer', () => {
  const merged = pull({action: 'closed', merged: true, body: 'Closes #3, closes #4, fixes #5'});
  const closing = (options: Parameters<typeof harness>[0] = {}) => harness({config: {pullRequest: {closeDeclared: true}}, github: {issues: {3: {open: true}, 4: {open: true}, 5: {open: true}}, failing: {close: 500}}, ...options});
  const alertOf = (issue: number) => messages(configOf()).closeFailed(issue, 20, 'close 500 close failed');
  /** Answers within a second or fails the case, so a request that awaits a hung send is a failure and not a stuck suite. */
  const within = async <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the request awaited its alerts')), 1000))]);

  it('answers with its claim completed and its row written while the notifier never answers', async () => {
    const h = closing({waitUntil: true});
    const started: string[] = [];
    h.notifier.send = (message: string) => {
      started.push(message);
      return new Promise(() => undefined);
    };
    expect((await within(h.send('pull_request', merged))).status).toBe(200);
    expect(h.store.rows.find(row => row.outcome === 'merged')?.detail).toBe('failed #3: close 500 close failed; failed #4: close 500 close failed; failed #5: close 500 close failed');
    expect(h.store.rows.some(row => row.outcome === OUTCOME_PENDING)).toBe(false);
    expect(started).toEqual([alertOf(3)]);
  });

  it('sends the alerts of one delivery in the order the core sent them', async () => {
    const h = closing({waitUntil: true});
    const started: string[] = [];
    const gates: (() => void)[] = [];
    h.notifier.send = async (message: string) => {
      started.push(message);
      await new Promise<void>(resolve => gates.push(resolve));
      return {ok: true};
    };
    await within(h.send('pull_request', merged));
    expect(started).toEqual([alertOf(3)]);
    gates[0]();
    await vi.waitFor(() => expect(started).toEqual([alertOf(3), alertOf(4)]));
    gates[1]();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    gates[2]();
    await h.settle();
    expect(started).toEqual([alertOf(3), alertOf(4), alertOf(5)]);
  });

  it('logs a send that fails, leaves the row as written, and survives a notifier that throws', async () => {
    const h = closing({waitUntil: true});
    h.notifier.result = {ok: false, error: 'down'};
    await h.send('pull_request', merged);
    await h.settle();
    expect(errors).toHaveBeenCalledWith('alert failed: down');
    expect(h.store.rows.find(row => row.outcome === 'merged')?.detail).not.toContain('alert failed');
    h.notifier.send = async () => {
      throw new Error('boom');
    };
    await h.send('pull_request', merged);
    await expect(h.settle()).resolves.toBeUndefined();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  it('awaits its alerts when no waitUntil is given, and keeps the failure in the row', async () => {
    const h = closing();
    h.notifier.result = {ok: false, error: 'down'};
    await h.send('pull_request', merged);
    expect(h.notifier.sent).toEqual([alertOf(3), alertOf(4), alertOf(5)]);
    expect(h.store.rows.find(row => row.outcome === 'merged')?.detail).toContain('failed #3: close 500 close failed | alert failed: down');
  });

  it('leaves a hook the real notifier, which answers what the transport answered', async () => {
    const answers: boolean[] = [];
    const h = harness({waitUntil: true, hooks: {issueEvent: async (_delivery, ctx) => {
      answers.push((await ctx.notifier.send('from the hook')).ok);
      return null;
    }}});
    h.notifier.result = {ok: false, error: 'down'};
    await h.send('issue_comment', comment('a comment that is no stop mark'));
    expect(answers).toEqual([false]);
    expect(h.background).toEqual([]);
  });

  it('awaits the alert of a once-a-day claim, so its row keeps the failure', async () => {
    const h = harness({waitUntil: true, config: {quota: {fires: 1, windowHours: 5}}});
    const store: EventStore = h.store;
    store.countFires = undefined;
    h.notifier.result = {ok: false, error: 'down'};
    await h.send('issues', labeled());
    expect(h.store.rows.find(row => row.delivery_id?.startsWith('quota-unreadable:'))?.detail).toBe('alert failed: down');
    expect(h.background).toEqual([]);
  });

  it('keeps /runs/waiting and /runs/finish awaiting their alerts', async () => {
    const h = await started({waitUntil: true});
    await h.settle();
    h.background.length = 0;
    h.notifier.result = {ok: false, error: 'down'};
    expect((await h.post('/runs/waiting', {issue: 7, type: 'permission_prompt', message: 'Bash rm'})).status).toBe(502);
    expect((await h.post('/runs/finish', {issue: 7, routine: 'run-m', outcome: 'noop'})).status).toBe(200);
    expect(h.notifier.sent).toHaveLength(2);
    expect(h.background).toEqual([]);
  });

  it('keeps a cron pass awaiting its alerts', async () => {
    const h = await started({waitUntil: true});
    await h.settle();
    h.background.length = 0;
    await h.tick(121);
    expect(h.notifier.sent).toHaveLength(1);
    expect(h.background).toEqual([]);
  });
});

describe('failures', () => {
  it('goes on with the fire when the notifier fails, and logs it in the detail', async () => {
    const h = harness({fires: fireFixtures(503)});
    h.notifier.result = {ok: false, error: 'down'};
    expect((await h.send('issues', labeled())).status).toBe(502);
    expect(lastRow(h.store)?.detail).toBe('503 {"error":"busy"} | alert failed: down');
    expect(errors).toHaveBeenCalled();
  });

  it('fires nothing when the claim throws', async () => {
    const h = harness();
    h.store.claim = async () => {
      throw new Error('D1 down');
    };
    await expect(h.send('issues', labeled())).rejects.toThrow('D1 down');
    expect(h.fetch.requests).toEqual([]);
  });

  it.each<[string, Parameters<typeof harness>[0], string]>([
    ['a fire', {}, OUTCOME_FIRED],
    ['a refused fire', {fires: fireFixtures(503)}, OUTCOME_REJECTED],
    ['a hold', {github: {issues: {7: {body: 'Gates: money', authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}}}}, `${HOLD_GATE}money`]
  ])('logs and alerts a row it cannot write after %s', async (_name, options, outcome) => {
    const h = harness(options);
    h.store.complete = async () => {
      throw new Error('D1 down');
    };
    await h.send('issues', labeled());
    expect(h.notifier.sent.at(-1)).toBe(messages(h.config).logFailed({issue: 7}, outcome.startsWith('hard') ? undefined : 'run-m', outcome, 'Error: D1 down'));
    expect(errors).toHaveBeenCalled();
  });

  it('logs and alerts a finish row it cannot write in a close', async () => {
    const h = await started();
    h.store.complete = async () => {
      throw new Error('D1 down');
    };
    expect(await (await h.send('issues', labeled({action: 'unlabeled', labels: ['M']}))).text()).toBe('closed run-m');
    expect(h.notifier.sent.at(-1)).toBe(messages(h.config).logFailed({issue: 7}, 'run-m', 'stopped', 'Error: D1 down'));
  });
});

describe('the dependency hold in the log', () => {
  it('stays listed after another label, a comment and a pull request on the issue', async () => {
    const h = harness({github: {issues: {7: {body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}, 3: {open: true}}}, config: {pullRequest: {closeDeclared: true, closeOn: {opened: true}}}});
    await h.send('issues', labeled());
    expect(await h.store.heldForDependency()).toEqual([7]);
    await h.send('issues', labeled({label: 'bug'}));
    await h.send('issue_comment', comment('A thought.'));
    await h.send('pull_request', pull({action: 'opened'}));
    await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #3'}));
    expect(await h.store.heldForDependency()).toEqual([7]);
  });
});

describe('scheduled: the cron step', () => {
  it('runs the hook passes after the core passes, in their order, with the context and the moment', async () => {
    const seen: string[] = [];
    const hooks: DispatcherHooks = {
      onUnclosed: async () => {
        seen.push('core');
        return true;
      },
      passes: [
        {name: 'a', run: async (ctx, now) => void seen.push(`a ${ctx.config.labels.run} ${now.toISOString()}`)},
        {name: 'b', run: async () => void seen.push('b')}
      ]
    };
    const h = await started({hooks});
    await h.tick(3 * 60);
    expect(seen).toEqual(['core', 'a autonomy-run 2026-12-07T13:00:00.000Z', 'b']);
  });

  it('logs a pass that throws and runs the next', async () => {
    const seen: string[] = [];
    const h = harness({hooks: {passes: [
      {name: 'broken', run: async () => {
        throw new Error('boom');
      }},
      {name: 'next', run: async () => void seen.push('next')}
    ]}});
    vi.spyOn(h.store, 'unclosedFires').mockRejectedValue(new Error('store down'));
    await h.tick();
    expect(seen).toEqual(['next']);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('pass sweepUnclosed failed: Error: store down'));
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('pass broken failed: Error: boom'));
  });
});

describe('scheduled: stale claims', () => {
  it('expires a claim never completed past pendingAfterMinutes, and leaves a recent one', async () => {
    const h = harness();
    await h.store.claim('d-old');
    await h.tick(20);
    await h.store.claim('d-new');
    await h.tick(20);
    expect(h.store.rows.map(row => [row.delivery_id, row.outcome])).toEqual([['d-old', OUTCOME_EXPIRED], ['d-new', OUTCOME_PENDING]]);
  });
});

describe('scheduled: sweepUnclosed', () => {
  it('alerts a fire with no close once, past unclosedAfterHours', async () => {
    const h = await started();
    await h.tick(60);
    expect(h.notifier.sent).toEqual([]);
    await h.tick(61);
    const fire = h.store.rows.find(row => row.kind === 'fire');
    if(!fire) throw new Error('no fire');
    expect(h.notifier.sent).toEqual([messages(h.config).unclosed({id: fire.id, issue: 7, routine: 'run-m', sessionUrl: SESSION, createdAt: START.toISOString()}, 2)]);
    expect(fire.alerted_at).not.toBeNull();
    await h.tick();
    expect(h.notifier.sent).toHaveLength(1);
  });

  it('alerts again on the next tick when the alert failed', async () => {
    const h = await started();
    h.notifier.result = {ok: false, error: 'down'};
    await h.tick(121);
    h.notifier.result = {ok: true};
    await h.tick();
    expect(h.notifier.sent).toHaveLength(2);
    await h.tick();
    expect(h.notifier.sent).toHaveLength(2);
  });

  it('goes on to the next fire when the hook throws on one', async () => {
    const h = await started({hooks: {onUnclosed: async fire => {
      if(fire.issue === 7) throw new Error('boom');
      return false;
    }}});
    await h.store.append({kind: 'fire', issue: 8, routine: 'run-m', outcome: OUTCOME_FIRED, fireText: '#8'});
    await h.tick(121);
    expect(h.notifier.sent).toHaveLength(1);
    expect(h.notifier.sent[0]).toContain('#8 run-m');
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('sweepUnclosed: #7 failed: Error: boom'));
  });

  it('marks a fire onUnclosed takes, with no alert', async () => {
    const taken: number[] = [];
    const h = await started({hooks: {onUnclosed: async fire => {
      taken.push(fire.issue ?? 0);
      return true;
    }}});
    await h.tick(121);
    await h.tick();
    expect(taken).toEqual([7]);
    expect(h.notifier.sent).toEqual([]);
  });
});

/** Fires the run label on issue 7 against a routine that refuses it, and answers the harness and the refused row's id. */
async function refused(options: Parameters<typeof harness>[0] = {}): Promise<{h: Harness; id: number;}> {
  const h = harness({fires: fireFixtures(503), ...options});
  expect((await h.send('issues', labeled())).status).toBe(502);
  const row = lastRow(h.store);
  expect(row?.outcome).toBe(OUTCOME_REJECTED);
  h.notifier.sent.length = 0;
  return {h, id: row?.id ?? 0};
}

/** The fire requests a fetch received. */
function fires(fetch: ReturnType<typeof recordingFetch>) {
  return fetch.requests.filter(each => each.url.startsWith('https://fire.example/'));
}

describe('scheduled: retryRejected', () => {
  it('retries a refused fire with its text, firing the routine of the logged actor, and marks it once accepted', async () => {
    const {h, id} = await refused();
    h.deps.fetch = recordingFetch(fireFixtures());
    await h.tick();
    expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>).map(each => [each.url, JSON.parse(each.body ?? '{}').text])).toEqual([['https://fire.example/run-m/alice', '#7']]);
    expect(h.store.rows.find(row => row.id === id)?.outcome).toBe(OUTCOME_RETRIED);
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, kind: 'fire', issue: 7, routine: 'run-m', outcome: OUTCOME_FIRED, fire_text: '#7', actor: 'alice', session_url: SESSION});
    expect(h.notifier.sent).toEqual([messages(h.config).retryAccepted({issue: 7, routine: 'run-m', fireText: '#7'}, 1, SESSION)]);
    await h.tick();
    expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>)).toHaveLength(1);
  });

  it('tries the next attempt on each tick, and gives up once at maxRetries', async () => {
    const {h, id} = await refused({config: {timings: {maxRetries: 2}}});
    await h.tick();
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, outcome: OUTCOME_REJECTED});
    expect(h.notifier.sent).toEqual([]);
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, '503 {"error":"busy"} (2/2)')]);
    expect(h.store.rows.find(row => row.id === id)?.alerted_at).not.toBeNull();
    await h.tick();
    expect(fires(h.fetch)).toHaveLength(3);
    expect(h.notifier.sent).toHaveLength(1);
  });

  it('gives up a fire whose routine has no target any more', async () => {
    let target = true;
    const {h, id} = await refused({config: {targets: routine => (target ? {url: `https://fire.example/${routine}`, token: 't'} : null)}});
    target = false;
    await h.tick();
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, kind: 'skip', outcome: 'no target'});
    expect(h.notifier.sent).toEqual([messages(h.config).retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, 'no target')]);
    expect(fires(h.fetch)).toHaveLength(1);
  });

  it('goes on after a session comment refused for its token, alerting the token once', async () => {
    const failing: NonNullable<FakeGithubData['failing']> = {comment: 401};
    const h = harness({config: {sessionComment: true}, github: {failing}});
    for(const issue of [7, 8]) {
      await h.store.claim(`d-${issue}`);
      await h.store.complete(`d-${issue}`, {kind: 'fire', issue, routine: 'run-m', outcome: OUTCOME_REJECTED, fireText: `#${issue}`});
    }
    await h.tick();
    expect(fires(h.fetch)).toHaveLength(2);
    expect(h.store.rows.filter(row => row.delivery_id?.startsWith(RETRY_DELIVERY_PREFIX)).map(row => row.detail)).toEqual(['session comment on #7 failed: 401 comment failed', 'session comment on #8 failed: 401 comment failed']);
    expect(h.notifier.sent.filter(each => each === messages(h.config).invalidToken())).toHaveLength(1);
  });

  it.each<[string, (github: FakeGithub) => Promise<unknown>]>([
    ['its run label came off', github => github.removeLabel(7, 'autonomy-run')],
    ['it was closed', github => github.close(7)],
    ['a person took it with the human label', github => github.addLabel(7, 'human')],
    ['it carries a not-ready label', github => github.addLabel(7, 'not-ready')]
  ])('does not retry an issue when %s, logs it and lists it no more', async (_case, change) => {
    const {h, id} = await refused();
    await change(h.github);
    await h.tick();
    await h.tick();
    expect(fires(h.fetch)).toHaveLength(1);
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, kind: 'skip', issue: null, outcome: OUTCOME_WITHDRAWN, detail: expect.stringMatching(/^#7: /)});
    expect(h.store.rows.find(row => row.id === id)?.alerted_at).not.toBeNull();
    expect(h.notifier.sent).toEqual([]);
  });

  it('leaves the dependency hold of the issue it withdraws a retry of', async () => {
    const issues: NonNullable<FakeGithubData['issues']> = {7: {body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels: ['M']}, 3: {open: true}};
    const h = harness({github: {issues}});
    await h.store.claim('d-1');
    await h.store.complete('d-1', {kind: 'fire', issue: 7, issueClass: 'M', routine: 'run-m', outcome: OUTCOME_REJECTED, fireText: '#7'});
    await h.store.append({kind: 'skip', issue: 7, outcome: `${HOLD_WAITING}#3`});
    await h.tick();
    expect(lastRow(h.store)?.outcome).toBe(OUTCOME_WITHDRAWN);
    expect(await h.store.heldForDependency()).toEqual([7]);
  });

  it('withdraws a refused fire whose issue changed class, and fires no other routine for it', async () => {
    const {h, id} = await refused();
    h.deps.fetch = recordingFetch(fireFixtures());
    await h.github.removeLabel(7, 'M');
    await h.github.addLabel(7, 'S');
    await h.tick();
    expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>)).toEqual([]);
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, outcome: OUTCOME_WITHDRAWN, routine: 'run-m', detail: expect.stringMatching(/^#7: .*run-s/)});
  });

  it('withdraws a refused fire whose issue lost its class', async () => {
    const {h} = await refused();
    await h.github.removeLabel(7, 'M');
    await h.tick();
    expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_WITHDRAWN, detail: '#7: no class label'});
  });

  it('alerts a token refused on the re-read even when the retry then has no target', async () => {
    let target = true;
    const failing: NonNullable<FakeGithubData['failing']> = {};
    const {h} = await refused({github: {issues: {7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}}, failing}, config: {targets: routine => (target ? {url: `https://fire.example/${routine}`, token: 't'} : null)}});
    failing.issue = 401;
    target = false;
    await h.tick();
    expect(h.notifier.sent).toContain(messages(h.config).invalidToken());
  });

  it('goes on to the next fire when one throws', async () => {
    const h = harness({config: {targets: (routine, actor) => {
      if(actor === 'bob') throw new Error('boom');
      return {url: `https://fire.example/${routine}`, token: 't'};
    }}});
    for(const [issue, actor] of [[7, 'bob'], [8, 'alice']] as const) {
      await h.store.claim(`d-${issue}`);
      await h.store.complete(`d-${issue}`, {kind: 'fire', issue, routine: 'run-m', outcome: OUTCOME_REJECTED, fireText: `#${issue}`, actor});
    }
    await h.tick();
    expect(fires(h.fetch).map(each => JSON.parse(each.body ?? '{}').text)).toEqual(['#8']);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('retryRejected: #7 failed: Error: boom'));
  });

  it('does not fire a refused fire whose retry is in flight', async () => {
    const {h, id} = await refused();
    await h.store.claim(`${RETRY_DELIVERY_PREFIX}${id}:1`);
    await h.tick();
    expect(fires(h.fetch)).toHaveLength(1);
  });

  describe('retryMandate', () => {
    /** A refused fire of the planning routine on issue 9, which carries no run label. */
    async function planning(hooks?: DispatcherHooks): Promise<{h: Harness; id: number;}> {
      const h = harness({hooks, github: {issues: {9: {body: PLAN, authorAssociation: 'OWNER', labels: ['plan']}}}});
      await h.store.claim('d-plan');
      await h.store.complete('d-plan', {kind: 'fire', issue: 9, routine: 'run-plan', outcome: OUTCOME_REJECTED, fireText: '#9 plan'});
      return {h, id: lastRow(h.store)?.id ?? 0};
    }

    it('fires a fire whose mandate the hook says stands, with no read of the issue', async () => {
      const {h, id} = await planning({retryMandate: async fire => (fire.routine === 'run-plan' ? null : undefined)});
      await h.tick();
      expect(fires(h.fetch).map(each => each.url)).toEqual(['https://fire.example/run-plan']);
      expect(h.github.calls.map(call => call.method)).not.toContain('issue');
      expect(h.store.rows.find(row => row.id === id)?.outcome).toBe(OUTCOME_RETRIED);
    });

    it('withdraws that fire against the run label without the hook, as before', async () => {
      const {h} = await planning();
      await h.tick();
      expect(fires(h.fetch)).toEqual([]);
      expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_WITHDRAWN, detail: '#9: autonomy-run taken off'});
    });

    it('withdraws a fire with the reason the hook gives, reading and firing nothing', async () => {
      const {h, id} = await refused({hooks: {retryMandate: async () => 'plan label taken off'}});
      const calls = h.github.calls.length;
      await h.tick();
      expect(fires(h.fetch)).toHaveLength(1);
      expect(h.github.calls).toHaveLength(calls);
      expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, kind: 'skip', issue: null, outcome: OUTCOME_WITHDRAWN, detail: '#7: plan label taken off'});
      expect(h.store.rows.find(row => row.id === id)?.alerted_at).not.toBeNull();
      expect(h.notifier.sent).toEqual([]);
    });

    it('leaves a fire to the core when the hook answers undefined', async () => {
      const {h} = await refused({hooks: {retryMandate: async () => undefined}});
      await h.github.removeLabel(7, 'autonomy-run');
      await h.tick();
      expect(lastRow(h.store)).toMatchObject({outcome: OUTCOME_WITHDRAWN, detail: '#7: autonomy-run taken off'});
    });
  });

  describe('an open fire', () => {
    /** Issue 7 with an open fire logged first, then a refused fire of `run-m` on it. */
    async function behindOpen(open: {issue?: number; routine?: string;} = {}): Promise<{h: Harness; id: number;}> {
      const h = harness({fires: fireFixtures(503)});
      await h.store.append({kind: 'fire', issue: open.issue ?? 7, routine: open.routine ?? 'run-m', outcome: OUTCOME_FIRED, sessionUrl: SESSION});
      expect((await h.send('issues', labeled())).status).toBe(502);
      const id = lastRow(h.store)?.id ?? 0;
      h.deps.fetch = recordingFetch(fireFixtures());
      h.notifier.sent.length = 0;
      return {h, id};
    }

    it('withdraws a retry while the same routine has an open fire on the same issue', async () => {
      const {h, id} = await behindOpen();
      await h.tick();
      expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>)).toEqual([]);
      expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, kind: 'skip', issue: null, outcome: OUTCOME_WITHDRAWN, detail: '#7: a fire of run-m is open'});
      await h.tick();
      expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>)).toEqual([]);
      expect(h.notifier.sent).toEqual([]);
    });

    it.each([['another routine', {routine: 'run-s'}], ['another issue', {issue: 8}]])('fires a retry behind an open fire of %s', async (_case, open) => {
      const {h} = await behindOpen(open);
      await h.tick();
      expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>)).toHaveLength(1);
    });

    it('counts an open fire only when it started after unclosedAfterHours before the tick', async () => {
      const young = await behindOpen();
      await young.h.tick(119);
      expect(lastRow(young.h.store)?.outcome).toBe(OUTCOME_WITHDRAWN);
      const stale = await behindOpen();
      await stale.h.tick(120);
      expect(fires(stale.h.deps.fetch as ReturnType<typeof recordingFetch>)).toHaveLength(1);
    });
  });

  describe('the refusal hooks', () => {
    it('lets onFireRefused take over a refused retry, logged retried and unalerted', async () => {
      let take = false;
      const {h, id} = await refused({hooks: {onFireRefused: async () => (take ? 'resumed at 11:00' : null)}});
      take = true;
      await h.tick();
      expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:1`, kind: 'fire', outcome: OUTCOME_RETRIED, detail: '503 {"error":"busy"} | resumed at 11:00'});
      expect(h.store.rows.find(row => row.id === id)?.outcome).toBe(OUTCOME_RETRIED);
      expect(h.notifier.sent).toEqual([]);
      await h.tick();
      expect(fires(h.fetch)).toHaveLength(2);
    });

    it('spends no attempt on a deferred retry, and counts the accepted one as the first', async () => {
      let defer = false;
      const {h, id} = await refused({config: {timings: {maxRetries: 1}}, hooks: {deferRefused: async () => defer}});
      defer = true;
      await h.tick();
      await h.tick();
      expect(h.store.rows.filter(row => row.delivery_id?.startsWith(RETRY_DELIVERY_PREFIX)).map(row => [row.delivery_id, row.outcome])).toEqual([[`${RETRY_DELIVERY_PREFIX}${id}:1`, OUTCOME_DEFERRED], [`${RETRY_DELIVERY_PREFIX}${id}:2`, OUTCOME_DEFERRED]]);
      expect(h.notifier.sent).toEqual([]);
      h.deps.fetch = recordingFetch(fireFixtures());
      await h.tick();
      expect(lastRow(h.store)).toMatchObject({delivery_id: `${RETRY_DELIVERY_PREFIX}${id}:3`, outcome: OUTCOME_FIRED});
      expect(h.notifier.sent).toEqual([messages(h.config).retryAccepted({issue: 7, routine: 'run-m', fireText: '#7'}, 1, SESSION)]);
    });

    it('gives up a deferred fire once, on the last tick of its window', async () => {
      let defer = false;
      const {h, id} = await refused({hooks: {deferRefused: async () => defer}});
      defer = true;
      await h.tick();
      await h.tick(705 - 15);
      expect(h.notifier.sent).toEqual([]);
      await h.tick();
      expect(h.notifier.sent).toEqual([messages(h.config).retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, '503 {"error":"busy"} (12h)')]);
      expect(h.store.rows.find(row => row.id === id)?.alerted_at).not.toBeNull();
      await h.tick();
      expect(h.notifier.sent).toHaveLength(1);
    });

    it('gives up a deferred fire once a tick finds it past its window, when its last tick was missed', async () => {
      let defer = false;
      const {h, id} = await refused({hooks: {deferRefused: async () => defer}});
      defer = true;
      await h.tick();
      const sent = fires(h.fetch).length;
      await h.tick(12 * 60);
      expect(fires(h.fetch)).toHaveLength(sent);
      expect(h.notifier.sent).toEqual([messages(h.config).retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, 'deferred (12h)')]);
      expect(h.store.rows.find(row => row.id === id)?.alerted_at).not.toBeNull();
      await h.tick();
      expect(h.notifier.sent).toHaveLength(1);
    });

    it('gives up a fire deferred once and then refused, on the last tick of its window, before maxRetries', async () => {
      let defer = false;
      const {h} = await refused({hooks: {deferRefused: async () => defer}});
      defer = true;
      await h.tick();
      defer = false;
      await h.tick(705);
      expect(lastRow(h.store)?.outcome).toBe(OUTCOME_REJECTED);
      expect(h.notifier.sent).toEqual([messages(h.config).retryGivenUp({issue: 7, routine: 'run-m', fireText: '#7'}, '503 {"error":"busy"} (12h)')]);
    });
  });
});

describe('scheduled: retryDeclaredCloses', () => {
  const merged = () => pull({action: 'closed', merged: true, body: 'Closes #3'});

  /** A merged pull request whose close of #3 failed, and the harness. */
  async function failedClose(failing: FakeGithubData['failing'] & object, options: {maxRetries?: number;} = {}) {
    const issues: NonNullable<FakeGithubData['issues']> = {3: {open: true}};
    const h = harness({config: {pullRequest: {closeDeclared: true}, timings: {maxRetries: options.maxRetries ?? 8}}, github: {issues, failing}});
    await h.send('pull_request', merged());
    h.notifier.sent.length = 0;
    const row = h.store.rows.find(each => each.outcome === OUTCOME_CLOSE_FAILED);
    return {h, issues, id: row?.id ?? 0};
  }

  it('writes a close failed row with its issue and ref, beside the merged row', async () => {
    const {h} = await failedClose({close: 500});
    expect(h.store.rows.map(row => [row.kind, row.issue, row.ref, row.outcome, row.detail])).toEqual([
      ['skip', null, 'pr#20', 'merged', 'failed #3: close 500 close failed'],
      ['skip', 3, 'pr#20', OUTCOME_CLOSE_FAILED, 'close 500 close failed']
    ]);
  });

  it('closes the issue on the next tick and marks the row', async () => {
    const failing: NonNullable<FakeGithubData['failing']> = {close: 500};
    const {h, id} = await failedClose(failing);
    delete failing.close;
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'close')).toHaveLength(2);
    expect(h.store.rows.find(row => row.id === id)?.outcome).toBe(OUTCOME_RETRIED);
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${CLOSE_DELIVERY_PREFIX}${id}:1`, issue: 3, ref: 'pr#20', outcome: 'closed'});
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'close')).toHaveLength(2);
  });

  it('marks an issue a person closed meanwhile, with no close', async () => {
    const failing: NonNullable<FakeGithubData['failing']> = {close: 500};
    const {h, issues, id} = await failedClose(failing);
    issues[3] = {open: false};
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'close')).toHaveLength(1);
    expect(h.store.rows.find(row => row.id === id)?.outcome).toBe(OUTCOME_RETRIED);
  });

  it('spends an attempt on a read that fails for another reason than the token, and gives up at maxRetries', async () => {
    const failing: NonNullable<FakeGithubData['failing']> = {close: 500};
    const {h} = await failedClose(failing, {maxRetries: 2});
    failing.issue = 404;
    await h.tick();
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).closeFailed(3, 20, 'issue 404 issue failed (2/2)')]);
  });

  it('alerts a close that keeps failing once at maxRetries, then lists it no more', async () => {
    const {h, id} = await failedClose({close: 500}, {maxRetries: 2});
    await h.tick();
    expect(h.notifier.sent).toEqual([]);
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).closeFailed(3, 20, 'close 500 close failed (2/2)')]);
    expect(h.store.rows.find(row => row.id === id)?.alerted_at).not.toBeNull();
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'close')).toHaveLength(3);
  });
});

describe('scheduled: labelUnblocked', () => {
  /** Issue 7 held for #3 by a run label, at a `start`. */
  async function held(start: 'person' | 'label', labels = ['autonomy-run', 'M'], failing: NonNullable<FakeGithubData['failing']> = {}) {
    const issues: NonNullable<FakeGithubData['issues']> = {7: {title: 'The thing', body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels}, 3: {open: true}};
    const h = harness({config: {start}, github: {issues, failing}});
    await h.send('issues', labeled({labels}));
    expect(await h.store.heldForDependency()).toEqual([7]);
    h.notifier.sent.length = 0;
    return {h, issues, failing};
  }

  const added = (h: Harness) => h.github.calls.filter(call => call.method === 'addLabel').map(call => call.args);

  it('at label, does nothing while the dependency is open, then puts the run label back and ends the hold', async () => {
    const {h, issues} = await held('label');
    await h.tick();
    expect(added(h)).toEqual([]);
    expect(await h.store.heldForDependency()).toEqual([7]);
    issues[3] = {open: false};
    await h.tick();
    expect(added(h)).toEqual([[7, 'autonomy-run']]);
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 7, outcome: OUTCOME_UNBLOCKED});
    expect(await h.store.heldForDependency()).toEqual([]);
    expect(h.notifier.sent).toEqual([]);
  });

  it('at person, alerts once and puts no label', async () => {
    const {h, issues} = await held('person');
    issues[3] = {open: false};
    await h.tick();
    await h.tick();
    expect(added(h)).toEqual([]);
    expect(h.notifier.sent).toEqual([messages(h.config).unblocked({issue: 7}, 'The thing', messages(h.config).personStarts)]);
  });

  it('alerts once, with no label, an issue only a person may start', async () => {
    const {h, issues} = await held('label', ['autonomy-run', 'L']);
    issues[3] = {open: false};
    await h.tick();
    await h.tick();
    expect(added(h)).toEqual([]);
    expect(h.notifier.sent).toEqual([messages(h.config).unblocked({issue: 7}, 'The thing', 'class L takes autonomy-run only from a person')]);
  });

  it('ends the hold of a number that is a pull request, with no alert', async () => {
    const h = harness({config: {start: 'label'}, github: {issues: {9: {pull: true, labels: ['M']}}}});
    await h.store.append({kind: 'skip', issue: 9, outcome: `${HOLD_WAITING}#3`});
    await h.tick();
    expect(await h.store.heldForDependency()).toEqual([]);
    expect(lastRow(h.store)).toMatchObject({issue: 9, outcome: 'a pull request'});
    expect(h.notifier.sent).toEqual([]);
  });

  it('ends the hold of an issue closed meanwhile, with no alert', async () => {
    const {h} = await held('label');
    await h.github.close(7);
    await h.tick();
    expect(await h.store.heldForDependency()).toEqual([]);
    expect(added(h)).toEqual([]);
    expect(h.notifier.sent).toEqual([]);
  });

  it('keeps the hold when the label cannot be put, and puts it on the next tick', async () => {
    const {h, issues, failing} = await held('label');
    issues[3] = {open: false};
    failing.addLabel = 500;
    await h.tick();
    expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: null, ref: 'unblock:#7', outcome: OUTCOME_UNBLOCK_FAILED});
    expect(await h.store.heldForDependency()).toEqual([7]);
    delete failing.addLabel;
    await h.tick();
    expect(added(h)).toEqual([[7, 'autonomy-run'], [7, 'autonomy-run']]);
    expect(await h.store.heldForDependency()).toEqual([]);
  });
});

describe('scheduled: a hold whose label removal failed', () => {
  /** Issue 7 held for #3 with the run label left on, its dependency closed since. */
  async function stuck(start: 'person' | 'label' = 'label', labels = ['autonomy-run', 'M']) {
    const issues: NonNullable<FakeGithubData['issues']> = {7: {title: 'The thing', body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels}, 3: {open: true}};
    const failing: NonNullable<FakeGithubData['failing']> = {removeLabel: 500};
    const h = harness({config: {start}, github: {issues, failing}});
    await h.send('issues', labeled({labels}));
    expect(await h.store.heldForDependency()).toEqual([7]);
    delete failing.removeLabel;
    issues[3] = {open: false};
    h.notifier.sent.length = 0;
    h.github.calls.length = 0;
    return {h, issues, failing};
  }

  const writes = (h: Harness) => h.github.calls.filter(call => call.method === 'removeLabel' || call.method === 'addLabel').map(call => call.method);

  it('takes the run label off and puts it back, whose delivery fires', async () => {
    const {h} = await stuck();
    await h.tick();
    expect(writes(h)).toEqual(['removeLabel', 'addLabel']);
    // The claim's row, written before the release's own row.
    expect(h.store.rows.filter(row => row.issue === 7).at(-1)).toMatchObject({kind: 'skip', outcome: OUTCOME_UNBLOCKED});
    expect(await h.store.heldForDependency()).toEqual([]);
    expect(await (await h.send('issues', labeled())).text()).toBe('fired run-m');
  });

  it.each<[string, 'person' | 'label', string[], string]>([
    ['at start = person', 'person', ['autonomy-run', 'M'], 'a person starts each run'],
    ['for a class only a person starts', 'label', ['autonomy-run', 'L'], 'class L takes autonomy-run only from a person']
  ])('takes it off %s, alerts and puts nothing', async (_name, start, labels, reason) => {
    const {h} = await stuck(start, labels);
    await h.tick();
    await h.tick();
    expect(writes(h)).toEqual(['removeLabel']);
    const text = start === 'person' ? messages(h.config).personStarts : reason;
    expect(h.notifier.sent).toEqual([messages(h.config).unblocked({issue: 7}, 'The thing', text)]);
    expect(await h.store.heldForDependency()).toEqual([]);
  });

  it('counts a 404 taking it off as off', async () => {
    const {h, failing} = await stuck();
    failing.removeLabel = 404;
    await h.tick();
    expect(writes(h)).toEqual(['removeLabel', 'addLabel']);
    expect(await h.store.heldForDependency()).toEqual([]);
  });

  it('alerts a removal that fails once a day, and tries it again on every tick', async () => {
    const {h, failing} = await stuck();
    failing.removeLabel = 500;
    await h.tick();
    await h.tick();
    expect(writes(h)).toEqual(['removeLabel', 'removeLabel']);
    expect(h.notifier.sent).toEqual([messages(h.config).releaseFailed({issue: 7}, 'removeLabel 500 removeLabel failed')]);
    expect(h.store.rows.filter(row => row.outcome === OUTCOME_UNBLOCK_FAILED)).toHaveLength(2);
    delete failing.removeLabel;
    await h.tick();
    expect(await h.store.heldForDependency()).toEqual([]);
  });

  it('alerts a put-back that fails, and puts it on the next tick', async () => {
    const {h, failing} = await stuck();
    failing.addLabel = 500;
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).releaseFailed({issue: 7}, 'addLabel 500 addLabel failed')]);
    delete failing.addLabel;
    await h.tick();
    expect(writes(h)).toEqual(['removeLabel', 'addLabel', 'addLabel']);
    expect(await h.store.heldForDependency()).toEqual([]);
  });

  it('alerts a put-back that keeps failing again on the next day, with the label already off', async () => {
    const {h, failing} = await stuck();
    failing.addLabel = 500;
    await h.tick();
    await h.tick();
    await h.tick(24 * 60);
    const alert = messages(h.config).releaseFailed({issue: 7}, 'addLabel 500 addLabel failed');
    expect(h.notifier.sent).toEqual([alert, alert]);
  });

  it('releases nothing while the dependency is open', async () => {
    const {h, issues} = await stuck();
    issues[3] = {open: true};
    await h.tick();
    expect(writes(h)).toEqual([]);
  });

  it('releases nothing of an issue assigned meanwhile', async () => {
    const {h, issues} = await stuck();
    issues[7] = {...issues[7], assigned: true};
    await h.tick();
    expect(writes(h)).toEqual([]);
  });

  it('leaves a run label put on an issue whose hold took it off', async () => {
    const issues: NonNullable<FakeGithubData['issues']> = {7: {body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}, 3: {open: true}};
    const h = harness({config: {start: 'label'}, github: {issues}});
    await h.send('issues', labeled());
    await h.github.addLabel(7, 'autonomy-run');
    issues[3] = {open: false};
    h.github.calls.length = 0;
    await h.tick();
    expect(writes(h)).toEqual([]);
  });
});

describe('a withdrawn wait', () => {
  /** Issue 7 held for #3 by a run label, which the hold took off unless `kept`. */
  async function held(kept: boolean, start: 'person' | 'label' = 'label') {
    const issues: NonNullable<FakeGithubData['issues']> = {7: {body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}, 3: {open: true}};
    const failing: NonNullable<FakeGithubData['failing']> = kept ? {removeLabel: 500} : {};
    const h = harness({config: {start}, github: {issues, failing}});
    await h.send('issues', labeled());
    expect(await h.store.heldForDependency()).toEqual([7]);
    delete failing.removeLabel;
    h.notifier.sent.length = 0;
    h.github.calls.length = 0;
    return {h, issues, failing};
  }

  const removal = (sender = 'alice') => labeled({action: 'unlabeled', labels: ['M'], sender});
  const withdrawals = (h: Harness) => h.store.rows.filter(row => row.outcome === OUTCOME_WAIT_WITHDRAWN);
  const added = (h: Harness) => h.github.calls.filter(call => call.method === 'addLabel');

  it.each(['alice', 'token-owner'])('is written when %s takes off a run label the hold could not, and nothing resumes it', async (sender) => {
    const {h, issues} = await held(true);
    expect(await (await h.send('issues', removal(sender))).text()).toBe(`skipped: ${OUTCOME_WAIT_WITHDRAWN}`);
    expect(withdrawals(h)).toMatchObject([{kind: 'skip', issue: 7, actor: sender}]);
    expect(h.notifier.sent).toEqual([messages(h.config).waitWithdrawn({issue: 7})]);
    issues[3] = {open: false};
    await h.tick();
    expect(added(h)).toEqual([]);
    expect(fires(h.fetch)).toHaveLength(0);
    expect(await h.store.heldForDependency()).toEqual([]);
  });

  it('is written once for a redelivered removal', async () => {
    const {h} = await held(true);
    await h.send('issues', removal(), 'd-removal');
    await h.send('issues', removal(), 'd-removal');
    expect(withdrawals(h)).toHaveLength(1);
  });

  it('is not written by the removal of a hold that took the label off', async () => {
    const {h} = await held(false);
    const rows = h.store.rows.length;
    expect((await h.send('issues', removal('token-owner'))).status).toBe(204);
    expect(h.store.rows).toHaveLength(rows);
    expect(await h.store.heldForDependency()).toEqual([7]);
  });

  it('is not written by the removal of the release, delivered while it runs', async () => {
    const {h, issues} = await held(true);
    issues[3] = {open: false};
    const remove = h.github.removeLabel.bind(h.github);
    const answered: number[] = [];
    h.github.removeLabel = async (issue, label) => {
      const result = await remove(issue, label);
      answered.push((await h.send('issues', removal('token-owner'))).status);
      return result;
    };
    await h.tick();
    expect(answered).toEqual([204]);
    expect(withdrawals(h)).toEqual([]);
    expect(added(h)).toHaveLength(1);
  });

  it('is not written by the removal of a release whose put-back failed', async () => {
    const {h, issues, failing} = await held(true);
    issues[3] = {open: false};
    failing.addLabel = 500;
    await h.tick();
    expect((await h.send('issues', removal('token-owner'))).status).toBe(204);
    expect(await h.store.heldForDependency()).toEqual([7]);
  });

  it('is written by a removal after a release that could not take the label off', async () => {
    const {h, issues, failing} = await held(true);
    issues[3] = {open: false};
    failing.removeLabel = 500;
    await h.tick();
    await h.send('issues', removal());
    expect(withdrawals(h)).toHaveLength(1);
  });

  it('leaves the label on when the release cannot log what it takes off', async () => {
    const {h, issues} = await held(true);
    issues[3] = {open: false};
    const append = h.store.append.bind(h.store);
    h.store.append = async (event) => {
      if(event.outcome === OUTCOME_RELEASING) throw new Error('D1 down');
      await append(event);
    };
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'removeLabel' || call.method === 'addLabel')).toEqual([]);
    expect(h.store.rows).toContainEqual(expect.objectContaining({outcome: OUTCOME_UNBLOCK_FAILED, detail: 'releasing not logged: Error: D1 down'}));
    await h.tick();
    expect(h.notifier.sent.filter(text => text === messages(h.config).releaseFailed({issue: 7}, 'releasing not logged: Error: D1 down'))).toHaveLength(1);
  });

  it.each<[string, boolean, 'person' | 'label']>([
    ['puts no label back', false, 'label'],
    ['puts no kept label back', true, 'label'],
    ['alerts no unblocking', false, 'person']
  ])('%s of a wait withdrawn while the pass reads it', async (_name, kept, start) => {
    const {h, issues} = await held(kept, start);
    issues[3] = {open: false};
    const comments = h.github.comments.bind(h.github);
    h.github.comments = async (issue) => {
      await h.send('issue_comment', comment(TRELLIS_STOP_MARK));
      return comments(issue);
    };
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'removeLabel' || call.method === 'addLabel')).toEqual([]);
    expect(h.notifier.sent).toEqual([messages(h.config).waitWithdrawn({issue: 7})]);
    expect(h.store.rows.filter(row => row.outcome === OUTCOME_UNBLOCKED)).toEqual([]);
    expect(withdrawals(h)).toHaveLength(1);
    expect(h.store.rows).toContainEqual(expect.objectContaining({ref: releaseRef(7), outcome: OUTCOME_WAIT_ENDED}));
  });

  it('puts no label back of a wait withdrawn while the release takes the label off', async () => {
    const {h, issues} = await held(true);
    issues[3] = {open: false};
    const remove = h.github.removeLabel.bind(h.github);
    h.github.removeLabel = async (issue, label) => {
      await h.send('issue_comment', comment(TRELLIS_STOP_MARK));
      return remove(issue, label);
    };
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'removeLabel')).toHaveLength(1);
    expect(added(h)).toEqual([]);
    expect(h.store.rows).toContainEqual(expect.objectContaining({ref: releaseRef(7), outcome: OUTCOME_WAIT_ENDED}));
  });

  it('says the wait still stands when its row cannot be written', async () => {
    const {h} = await held(false);
    const complete = h.store.complete.bind(h.store);
    h.store.complete = async (delivery, event) => {
      if(event.outcome === OUTCOME_WAIT_WITHDRAWN) throw new Error('D1 down');
      await complete(delivery, event);
    };
    expect(await (await h.send('issue_comment', comment(TRELLIS_STOP_MARK))).text()).toBe('wait withdrawal not recorded');
    expect(h.notifier.sent).toEqual([
      messages(h.config).logFailed({issue: 7}, undefined, OUTCOME_WAIT_WITHDRAWN, 'Error: D1 down'),
      messages(h.config).waitNotWithdrawn({issue: 7})
    ]);
    expect(await h.store.heldForDependency()).toEqual([7]);
    h.store.complete = complete;
    await h.send('issue_comment', comment(TRELLIS_STOP_MARK));
    expect(await h.store.heldForDependency()).toEqual([]);
  });

  it('is in the log before its alert is sent, and keeps the failure of the alert', async () => {
    const {h} = await held(false);
    const listed: number[][] = [];
    h.notifier.send = async () => {
      listed.push(await h.store.heldForDependency());
      return {ok: false, error: 'down'};
    };
    await h.send('issue_comment', comment(TRELLIS_STOP_MARK));
    expect(listed).toEqual([[]]);
    expect(withdrawals(h)).toMatchObject([{issue: 7, detail: 'alert failed: down'}]);
  });

  it('is written by a trusted stop mark, with the lines after it', async () => {
    const {h, issues} = await held(false);
    await h.send('issue_comment', comment(`${TRELLIS_STOP_MARK}\nNot needed any more.`));
    expect(withdrawals(h)).toMatchObject([{issue: 7, actor: 'alice', detail: 'Not needed any more.'}]);
    issues[3] = {open: false};
    await h.tick();
    expect(added(h)).toEqual([]);
  });

  it('is not written by an untrusted stop mark', async () => {
    const {h} = await held(false);
    expect((await h.send('issue_comment', comment(TRELLIS_STOP_MARK, 'NONE'))).status).toBe(204);
    expect(withdrawals(h)).toEqual([]);
  });

  it.each<[string, string, unknown]>([
    ['the run label taken off', 'issues', labeled({action: 'unlabeled', labels: ['M']})],
    ['a stop mark', 'issue_comment', comment(TRELLIS_STOP_MARK)]
  ])('leaves %s on an open fire as the close it is', async (_name, event, payload) => {
    const h = await started();
    await h.store.append({kind: 'skip', issue: 7, outcome: `${HOLD_WAITING}#3`, detail: 'removeLabel 500 busy'});
    expect(await (await h.send(event, payload)).text()).toBe('closed run-m');
    expect(withdrawals(h)).toEqual([]);
  });
});

describe('scheduled: the invalid token', () => {
  it('is alerted once a day, however many passes and ticks meet it', async () => {
    const issues: NonNullable<FakeGithubData['issues']> = {7: {body: `Depends on: #3\n\n${PLAN}`, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}, 3: {open: true}};
    const failing: NonNullable<FakeGithubData['failing']> = {};
    const h = harness({config: {pullRequest: {closeDeclared: true}}, github: {issues, failing}});
    await h.send('issues', labeled());
    failing.close = 500;
    await h.send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #3'}));
    h.notifier.sent.length = 0;
    failing.issue = 401;
    await h.tick();
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).invalidToken()]);
    expect(h.store.rows.filter(row => row.delivery_id?.startsWith(INVALID_TOKEN_DELIVERY_PREFIX)).map(row => row.delivery_id)).toEqual(['invalid-token:2026-12-07']);
    expect(h.store.rows.filter(row => row.delivery_id?.startsWith(CLOSE_DELIVERY_PREFIX))).toEqual([]);
    await h.tick(24 * 60);
    expect(h.notifier.sent).toHaveLength(2);
  });
});

describe('scheduled: no token', () => {
  it('leaves the GitHub passes and runs the others', async () => {
    const h = harness({env: {...ENV, GITHUB_TOKEN: ''}, noGithub: true});
    await h.store.claim('d-1');
    await h.store.complete('d-1', {kind: 'fire', issue: 7, routine: 'run-m', outcome: OUTCOME_REJECTED, fireText: '#7', actor: 'alice'});
    await h.store.append({kind: 'skip', issue: 8, outcome: `${HOLD_WAITING}#3`});
    h.deps.fetch = recordingFetch(fireFixtures());
    await h.tick();
    expect(fires(h.deps.fetch as ReturnType<typeof recordingFetch>)).toHaveLength(1);
    expect(errors.mock.calls.filter((call: unknown[]) => String(call[0]).includes('no github token'))).toHaveLength(1);
  });
});

describe('the client', () => {
  it('reaches no merge and no GraphQL in any delivery or route', async () => {
    const issue = {number: 7, title: 't', body: `Depends on: #3\n\n${PLAN}`, state: 'open', labels: [{name: 'autonomy-run'}, {name: 'M'}], assignees: [], user: {login: 'alice'}, author_association: 'OWNER'};
    const fetch = recordingFetch([
      ...fireFixtures(),
      {method: 'GET', path: '/repos/owner/repo/issues/7', body: issue},
      {method: 'GET', path: '/repos/owner/repo/issues/8', body: {...issue, number: 8, body: PLAN}},
      {method: 'GET', path: '/repos/owner/repo/issues/3', body: {...issue, number: 3, state: 'open'}},
      {method: 'GET', path: '/repos/owner/repo/issues/9', body: {...issue, number: 9, body: PLAN, labels: [{name: 'M'}]}},
      {method: 'GET', path: /^\/repos\/owner\/repo\/issues\/\d+\/comments$/, body: []},
      {method: 'POST', path: /\/comments$/, status: 201, body: {}},
      {method: 'POST', path: /\/labels$/, body: []},
      {method: 'DELETE', path: /\/labels\//, body: []},
      {method: 'PATCH', path: /^\/repos\/owner\/repo\/issues\/\d+$/, body: {...issue, state: 'closed'}}
    ]);
    const config = configOf({start: 'label', sessionComment: true, pullRequest: {closeDeclared: true, closeOn: {opened: true, label: 'ready'}}});
    const dispatcher = createDispatcher(config, {notifier: recordingNotifier()});
    const deps: Deps = {store: new MemoryEventStore(), fetch, now: () => new Date()};
    const send = async (event: string, payload: unknown) => dispatcher.fetch(await signedWebhook({secret: SECRET, event, delivery: `x-${++deliveries}`, payload}), ENV, deps);
    const post = async (path: string, body: unknown) => dispatcher.fetch(new Request(`https://dispatcher.example${path}`, {method: 'POST', headers: {Authorization: `Bearer ${FINISH}`}, body: JSON.stringify(body)}), ENV, deps);
    await send('ping', {});
    await send('issues', labeled());
    await send('issues', labeled({issue: 8}));
    await send('issue_comment', comment('<!-- trellis:stopped -->\nstop', 'MEMBER', 8));
    await send('issues', labeled({issue: 8}));
    await send('issues', labeled({action: 'unlabeled', labels: ['M'], issue: 8}));
    await send('pull_request', pull({action: 'opened', branch: '8-x'}));
    await send('pull_request', pull({action: 'labeled', label: 'ready', branch: '8-x'}));
    await send('pull_request', pull({action: 'closed', merged: true, body: 'Closes #3'}));
    await send('workflow_job', {});
    await post('/runs/finish', {issue: 8, routine: 'run-m', outcome: 'pr'});
    await post('/runs/waiting', {issue: 8, type: 'permission_prompt', message: 'x'});
    await deps.store.claim('x-refused');
    await deps.store.complete('x-refused', {kind: 'fire', issue: 8, routine: 'run-m', outcome: OUTCOME_REJECTED, fireText: '#8'});
    await deps.store.append({kind: 'skip', issue: 3, ref: 'pr#20', outcome: OUTCOME_CLOSE_FAILED});
    await deps.store.append({kind: 'skip', issue: 9, outcome: `${HOLD_WAITING}#4`});
    await dispatcher.scheduled(ENV, deps, new Date(Date.now() + 3 * 60 * MINUTE_MS));
    expect(fetch.requests.filter(each => each.method === 'POST' && /\/issues\/9\/labels$/.test(each.url))).toHaveLength(1);
    expect(fetch.requests.filter(each => each.method === 'PATCH' && each.url.endsWith('/issues/3')).length).toBeGreaterThan(1);
    const github = fetch.requests.filter(each => each.url.startsWith('https://api.github.com/'));
    expect(github.map(each => each.method)).toEqual(expect.arrayContaining(['GET', 'POST', 'DELETE', 'PATCH']));
    expect(fetch.requests.filter(each => /\/merge|\/graphql/.test(new URL(each.url).pathname))).toEqual([]);
  });
});

describe('the context', () => {
  it('builds a real client from the token when deps give none, and none without it', async () => {
    const seen: (Ctx['github'])[] = [];
    const hooks: DispatcherHooks = {route: async (_request, _url, ctx) => {
      seen.push(ctx.github);
      return new Response('ok');
    }};
    const config = configOf();
    const deps: Deps = {store: new MemoryEventStore(), fetch: recordingFetch(), now: () => new Date()};
    await createDispatcher(config, {hooks}).fetch(new Request('https://dispatcher.example/x'), ENV, deps);
    await createDispatcher(config, {hooks}).fetch(new Request('https://dispatcher.example/x'), {}, deps);
    expect(seen[0]).not.toBeNull();
    expect(seen[1]).toBeNull();
  });
});

describe('issueEvent', () => {
  /** An `issues` delivery that opened issue 9. */
  const opened = {action: 'opened', sender: {login: 'alice'}, issue: {number: 9, state: 'open', labels: [], user: {login: 'alice'}, author_association: 'OWNER'}};

  /** A hook that answers the event it saw. */
  const answering = () => vi.fn(async (delivery: GithubDelivery) => new Response(`hook ${delivery.event}`));

  it('sees, after the core, each issue delivery the core does not act on, with its delivery', async () => {
    const issueEvent = answering();
    const h = harness({hooks: {issueEvent}});
    expect(await (await h.send('issues', labeled({label: 'plan'}), 'd-label')).text()).toBe('hook issues');
    expect(await (await h.send('issues', opened, 'd-opened')).text()).toBe('hook issues');
    expect(await (await h.send('issue_comment', comment('a thought'), 'd-comment')).text()).toBe('hook issue_comment');
    expect(await (await h.send('issue_comment', comment(`${TRELLIS_STOP_MARK}\nstop`, 'NONE'), 'd-outsider')).text()).toBe('hook issue_comment');
    expect(await (await h.send('issue_comment', comment(TRELLIS_STOP_MARK), 'd-nothing-open')).text()).toBe('hook issue_comment');
    expect(issueEvent.mock.calls.map(([delivery]) => delivery.id)).toEqual(['d-label', 'd-opened', 'd-comment', 'd-outsider', 'd-nothing-open']);
    expect(issueEvent).toHaveBeenCalledWith({event: 'issues', id: 'd-opened', payload: opened}, expect.objectContaining({config: expect.anything()}));
    expect(h.store.rows).toEqual([]);
  });

  it('never sees a delivery the core claimed, won or found taken', async () => {
    const issueEvent = answering();
    const h = harness({hooks: {issueEvent}});
    expect(await (await h.send('issues', labeled(), 'd-run')).text()).toBe('fired run-m');
    expect(await (await h.send('issues', labeled(), 'd-run')).text()).toBe('duplicate delivery');
    expect(await (await h.send('issue_comment', comment(TRELLIS_STOP_MARK), 'd-stop')).text()).toBe('closed run-m');
    expect(issueEvent).not.toHaveBeenCalled();
  });

  it('sees a stop mark redelivered once its fire is closed, whose id its own claim finds taken', async () => {
    const claims: boolean[] = [];
    const issueEvent = vi.fn(async (delivery: GithubDelivery, ctx: Ctx) => {
      claims.push(await ctx.deps.store.claim(delivery.id));
      return null;
    });
    const h = await started({hooks: {issueEvent}});
    expect(await (await h.send('issue_comment', comment(TRELLIS_STOP_MARK), 'd-stop')).text()).toBe('closed run-m');
    expect((await h.send('issue_comment', comment(TRELLIS_STOP_MARK), 'd-stop')).status).toBe(204);
    expect(claims).toEqual([false]);
  });

  it('writes once across a redelivery when it claims the delivery first', async () => {
    const issueEvent = vi.fn(async (delivery: GithubDelivery, ctx: Ctx) => {
      if(!await ctx.deps.store.claim(delivery.id)) return new Response('duplicate');
      await ctx.deps.store.complete(delivery.id, {kind: 'skip', ref: 'plan', outcome: 'planned'});
      return new Response('planned');
    });
    const h = harness({hooks: {issueEvent}});
    expect(await (await h.send('issues', labeled({label: 'plan'}), 'd-plan')).text()).toBe('planned');
    expect(await (await h.send('issues', labeled({label: 'plan'}), 'd-plan')).text()).toBe('duplicate');
    expect(h.store.rows.map(row => [row.delivery_id, row.outcome])).toEqual([['d-plan', 'planned']]);
  });

  it('answers 204 without the hook, or when the hook answers null, as before', async () => {
    for(const hooks of [{}, {issueEvent: async () => null}]) {
      const h = harness({hooks});
      expect((await h.send('issues', labeled({label: 'plan'}))).status).toBe(204);
      expect((await h.send('issues', opened)).status).toBe(204);
      expect((await h.send('issue_comment', comment('a thought'))).status).toBe(204);
      expect((await h.send('issue_comment', comment(TRELLIS_STOP_MARK))).status).toBe(204);
    }
  });
});

describe('scheduled: mergeReady', () => {
  const MERGE: NonNullable<DispatcherConfigInput['merge']> = {base: 'main', classes: {S: true, M: /^Verdict: satisfied$/m}, checks: ['test']};
  const GREEN = {total: 1, runs: [{name: 'test', status: 'completed', conclusion: 'success'}]};
  const READY = {number: 20, title: 'feat: x', branch: '7-thing', headSha: 'abc', base: 'main', sameRepository: true};
  const ISSUE_S = {body: PLAN, authorAssociation: 'OWNER', labels: ['S']};

  /** A harness that merges, with the data and hooks given over a ready S. */
  function merging(options: {github?: FakeGithubData; hooks?: DispatcherHooks; merge?: DispatcherHooks['merge'];} = {}): Harness & {merge: ReturnType<typeof vi.fn>;} {
    const merge = vi.fn(options.merge ?? (async () => ({ok: true as const})));
    const h = harness({
      config: {merge: MERGE},
      github: {issues: {7: ISSUE_S}, pullRequests: [READY], checkRuns: {abc: GREEN}, ...options.github},
      hooks: {merge, ...options.hooks}
    });
    return Object.assign(h, {merge});
  }

  const mergeRows = (h: Harness) => h.store.rows.filter(row => row.delivery_id?.startsWith('merge:'));

  it('reads no pull request and writes no row without merge in the configuration', async () => {
    const merge = vi.fn();
    const h = harness({github: {pullRequests: [READY], checkRuns: {abc: GREEN}}, hooks: {merge}});
    await h.tick();
    expect(h.github.calls.map(each => each.method)).not.toContain('openPullRequests');
    expect(merge).not.toHaveBeenCalled();
    expect(h.store.rows).toEqual([]);
  });

  it('refuses a merge in the configuration without the hook that makes it', () => {
    expect(() => createDispatcher(configOf({merge: MERGE}))).toThrow('merge');
  });

  it('merges a ready pull request through the hook, at its head, logs it under its head and alerts once', async () => {
    const h = merging();
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    const [candidate] = h.merge.mock.calls[0] as [MergeCandidate, Ctx];
    expect(candidate.pull).toMatchObject({number: 20, headSha: 'abc'});
    expect(candidate.thread.issue.number).toBe(7);
    expect(candidate.checks).toBe('success');
    expect(candidate.issueClass).toBe('S');
    expect(mergeRows(h)).toEqual([expect.objectContaining({delivery_id: 'merge:20:abc', kind: 'skip', issue: null, ref: 'pr#20', outcome: OUTCOME_AUTO_MERGED, detail: '#7'})]);
    expect(h.notifier.sent).toEqual([messages(h.config).autoMerged(20, 7, 'feat: x')]);
    const reads = h.github.calls.length;
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(h.github.calls.slice(reads).map(each => each.method)).toEqual(['openPullRequests']);
    expect(h.notifier.sent).toHaveLength(1);
  });

  it('logs a merge the hook could not make, and alerts it once', async () => {
    const h = merging({merge: async () => ({ok: false, reason: '405 not mergeable'})});
    await h.tick();
    await h.tick();
    expect(mergeRows(h)).toEqual([expect.objectContaining({ref: 'pr#20', outcome: OUTCOME_MERGE_FAILED, detail: '#7: 405 not mergeable'})]);
    expect(h.notifier.sent).toEqual([messages(h.config).mergeFailed(20, 7, 'feat: x', '405 not mergeable')]);
  });

  it('logs a hook that throws as a merge that failed', async () => {
    const h = merging({merge: async () => {
      throw new Error('boom');
    }});
    await h.tick();
    expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_MERGE_FAILED, detail: '#7: Error: boom'})]);
    expect(h.notifier.sent).toHaveLength(1);
  });

  it('keeps the alert\'s failure on the row', async () => {
    const h = merging();
    h.notifier.result = {ok: false, error: 'chat down'};
    await h.tick();
    expect(mergeRows(h)[0]?.detail).toBe('#7 | alert failed: chat down');
  });

  it('leaves a pull request a veto stops to a person, with no row', async () => {
    const mergeVeto = vi.fn(async () => 'touches money');
    const h = merging({hooks: {mergeVeto}});
    await h.tick();
    expect(mergeVeto).toHaveBeenCalledTimes(1);
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.store.rows).toEqual([]);
  });

  it('passes over a pull request whose veto throws, logs it, and merges the next', async () => {
    const mergeVeto = vi.fn(async (candidate: MergeCandidate) => {
      if(candidate.pull.number === 20) throw new Error('veto down');
      return null;
    });
    const h = merging({hooks: {mergeVeto}, github: {
      issues: {7: ISSUE_S, 8: ISSUE_S},
      pullRequests: [READY, {...READY, number: 21, branch: '8-other', headSha: 'def'}],
      checkRuns: {abc: GREEN, def: GREEN}
    }});
    await h.tick();
    expect(h.merge.mock.calls.map(([candidate]) => (candidate as MergeCandidate).pull.number)).toEqual([21]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('mergeVeto of pr #20 threw: Error: veto down'));
  });

  it('merges nothing for an issue held for a dependency', async () => {
    const h = merging({github: {issues: {7: {...ISSUE_S, body: `Depends on: #3\n\n${PLAN}`}, 3: {title: 'dependency'}}}});
    await h.store.append({kind: 'skip', issue: 7, outcome: `${HOLD_WAITING}#3`});
    await h.tick();
    expect(h.merge).not.toHaveBeenCalled();
  });

  it('looks up at most MERGE_LOOKUPS heads in the log a tick', async () => {
    const pullRequests = Array.from({length: MERGE_LOOKUPS + 10}, (_, at) => ({...READY, number: 30 + at, branch: `${40 + at}-x`, headSha: `s${at}`}));
    const h = merging({github: {pullRequests}});
    const lookups = vi.spyOn(h.store, 'outcomeOf').mockResolvedValue({outcome: OUTCOME_MERGE_FAILED, createdAt: ''});
    await h.tick();
    expect(lookups.mock.calls.filter(([id]) => id.startsWith('merge:'))).toHaveLength(MERGE_LOOKUPS);
  });

  it('alerts when the pull request left unread was tried too: it is not read either', async () => {
    const tried = Array.from({length: MERGE_LOOKUPS + 1}, (_, at) => ({...READY, number: 30 + at, branch: `${40 + at}-x`, headSha: `s${at}`}));
    const h = merging({github: {pullRequests: tried}});
    for(const pull of tried) await h.store.complete(`merge:${pull.number}:${pull.headSha}`, {kind: 'skip', ref: `pr#${pull.number}`, outcome: OUTCOME_MERGE_FAILED});
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).mergeLookupsFull(MERGE_LOOKUPS)]);
  });

  it('alerts once a day when heads already tried fill the lookups and leave a pull request unread', async () => {
    const tried = Array.from({length: MERGE_LOOKUPS}, (_, at) => ({...READY, number: 30 + at, branch: `${40 + at}-x`, headSha: `s${at}`}));
    const h = merging({github: {pullRequests: [...tried, {...READY, number: 90}]}});
    for(const pull of tried) await h.store.complete(`merge:${pull.number}:${pull.headSha}`, {kind: 'skip', ref: `pr#${pull.number}`, outcome: OUTCOME_MERGE_FAILED});
    await h.tick();
    await h.tick();
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.notifier.sent).toEqual([messages(h.config).mergeLookupsFull(MERGE_LOOKUPS)]);
  });

 it('says nothing when the heads already tried are all there is', async () => {
    const tried = Array.from({length: MERGE_LOOKUPS}, (_, at) => ({...READY, number: 30 + at, branch: `${40 + at}-x`, headSha: `s${at}`}));
    const h = merging({github: {pullRequests: tried}});
    for(const pull of tried) await h.store.complete(`merge:${pull.number}:${pull.headSha}`, {kind: 'skip', ref: `pr#${pull.number}`, outcome: OUTCOME_MERGE_FAILED});
    await h.tick();
    expect(h.notifier.sent).toEqual([]);
  });

  it.each<[string, FakeGithubData]>([
    ['a draft', {pullRequests: [{...READY, draft: true}]}],
    ['a pull request labelled for a person', {pullRequests: [{...READY, labels: ['human']}]}],
    ['a body that closes another issue', {pullRequests: [{...READY, body: 'Closes #9'}]}],
    ['an issue stopped', {comments: {7: [{body: TRELLIS_STOP_MARK, author: 'alice', authorAssociation: 'MEMBER', createdAt: ''}]}}],
    ['a branch of a fork', {pullRequests: [{...READY, sameRepository: false}]}],
    ['another base', {pullRequests: [{...READY, base: 'develop'}]}],
    ['red checks', {checkRuns: {abc: {total: 1, runs: [{name: 'test', status: 'completed', conclusion: 'failure'}]}}}],
    ['pending checks', {checkRuns: {abc: {total: 1, runs: [{name: 'test', status: 'in_progress', conclusion: ''}]}}}],
    ['no checks', {checkRuns: {}}],
    ['an M without its mark', {issues: {7: {...ISSUE_S, labels: ['M']}}}],
    ['a gate an amendment adds', {comments: {7: [{body: '## Amendment (2026-12-01)\n\nGates: deploy', author: 'alice', authorAssociation: 'MEMBER', createdAt: ''}]}}],
    ['an issue closed', {issues: {7: {...ISSUE_S, open: false}}}],
    ['an L', {issues: {7: {...ISSUE_S, labels: ['L']}}}]
  ])('merges nothing for %s', async (_name, github) => {
    const h = merging({github});
    await h.tick();
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.store.rows).toEqual([]);
  });

  it('merges an M whose body carries its mark', async () => {
    const h = merging({github: {issues: {7: {...ISSUE_S, labels: ['M']}}, pullRequests: [{...READY, body: 'Review\nVerdict: satisfied'}]}});
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
  });

  it('merges one pull request per tick, the oldest first', async () => {
    const h = merging({github: {
      issues: {7: ISSUE_S, 8: ISSUE_S},
      pullRequests: [READY, {...READY, number: 21, branch: '8-other', headSha: 'def'}],
      checkRuns: {abc: GREEN, def: GREEN}
    }});
    await h.tick();
    expect(h.merge.mock.calls.map(([candidate]) => (candidate as MergeCandidate).pull.number)).toEqual([20]);
    await h.tick();
    expect(h.merge.mock.calls.map(([candidate]) => (candidate as MergeCandidate).pull.number)).toEqual([20, 21]);
  });

  it('reads at most MERGE_CANDIDATES pull requests a tick', async () => {
    const pullRequests = Array.from({length: MERGE_CANDIDATES + 2}, (_, at) => ({...READY, number: 30 + at, branch: `${40 + at}-x`, headSha: `s${at}`}));
    const h = merging({github: {pullRequests, checkRuns: {}}});
    await h.tick();
    expect(h.github.calls.filter(each => each.method === 'checkRuns')).toHaveLength(MERGE_CANDIDATES);
  });

  it('alerts a token refused for the listing, and reads nothing more', async () => {
    const h = merging({github: {failing: {openPullRequests: 401}}});
    await h.tick();
    expect(h.github.calls.map(each => each.method)).not.toContain('checkRuns');
    expect(h.notifier.sent).toEqual([messages(h.config).invalidToken()]);
  });

  it('alerts a refused token once a day, and merges nothing', async () => {
    const h = merging({github: {failing: {checkRuns: 403}}});
    await h.tick();
    await h.tick();
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.notifier.sent).toEqual([messages(h.config).invalidToken()]);
  });

  it('does nothing with no token, and says why', async () => {
    const merge = vi.fn();
    const h = harness({config: {merge: MERGE}, hooks: {merge}, noGithub: true, env: {GITHUB_WEBHOOK_SECRET: SECRET}});
    await h.tick();
    expect(merge).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('mergeReady: no github token'));
  });

  it('reads at most merge.candidates pull requests a tick', async () => {
    const pullRequests = Array.from({length: 3}, (_, at) => ({...READY, number: 30 + at, branch: `${40 + at}-x`, headSha: `s${at}`}));
    const h = harness({config: {merge: {...MERGE, candidates: 1}}, github: {pullRequests, checkRuns: {}}, hooks: {merge: async () => ({ok: true})}});
    await h.tick();
    expect(h.github.calls.filter(each => each.method === 'checkRuns')).toHaveLength(1);
  });

  it('takes no lookup for a pull request without merge.label: the labelled one behind it merges', async () => {
    const h = harness({
      config: {merge: {...MERGE, label: 'agent', candidates: 1}},
      github: {issues: {7: ISSUE_S, 8: ISSUE_S}, pullRequests: [{...READY, number: 19, branch: '8-older', headSha: 'old'}, {...READY, labels: ['agent']}], checkRuns: {abc: GREEN, old: GREEN}},
      hooks: {merge: vi.fn(async () => ({ok: true as const}))}
    });
    const lookups = vi.spyOn(h.store, 'outcomeOf');
    await h.tick();
    expect(lookups.mock.calls.map(([id]) => id).filter(id => id.startsWith('merge:'))).toEqual(['merge:20:abc']);
    expect(mergeRows(h)).toEqual([expect.objectContaining({ref: 'pr#20', outcome: OUTCOME_AUTO_MERGED})]);
  });

  it('merges an issue assigned only to a login of merge.claimedBy', async () => {
    const h = harness({
      config: {merge: {...MERGE, claimedBy: ['alice']}},
      github: {issues: {7: {...ISSUE_S, assigned: true, assignees: ['alice']}}, pullRequests: [READY], checkRuns: {abc: GREEN}},
      hooks: {merge: async () => ({ok: true})}
    });
    await h.tick();
    expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_AUTO_MERGED})]);
  });

  describe('merge.workflow', () => {
    const WORKFLOW = {...MERGE, workflow: 'Check', checks: ['Unit tests']};
    const RUN = {id: 11, name: 'Check', event: 'pull_request', status: 'completed', conclusion: 'success', createdAt: '2026-12-01T10:00:00Z'};
    const JOBS = {total: 2, runs: [{name: 'Unit tests', status: 'completed', conclusion: 'success'}, {name: 'e2e', status: 'completed', conclusion: 'skipped'}]};

    it('merges a head whose workflow run has its required jobs green, beside a later run cancelled', async () => {
      const cancelled = {...RUN, id: 12, conclusion: 'cancelled', createdAt: '2026-12-01T10:05:00Z'};
      const h = harness({
        config: {merge: WORKFLOW},
        github: {issues: {7: ISSUE_S}, pullRequests: [READY], workflowRuns: {abc: {total: 2, runs: [RUN, cancelled]}}, workflowJobs: {11: JOBS}},
        hooks: {merge: vi.fn(async () => ({ok: true as const}))}
      });
      await h.tick();
      expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_AUTO_MERGED})]);
      expect(h.github.calls.map(each => each.method)).not.toContain('checkRuns');
      expect(h.github.calls.filter(each => each.method === 'workflowJobs').map(each => each.args)).toEqual([[11]]);
    });

    it('merges nothing when a required job is skipped, or the workflow never ran', async () => {
      for(const github of [
        {workflowRuns: {abc: {total: 1, runs: [RUN]}}, workflowJobs: {11: {total: 1, runs: [{name: 'Unit tests', status: 'completed', conclusion: 'skipped'}]}}},
        {workflowRuns: {abc: {total: 1, runs: [{...RUN, name: 'Deploy'}]}}}
      ]) {
        const merge = vi.fn(async () => ({ok: true as const}));
        const h = harness({config: {merge: WORKFLOW}, github: {issues: {7: ISSUE_S}, pullRequests: [READY], ...github}, hooks: {merge}});
        await h.tick();
        expect(merge).not.toHaveBeenCalled();
      }
    });

    it('reads the checks as missing with a client that has no workflow reads, and says so', async () => {
      const merge = vi.fn(async () => ({ok: true as const}));
      const h = harness({config: {merge: WORKFLOW}, github: {issues: {7: ISSUE_S}, pullRequests: [READY]}, hooks: {merge}});
      const {openPullRequests, checkRuns} = h.github;
      h.deps.pulls = {openPullRequests: openPullRequests.bind(h.github), checkRuns: checkRuns.bind(h.github)};
      await h.tick();
      expect(merge).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('no workflow reads'));
    });

    it('alerts a token refused for the workflow runs, and merges nothing', async () => {
      const merge = vi.fn(async () => ({ok: true as const}));
      const h = harness({config: {merge: WORKFLOW}, github: {issues: {7: ISSUE_S}, pullRequests: [READY], failing: {workflowRuns: 403}}, hooks: {merge}});
      await h.tick();
      expect(merge).not.toHaveBeenCalled();
      expect(h.notifier.sent).toEqual([messages(h.config).invalidToken()]);
    });
  });

  it('still reads a duplicate check run cancelled as a failure without merge.workflow', async () => {
    const h = merging({github: {checkRuns: {abc: {total: 2, runs: [GREEN.runs[0], {name: 'test', status: 'completed', conclusion: 'cancelled'}]}}}});
    await h.tick();
    expect(h.merge).not.toHaveBeenCalled();
  });

  it('logs a next wait as merge waiting, unalerted, and spends the head', async () => {
    const h = merging({merge: async () => ({ok: false, reason: 'branch updated', next: 'wait'})});
    await h.tick();
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(mergeRows(h)).toEqual([expect.objectContaining({ref: 'pr#20', outcome: OUTCOME_MERGE_WAITING, detail: '#7: branch updated'})]);
    expect(h.notifier.sent).toEqual([]);
  });

  it('logs a next retry as merge deferred, unalerted, and hands the same head again on the next tick', async () => {
    const answers: MergeResult[] = [{ok: false, reason: '502 bad gateway', next: 'retry'}, {ok: true}];
    const h = merging({merge: async () => answers.shift() ?? {ok: true}});
    await h.tick();
    expect(mergeRows(h)).toEqual([expect.objectContaining({ref: 'pr#20', outcome: OUTCOME_MERGE_DEFERRED, detail: '#7: 502 bad gateway'})]);
    expect(h.notifier.sent).toEqual([]);
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(2);
    expect(mergeRows(h)).toEqual([expect.objectContaining({delivery_id: 'merge:20:abc', outcome: OUTCOME_AUTO_MERGED})]);
    expect(h.notifier.sent).toEqual([messages(h.config).autoMerged(20, 7, 'feat: x')]);
  });

  it('alerts a next retry as a failure with a store that cannot claim a head again', async () => {
    const h = merging({merge: async () => ({ok: false, reason: '502 bad gateway', next: 'retry'})});
    Object.defineProperty(h.store, 'reclaim', {value: undefined});
    await h.tick();
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_MERGE_FAILED, detail: '#7: 502 bad gateway'})]);
    expect(h.notifier.sent).toEqual([messages(h.config).mergeFailed(20, 7, 'feat: x', '502 bad gateway')]);
  });

  it('still logs the deprecated then wait as merge waiting, unalerted, and spends the head', async () => {
    const h = merging({merge: async () => ({ok: false, reason: 'branch updated', then: 'wait'})});
    await h.tick();
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(mergeRows(h)).toEqual([expect.objectContaining({ref: 'pr#20', outcome: OUTCOME_MERGE_WAITING, detail: '#7: branch updated'})]);
    expect(h.notifier.sent).toEqual([]);
  });

  it('still logs the deprecated then retry as merge deferred, and hands the same head again on the next tick', async () => {
    const answers: MergeResult[] = [{ok: false, reason: '502 bad gateway', then: 'retry'}, {ok: true}];
    const h = merging({merge: async () => answers.shift() ?? {ok: true}});
    await h.tick();
    expect(mergeRows(h)).toEqual([expect.objectContaining({ref: 'pr#20', outcome: OUTCOME_MERGE_DEFERRED, detail: '#7: 502 bad gateway'})]);
    expect(h.notifier.sent).toEqual([]);
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(2);
  });

  it('alerts the deprecated then retry as a failure with a store that cannot claim a head again', async () => {
    const h = merging({merge: async () => ({ok: false, reason: '502 bad gateway', then: 'retry'})});
    Object.defineProperty(h.store, 'reclaim', {value: undefined});
    await h.tick();
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_MERGE_FAILED, detail: '#7: 502 bad gateway'})]);
    expect(h.notifier.sent).toEqual([messages(h.config).mergeFailed(20, 7, 'feat: x', '502 bad gateway')]);
  });

  it('reads next over then when both are given and differ', async () => {
    const h = merging({merge: async () => ({ok: false, reason: 'branch updated', next: 'wait', then: 'retry'})});
    await h.tick();
    await h.tick();
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_MERGE_WAITING})]);
    expect(h.notifier.sent).toEqual([]);
  });

  it('alerts a refusal whose next is unknown, without falling back to then', async () => {
    const h = merging({merge: async () => ({ok: false, reason: 'odd', next: 'bogus', then: 'wait'} as unknown as MergeResult)});
    await h.tick();
    expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_MERGE_FAILED, detail: '#7: odd'})]);
    expect(h.notifier.sent).toEqual([messages(h.config).mergeFailed(20, 7, 'feat: x', 'odd')]);
  });

  it('reads a next or a then on a merge that went through as the merge', async () => {
    for(const key of ['next', 'then']) {
      const h = merging({merge: async () => ({ok: true, [key]: 'wait'} as unknown as MergeResult)});
      await h.tick();
      expect(mergeRows(h)).toEqual([expect.objectContaining({outcome: OUTCOME_AUTO_MERGED})]);
      expect(h.notifier.sent).toEqual([messages(h.config).autoMerged(20, 7, 'feat: x')]);
    }
  });

  it('runs mergeReady where hooks.passes names it, and not at its own place', async () => {
    const order: string[] = [];
    const h = merging({hooks: {passes: [{name: 'mine', run: async () => void order.push('mine')}, 'mergeReady'], merge: async () => {
      order.push('merge');
      return {ok: true};
    }}});
    await h.tick();
    expect(order).toEqual(['mine', 'merge']);
  });

  it('passes over a core pass named in hooks.passes that the configuration does not run', async () => {
    const run = vi.fn(async () => undefined);
    const h = harness({hooks: {passes: ['mergeReady', 'advanceChain', {name: 'mine', run}]}});
    await h.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('refuses a core pass named twice in hooks.passes', () => {
    expect(() => createDispatcher(configOf({merge: MERGE}), {hooks: {merge: async () => ({ok: true}), passes: ['mergeReady', 'mergeReady']}})).toThrow('mergeReady');
  });

  it('refuses a name in hooks.passes that is no core pass it may place', () => {
    const passes = ['expireStalePending'] as unknown as readonly MovablePass[];
    expect(() => createDispatcher(configOf({merge: MERGE}), {hooks: {merge: async () => ({ok: true}), passes}})).toThrow('expireStalePending');
  });

  it('through the real clients, reads the workflow through Actions and requests no merge, no branch update and no GraphQL', async () => {
    const issue = {number: 7, title: 't', body: PLAN, state: 'open', labels: [{name: 'S'}], assignees: [], user: {login: 'alice'}, author_association: 'OWNER'};
    const fetch = recordingFetch([
      {method: 'GET', path: '/repos/owner/repo/pulls', body: [{number: 20, title: 'feat: x', body: '', draft: false, labels: [], head: {ref: '7-thing', sha: 'abc', repo: {full_name: 'owner/repo'}}, base: {ref: 'main'}}]},
      {method: 'GET', path: '/repos/owner/repo/actions/runs', body: {total_count: 1, workflow_runs: [{id: 11, name: 'Check', event: 'pull_request', status: 'completed', conclusion: 'success', created_at: '2026-12-01T10:00:00Z'}]}},
      {method: 'GET', path: '/repos/owner/repo/actions/runs/11/jobs', body: {total_count: 1, jobs: [{name: 'test', status: 'completed', conclusion: 'success'}]}},
      {method: 'GET', path: '/repos/owner/repo/issues/7', body: issue},
      {method: 'GET', path: '/repos/owner/repo/issues/7/comments', body: []}
    ]);
    const merge = vi.fn(async () => ({ok: true as const}));
    const dispatcher = createDispatcher(configOf({merge: {...MERGE, workflow: 'Check'}}), {hooks: {merge}, notifier: recordingNotifier()});
    await dispatcher.scheduled(ENV, {store: new MemoryEventStore(), fetch, now: () => new Date()}, new Date());
    expect(merge).toHaveBeenCalledTimes(1);
    expect(fetch.requests.filter(each => /check-runs/.test(new URL(each.url).pathname))).toEqual([]);
    expect(fetch.requests.filter(each => /\/merge|\/graphql|update-branch/.test(new URL(each.url).pathname))).toEqual([]);
  });

  it('through the real clients, requests no merge and no GraphQL: the hook merges', async () => {
    const issue = {number: 7, title: 't', body: PLAN, state: 'open', labels: [{name: 'S'}], assignees: [], user: {login: 'alice'}, author_association: 'OWNER'};
    const fetch = recordingFetch([
      {method: 'GET', path: '/repos/owner/repo/pulls', body: [{number: 20, title: 'feat: x', body: '', draft: false, labels: [], head: {ref: '7-thing', sha: 'abc', repo: {full_name: 'owner/repo'}}, base: {ref: 'main'}}]},
      {method: 'GET', path: '/repos/owner/repo/commits/abc/check-runs', body: {total_count: 1, check_runs: [{name: 'test', status: 'completed', conclusion: 'success'}]}},
      {method: 'GET', path: '/repos/owner/repo/issues/7', body: issue},
      {method: 'GET', path: '/repos/owner/repo/issues/7/comments', body: []}
    ]);
    const merge = vi.fn(async () => ({ok: true as const}));
    const dispatcher = createDispatcher(configOf({merge: MERGE}), {hooks: {merge}, notifier: recordingNotifier()});
    await dispatcher.scheduled(ENV, {store: new MemoryEventStore(), fetch, now: () => new Date()}, new Date());
    expect(merge).toHaveBeenCalledTimes(1);
    expect(fetch.requests.some(each => new URL(each.url).pathname === '/repos/owner/repo/pulls')).toBe(true);
    expect(fetch.requests.filter(each => /\/merge|\/graphql|update-branch/.test(new URL(each.url).pathname))).toEqual([]);
  });
});

describe('the quota', () => {
  const QUOTA = {fires: 1, windowHours: 5};
  const ISSUE_8 = {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']};

  it('without quota or chain, fires as before and searches nothing', async () => {
    const h = await started();
    await h.post('/runs/finish', {issue: 7, routine: 'run-m', outcome: 'pr'});
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'search')).toEqual([]);
  });

  it('at the quota, holds a run label: the label off, a comment, no fire', async () => {
    const h = await started({config: {quota: QUOTA}, github: {issues: {7: ISSUE_8, 8: ISSUE_8}}});
    const response = await h.send('issues', labeled({issue: 8}), 'over');
    expect(await response.text()).toBe('skipped: quota: 1 fires in 5 h');
    expect(lastRow(h.store)).toMatchObject({delivery_id: 'over', kind: 'skip', issue: 8, class: 'M', outcome: 'quota: 1 fires in 5 h'});
    expect(h.github.calls.filter(call => call.method !== 'issue' && call.method !== 'comments' && (call.args[0] as number) === 8)).toEqual([
      {method: 'removeLabel', args: [8, 'autonomy-run']},
      {method: 'comment', args: [8, messages(h.config).quotaHold(1, 5)]}
    ]);
    expect(h.fetch.requests).toHaveLength(1);
  });

  it('with chain, swaps the run label for the chain label, with no comment', async () => {
    const h = await started({config: {quota: QUOTA, chain: {label: 'queued'}}, github: {issues: {7: ISSUE_8, 8: ISSUE_8}}});
    await h.send('issues', labeled({issue: 8}));
    expect(h.github.calls.filter(call => call.method !== 'issue' && call.method !== 'comments' && (call.args[0] as number) === 8)).toEqual([
      {method: 'removeLabel', args: [8, 'autonomy-run']},
      {method: 'addLabel', args: [8, 'queued']}
    ]);
    expect((await h.github.issue(8)).data?.labels).toEqual(['M', 'queued']);
  });

  it('holds a dependency first', async () => {
    const h = await started({config: {quota: QUOTA}, github: {issues: {7: ISSUE_8, 8: {...ISSUE_8, body: `Depends on: #3\n\n${PLAN}`}, 3: {open: true}}}});
    await h.send('issues', labeled({issue: 8}));
    expect(lastRow(h.store)?.outcome).toBe(`${HOLD_WAITING}#3`);
  });

  it('under the quota fires, a fire before the window not counted', async () => {
    const h = await started({config: {quota: {fires: 1, windowHours: 1}}, github: {issues: {7: ISSUE_8, 8: ISSUE_8}}});
    await h.tick(61);
    expect(await (await h.send('issues', labeled({issue: 8}))).text()).toBe('fired run-m');
  });

  it('with a store that cannot count, skips as quota unreadable, writes nothing on GitHub, alerts once a day, and the chain moves nothing', async () => {
    const h = harness({config: {quota: QUOTA, chain: {label: 'queued'}}, github: {issues: {7: ISSUE_8, 9: {...ISSUE_8, labels: ['queued', 'M']}}, searchByQuery: true}});
    const store: EventStore = h.store;
    store.countFires = undefined;
    expect(await (await h.send('issues', labeled())).text()).toBe(`skipped: ${OUTCOME_QUOTA_UNREADABLE}`);
    await h.send('issues', labeled());
    expect(h.github.calls.map(call => call.method).filter(method => method !== 'issue' && method !== 'comments')).toEqual([]);
    expect(h.notifier.sent).toEqual([messages(h.config).quotaUnreadable()]);
    await h.tick();
    expect(h.github.calls.filter(call => call.method === 'addLabel')).toEqual([]);
    expect(h.fetch.requests).toEqual([]);
  });
});

describe('the chain', () => {
  const queued = (createdAt: string, labels: string[] = ['queued', 'M']) => ({body: PLAN, authorAssociation: 'OWNER', labels, createdAt});
  const QUEUE = {
    7: {body: PLAN, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M'], createdAt: '2026-11-01T00:00:00Z'},
    8: queued('2026-12-05T00:00:00Z'),
    9: queued('2026-12-03T00:00:00Z'),
    10: queued('2026-12-01T00:00:00Z', ['queued', 'L']),
    11: queued('2026-12-02T00:00:00Z', ['queued', 'M', 'human'])
  };
  const FINISH_7 = {issue: 7, routine: 'run-m', outcome: 'pr'};

  /** Issue 7 running, 8 and 9 queued, 10 and 11 queued for a person only. */
  function chained(options: {chain?: {label: string; maxInFlight?: number; startBy?: 'label' | 'fire';}; quota?: {fires: number; windowHours: number;}; github?: FakeGithubData; hooks?: DispatcherHooks;} = {}) {
    return started({config: {chain: options.chain ?? {label: 'queued'}, ...options.quota ? {quota: options.quota} : {}}, github: {issues: structuredClone(QUEUE), searchByQuery: true, ...options.github}, hooks: options.hooks});
  }

  const writes = (h: Harness) => h.github.calls.filter(call => call.method === 'addLabel' || call.method === 'removeLabel');

  it('with no free slot, moves nothing', async () => {
    const h = await chained();
    await h.tick();
    expect(writes(h)).toEqual([]);
  });

  it('on a finish, puts the run label on the oldest it may start, then takes the chain label off, logged chained', async () => {
    const h = await chained();
    expect((await h.post('/runs/finish', FINISH_7)).status).toBe(200);
    expect(writes(h)).toEqual([
      {method: 'addLabel', args: [9, 'autonomy-run']},
      {method: 'removeLabel', args: [9, 'queued']}
    ]);
    expect(lastRow(h.store)).toMatchObject({delivery_id: `${CHAIN_DELIVERY_PREFIX}9:${START.toISOString()}`, kind: 'skip', issue: null, ref: chainRef(9), outcome: OUTCOME_CHAINED, detail: null});
    expect((await h.github.issue(9)).data?.labels).toEqual(['M', 'autonomy-run']);
    expect(await (await h.send('issues', labeled({issue: 9}))).text()).toBe('fired run-m');
  });

  it('searches the queue label, without the run label, the human label and the classes only a person starts, oldest first', async () => {
    const h = await chained();
    await h.post('/runs/finish', FINISH_7);
    expect(h.github.calls.filter(call => call.method === 'search').map(call => call.args[0])).toEqual([
      'is:issue is:open label:"queued" label:"autonomy-run"',
      'is:issue is:open label:"queued" -label:"autonomy-run" -label:"human" -label:"L" sort:created-asc'
    ]);
  });

  it('starts no stale hit, nor one the run label would not fire, and starts the next', async () => {
    const issues = {...structuredClone(QUEUE), 9: {...QUEUE[9], labels: ['M']}, 8: {...QUEUE[8], labels: ['queued', 'M', 'not-ready']}, 12: queued('2026-12-06T00:00:00Z')};
    const h = await chained({github: {issues, searchByQuery: false}});
    vi.spyOn(h.github, 'search').mockImplementation(async query => ({ok: true, status: 200, data: query.includes('-label') ? [9, 8, 12].map(number => githubIssue({number})) : []}));
    await h.post('/runs/finish', FINISH_7);
    expect(writes(h)).toEqual([
      {method: 'addLabel', args: [12, 'autonomy-run']},
      {method: 'removeLabel', args: [12, 'queued']}
    ]);
  });

  it('starts nothing at the quota', async () => {
    const h = await chained({quota: {fires: 1, windowHours: 5}});
    await h.post('/runs/finish', FINISH_7);
    expect(writes(h)).toEqual([]);
  });

  it('fills every free slot up to maxInFlight, one issue per advance', async () => {
    const h = await chained({chain: {label: 'queued', maxInFlight: 2}});
    await h.tick();
    expect(writes(h).filter(call => call.method === 'addLabel')).toEqual([{method: 'addLabel', args: [9, 'autonomy-run']}]);
  });

  it('repairs only an issue that carries both labels as read now, not a stale hit of the search', async () => {
    const h = await chained();
    vi.spyOn(h.github, 'search').mockImplementation(async query => ({ok: true, status: 200, data: query.includes('-label') ? [] : [githubIssue({number: 8, labels: ['queued', 'autonomy-run']})]}));
    await h.tick();
    expect(writes(h)).toEqual([]);
  });

  it('leaves both labels when the removal fails, and the next advance takes the chain label off', async () => {
    const h = await chained();
    vi.spyOn(h.github, 'removeLabel').mockResolvedValueOnce({ok: false, status: 500, error: 'busy'});
    await h.post('/runs/finish', FINISH_7);
    expect(lastRow(h.store)).toMatchObject({ref: chainRef(9), outcome: OUTCOME_CHAINED, detail: 'removeLabel 500 busy'});
    expect((await h.github.issue(9)).data?.labels).toEqual(['queued', 'M', 'autonomy-run']);
    await h.tick();
    expect((await h.github.issue(9)).data?.labels).toEqual(['M', 'autonomy-run']);
  });

  it('logs a put that fails, alerts it once a day, and leaves the issue queued', async () => {
    const h = await chained({github: {issues: structuredClone(QUEUE), searchByQuery: true, failing: {addLabel: 500}}});
    await h.post('/runs/finish', FINISH_7);
    expect(h.notifier.sent).toContain(messages(h.config).chainFailed({issue: 9}, 'addLabel 500 addLabel failed'));
    h.notifier.sent.length = 0;
    await h.post('/runs/finish', FINISH_7);
    await h.tick();
    const failed = h.store.rows.filter(row => row.outcome === OUTCOME_CHAIN_FAILED);
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatchObject({issue: null, ref: chainRef(9), detail: '500 addLabel failed'});
    expect(h.notifier.sent.filter(message => message.includes('stays queued'))).toEqual([]);
    expect(h.store.rows.filter(row => row.delivery_id?.startsWith(`${CHAIN_DELIVERY_PREFIX}alert:9:`))).toHaveLength(1);
    expect((await h.github.issue(9)).data?.labels).toEqual(['queued', 'M']);
  });

  it('writes no row that ends a wait for a dependency', async () => {
    const h = await chained();
    await h.store.append({kind: 'skip', issue: 9, outcome: `${HOLD_WAITING}#3`});
    await h.post('/runs/finish', FINISH_7);
    expect(lastRow(h.store)?.outcome).toBe(OUTCOME_CHAINED);
    expect(await h.store.heldForDependency()).toEqual([9]);
  });

  it('advances when a stop mark closes a fire', async () => {
    const h = await chained();
    await h.send('issue_comment', comment(TRELLIS_STOP_MARK));
    expect(writes(h)[0]).toEqual({method: 'addLabel', args: [9, 'autonomy-run']});
  });

  it('advances on the cron, after labelUnblocked', async () => {
    const h = await chained();
    await h.store.append({kind: 'finish', issue: 7, routine: 'run-m', outcome: 'pr'});
    const order: string[] = [];
    const search = h.github.search.bind(h.github);
    vi.spyOn(h.github, 'search').mockImplementation(async (query, pages) => {
      order.push('search');
      return search(query, pages);
    });
    vi.spyOn(h.store, 'heldForDependency').mockImplementation(async () => {
      order.push('heldForDependency');
      return [];
    });
    await h.tick();
    expect(writes(h)[0]).toEqual({method: 'addLabel', args: [9, 'autonomy-run']});
    expect(order.indexOf('heldForDependency')).toBeLessThan(order.indexOf('search'));
  });

  it('starts no hit whose read shows a class only a person starts', async () => {
    const issues = {...structuredClone(QUEUE), 8: {...QUEUE[8], labels: ['queued', 'L']}};
    const h = await chained({github: {issues, searchByQuery: false}});
    vi.spyOn(h.github, 'search').mockImplementation(async query => ({ok: true, status: 200, data: query.includes('-label') ? [8, 9].map(number => githubIssue({number})) : []}));
    await h.post('/runs/finish', FINISH_7);
    expect(writes(h)[0]).toEqual({method: 'addLabel', args: [9, 'autonomy-run']});
  });

  it('at the quota, comments rather than queues a run label on a class only a person starts', async () => {
    const h = await chained({quota: {fires: 1, windowHours: 5}, github: {issues: {...structuredClone(QUEUE), 8: {...QUEUE[8], labels: ['autonomy-run', 'L']}}, searchByQuery: true}});
    await h.send('issues', labeled({issue: 8, labels: ['autonomy-run', 'L']}));
    expect(h.github.calls.filter(call => call.method !== 'issue' && call.method !== 'comments' && call.method !== 'search' && (call.args[0] as number) === 8)).toEqual([
      {method: 'removeLabel', args: [8, 'autonomy-run']},
      {method: 'comment', args: [8, messages(h.config).quotaHold(1, 5)]}
    ]);
  });

  it('does not advance again on a finish report whose fire a GitHub event already closed', async () => {
    const h = await chained();
    await h.send('issue_comment', comment(TRELLIS_STOP_MARK));
    await h.post('/runs/finish', FINISH_7);
    expect(writes(h).filter(call => call.method === 'addLabel')).toEqual([{method: 'addLabel', args: [9, 'autonomy-run']}]);
  });

  it('counts in flight a fire logged after the moment of the tick', async () => {
    const h = await chained();
    await h.store.append({kind: 'finish', issue: 7, routine: 'run-m', outcome: 'pr'});
    await h.store.append({kind: 'fire', issue: 12, routine: 'run-m', outcome: OUTCOME_FIRED});
    const row = lastRow(h.store);
    if(row) row.created_at = new Date(START.getTime() + 60 * MINUTE_MS).toISOString();
    await h.tick();
    expect(writes(h)).toEqual([]);
  });

  it('alerts once a day a quota it cannot count, when only the chain would start a run', async () => {
    const h = harness({config: {quota: {fires: 1, windowHours: 5}, chain: {label: 'queued'}}, github: {issues: structuredClone(QUEUE), searchByQuery: true}});
    const store: EventStore = h.store;
    store.countFires = undefined;
    await h.tick();
    await h.tick();
    expect(h.notifier.sent).toEqual([messages(h.config).quotaUnreadable()]);
    expect(writes(h)).toEqual([]);
  });

  it('answers a finish even when the advance throws', async () => {
    const h = await chained();
    vi.spyOn(h.github, 'search').mockRejectedValue(new Error('boom'));
    expect(await (await h.post('/runs/finish', FINISH_7)).text()).toBe('recorded');
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });

  const queueSearches = (h: Harness) => h.github.calls.filter(call => call.method === 'search' && String(call.args[0]).includes('sort:created-asc'));

  describe('hooks.chainQueue', () => {
    it('starts in its order, a newer issue first, one without the chain label included', async () => {
      const issues = {...structuredClone(QUEUE), 12: {body: PLAN, authorAssociation: 'OWNER', labels: ['M'], createdAt: '2026-12-07T00:00:00Z'}};
      const h = await chained({github: {issues, searchByQuery: true}, hooks: {chainQueue: async () => [{issue: 12}, {issue: 9}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)[0]).toEqual({method: 'addLabel', args: [12, 'autonomy-run']});
    });

    it('tries the core search after its entries, so an issue the quota queued is not lost', async () => {
      const h = await chained({hooks: {chainQueue: async () => []}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)[0]).toEqual({method: 'addLabel', args: [9, 'autonomy-run']});
    });

    it('answering null, falls back to the search', async () => {
      const h = await chained({hooks: {chainQueue: async () => null}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)[0]).toEqual({method: 'addLabel', args: [9, 'autonomy-run']});
    });

    it('that throws, starts nothing and searches no queue', async () => {
      const h = await chained({hooks: {chainQueue: async () => {
        throw new Error('store down');
      }}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)).toEqual([]);
      expect(queueSearches(h)).toEqual([]);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('store down'));
    });

    it('is reached from a run report and from a stop mark, not only from the cron', async () => {
      const chainQueue = vi.fn(async () => []);
      const finished = await chained({hooks: {chainQueue}});
      await finished.post('/runs/finish', FINISH_7);
      expect(chainQueue).toHaveBeenCalledTimes(1);
      const stopped = await chained({hooks: {chainQueue}});
      await stopped.send('issue_comment', comment(TRELLIS_STOP_MARK));
      expect(chainQueue).toHaveBeenCalledTimes(2);
    });
  });

  describe('hooks.chainBrake', () => {
    it('answering a reason, starts nothing and writes no row', async () => {
      const chainBrake = vi.fn(async () => 'plan usage at 90%');
      const h = await chained({hooks: {chainBrake}});
      const rows = h.store.rows.length;
      await h.post('/runs/finish', FINISH_7);
      expect(chainBrake).toHaveBeenCalledWith(9, expect.anything(), expect.any(Date));
      expect(writes(h)).toEqual([]);
      expect(h.store.rows.filter(row => row.kind !== 'finish')).toHaveLength(rows);
    });

    it('answering null, lets the start go', async () => {
      const h = await chained({hooks: {chainBrake: async () => null}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)[0]).toEqual({method: 'addLabel', args: [9, 'autonomy-run']});
    });

    it('that throws, starts nothing', async () => {
      const h = await chained({hooks: {chainBrake: async () => {
        throw new Error('meter down');
      }}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)).toEqual([]);
    });

    it('is not asked with an empty queue', async () => {
      const chainBrake = vi.fn(async () => null);
      const h = await chained({github: {issues: {7: QUEUE[7]}, searchByQuery: true}, hooks: {chainBrake, chainQueue: async () => []}});
      await h.post('/runs/finish', FINISH_7);
      expect(chainBrake).not.toHaveBeenCalled();
    });
  });

  describe('startBy fire', () => {
    const FIRE = {label: 'queued', startBy: 'fire'} as const;
    const held = (createdAt: string, fields: Record<string, unknown> = {}) => ({...queued(createdAt, ['queued', 'autonomy-run', 'M']), ...fields});
    const HELD = {7: QUEUE[7], 8: held('2026-12-05T00:00:00Z'), 9: held('2026-12-03T00:00:00Z'), 10: held('2026-12-01T00:00:00Z', {labels: ['queued', 'autonomy-run', 'L']})};
    const fired = (h: Harness) => h.fetch.requests.slice(1);

    it('fires a queued issue that carries the run label through its routine, with no label put, its row under a chain claim, the chain label off, and hooks.brake asked once', async () => {
      const brake = vi.fn(async (_labeled: LabeledIssue) => null);
      const h = await chained({chain: FIRE, github: {issues: structuredClone(HELD), searchByQuery: true}, hooks: {brake}});
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toHaveLength(1);
      expect(h.github.calls.filter(call => call.method === 'addLabel')).toEqual([]);
      expect(writes(h)).toEqual([{method: 'removeLabel', args: [9, 'queued']}]);
      expect(h.store.rows.find(row => row.kind === 'fire' && row.issue === 9)).toMatchObject({routine: 'run-m', outcome: OUTCOME_FIRED, delivery_id: `${CHAIN_DELIVERY_PREFIX}9:${START.toISOString()}`});
      expect(brake.mock.calls.map(([labeled]) => labeled.issue)).toEqual([7, 9]);
      expect(queueSearches(h).map(call => call.args[0])).toEqual(['is:issue is:open label:"queued" label:"autonomy-run" -label:"human" -label:"L" sort:created-asc']);
    });

    it('passes over an issue hooks.brake refuses, before any write, and starts the next', async () => {
      const brake = async (labeled: LabeledIssue) => labeled.issue === 9 ? 'plan not by a trusted author' : null;
      const h = await chained({chain: FIRE, github: {issues: structuredClone(HELD), searchByQuery: true}, hooks: {brake}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h)).toEqual([{method: 'removeLabel', args: [8, 'queued']}]);
      expect(h.store.rows.filter(row => row.kind === 'fire' && row.delivery_id?.startsWith(CHAIN_DELIVERY_PREFIX)).map(row => row.issue)).toEqual([8]);
    });

    it('fires nothing when the chain label it read is already gone: another start took the issue', async () => {
      const h = await chained({chain: FIRE, github: {issues: structuredClone(HELD), searchByQuery: true}});
      vi.spyOn(h.github, 'removeLabel').mockResolvedValueOnce({ok: false, status: 404, error: 'Label does not exist'});
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toEqual([]);
      expect(h.store.rows.find(row => row.delivery_id?.startsWith(`${CHAIN_DELIVERY_PREFIX}9:`))).toMatchObject({kind: 'skip', issue: null, ref: chainRef(9), outcome: OUTCOME_CHAIN_TAKEN});
      expect(h.notifier.sent.filter(message => message.includes('chain'))).toEqual([]);
    });

    it('takes the chain label off an issue a person fires by its run label, so the chain does not fire it again', async () => {
      const h = await chained({chain: {...FIRE, maxInFlight: 2}, github: {issues: structuredClone(HELD), searchByQuery: true}});
      expect(await (await h.send('issues', labeled({issue: 8, labels: ['queued', 'autonomy-run', 'M']}))).text()).toBe('fired run-m');
      expect((await h.github.issue(8)).data?.labels).toEqual(['autonomy-run', 'M']);
    });

    it('logs the skip of a dependency hold and fires nothing', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {body: `Depends on: #3\n\n${PLAN}`}), 3: {open: true}};
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}});
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toEqual([]);
      expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 9, outcome: `${HOLD_WAITING}#3`});
    });

    it('takes off the logins an entry releases, then fires on the issue as read after', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {assigned: true, assignees: ['alice']})};
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}, hooks: {chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(h.github.calls.filter(call => call.method === 'removeAssignees')).toEqual([{method: 'removeAssignees', args: [9, ['alice']]}]);
      expect(fired(h)).toHaveLength(1);
      expect((await h.github.issue(9)).data).toMatchObject({assigned: false, assignees: []});
    });

    it('passes over an issue assigned to a login the entry does not release', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {assigned: true, assignees: ['alice', 'outsider']})};
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}, hooks: {chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(h.github.calls.filter(call => call.method === 'removeAssignees')).toEqual([]);
      expect(h.store.rows.filter(row => row.issue === 9)).toEqual([]);
    });

    it('releases nothing when the chain label it read is already gone', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {assigned: true, assignees: ['alice']})};
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}, hooks: {chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      vi.spyOn(h.github, 'removeLabel').mockResolvedValueOnce({ok: false, status: 404, error: 'Label does not exist'});
      await h.post('/runs/finish', FINISH_7);
      expect(h.github.calls.filter(call => call.method === 'removeAssignees')).toEqual([]);
      expect(h.store.rows.find(row => row.delivery_id?.startsWith(`${CHAIN_DELIVERY_PREFIX}9:`))?.outcome).toBe(OUTCOME_CHAIN_TAKEN);
    });

    it('asks hooks.brake again when the class changed between the pick and the start', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {assigned: true, assignees: ['alice']})};
      const brake = async (labeled: LabeledIssue) => labeled.classes.includes('S') ? 'S is braked' : null;
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}, hooks: {brake, chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      const release = h.github.removeAssignees.bind(h.github);
      vi.spyOn(h.github, 'removeAssignees').mockImplementation(async (issue, logins) => {
        await h.github.removeLabel(issue, 'M');
        await h.github.addLabel(issue, 'S');
        return release(issue, logins);
      });
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toEqual([]);
      expect(h.store.rows.find(row => row.delivery_id?.startsWith(`${CHAIN_DELIVERY_PREFIX}9:`))).toMatchObject({kind: 'skip', issue: 9, outcome: 'S is braked'});
    });

    it('shows hooks.brake at the pick the issue as the start fires it: released, without the chain label', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {assigned: true, assignees: ['alice']})};
      const brake = async (labeled: LabeledIssue) => labeled.assigned || labeled.labels.includes('queued') ? 'claimed or queued' : null;
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}, hooks: {brake, chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(h.store.rows.find(row => row.kind === 'fire' && row.issue === 9)).toMatchObject({outcome: OUTCOME_FIRED});
    });

    it('records a release that failed as chain failed, alerted, and starts nothing', async () => {
      const issues = {...structuredClone(HELD), 9: held('2026-12-03T00:00:00Z', {assigned: true, assignees: ['alice']})};
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true, failing: {removeAssignees: 500}}, hooks: {chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toEqual([]);
      expect(h.store.rows.find(row => row.outcome === OUTCOME_CHAIN_FAILED)).toMatchObject({kind: 'skip', issue: null, ref: chainRef(9), detail: 'removeAssignees 500 removeAssignees failed'});
      expect(h.notifier.sent).toContain(messages(h.config).chainStartFailed({issue: 9}, 'removeAssignees 500 removeAssignees failed'));
      expect((await h.github.issue(9)).data?.labels).toEqual(['autonomy-run', 'M']);
    });

    it('with label, starts no entry whose issue a release would leave unassigned', async () => {
      const issues = {...structuredClone(QUEUE), 9: {...QUEUE[9], assigned: true, assignees: ['alice']}};
      const h = await chained({github: {issues, searchByQuery: true}, hooks: {chainQueue: async () => [{issue: 9, release: ['alice']}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(writes(h).filter(call => call.args[0] === 9)).toEqual([]);
      expect(h.github.calls.filter(call => call.method === 'removeAssignees')).toEqual([]);
    });

    it('records a chain label it cannot take off as chain failed, alerted, and fires nothing', async () => {
      const h = await chained({chain: FIRE, github: {issues: structuredClone(HELD), searchByQuery: true}});
      vi.spyOn(h.github, 'removeLabel').mockResolvedValueOnce({ok: false, status: 500, error: 'busy'});
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toEqual([]);
      expect(h.store.rows.find(row => row.outcome === OUTCOME_CHAIN_FAILED)).toMatchObject({ref: chainRef(9), detail: 'removeLabel 500 busy'});
      expect(h.notifier.sent).toContain(messages(h.config).chainStartFailed({issue: 9}, 'removeLabel 500 busy'));
    });

    it('passes over an issue with an executor fire still open, and starts the next', async () => {
      const h = await chained({chain: {...FIRE, maxInFlight: 2}, github: {issues: structuredClone(HELD), searchByQuery: true}});
      await h.store.append({kind: 'fire', issue: 9, routine: 'run-m', outcome: OUTCOME_FIRED});
      await h.post('/runs/finish', FINISH_7);
      expect(h.store.rows.filter(row => row.kind === 'fire' && row.delivery_id?.startsWith(CHAIN_DELIVERY_PREFIX)).map(row => row.issue)).toEqual([8]);
    });

    it('passes over an entry of the hook whose issue lacks the run label', async () => {
      const issues = {...structuredClone(HELD), 12: queued('2026-12-07T00:00:00Z')};
      const h = await chained({chain: FIRE, github: {issues, searchByQuery: true}, hooks: {chainQueue: async () => [{issue: 12}, {issue: 9}]}});
      await h.post('/runs/finish', FINISH_7);
      expect(h.store.rows.filter(row => row.kind === 'fire' && row.delivery_id?.startsWith(CHAIN_DELIVERY_PREFIX)).map(row => row.issue)).toEqual([9]);
    });

    it('at the quota, keeps the run label of a labelled run and puts the chain label on, with no comment', async () => {
      const h = await chained({chain: FIRE, quota: {fires: 1, windowHours: 5}, github: {issues: {7: QUEUE[7], 8: {...QUEUE[7]}}, searchByQuery: true}});
      await h.send('issues', labeled({issue: 8}));
      expect(h.github.calls.filter(call => call.method !== 'issue' && call.method !== 'comments' && call.method !== 'search' && (call.args[0] as number) === 8)).toEqual([
        {method: 'addLabel', args: [8, 'queued']}
      ]);
    });

    it('at the quota inside a chain start, puts the chain label back and keeps the run label', async () => {
      const h = await chained({chain: FIRE, quota: {fires: 2, windowHours: 5}, github: {issues: structuredClone(HELD), searchByQuery: true}});
      const count = vi.spyOn(h.store, 'countFires');
      count.mockResolvedValueOnce(0).mockResolvedValue(5);
      await h.post('/runs/finish', FINISH_7);
      expect(fired(h)).toEqual([]);
      expect(lastRow(h.store)).toMatchObject({kind: 'skip', issue: 9, outcome: 'quota: 2 fires in 5 h'});
      expect((await h.github.issue(9)).data?.labels).toEqual(['autonomy-run', 'M', 'queued']);
    });
  });
});
