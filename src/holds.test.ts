import {afterEach, describe, expect, it, vi} from 'vitest';
import {type DispatcherConfig, type DispatcherConfigInput, readConfig} from './config';
import {HOLD_GATE, HOLD_NO_GATES, HOLD_WAITING} from './events';
import type {GithubComment} from './github/api';
import {holdOf, type HoldContext, holdRun, type IssueThread, namedGates, OUTCOME_UNTRUSTED, readThread} from './holds';
import {messages} from './messages';
import type {Notifier} from './notifier';
import {FakeGithub, type FakeGithubData, githubIssue} from './testing';

const INPUT: DispatcherConfigInput = {
  repository: {owner: 'owner', name: 'repo'},
  labels: {run: 'autonomy-run', notReady: ['not-ready', 'blocked']},
  routines: {executor: {S: 'run-s', M: 'run-m'}},
  targets: () => null
};

function configOf(input: Partial<DispatcherConfigInput> = {}): DispatcherConfig {
  const read = readConfig({...INPUT, ...input});
  if(!('config' in read)) throw new Error(read.invalid.join(', '));
  return read.config;
}

/** A notifier that keeps what it was asked to send. */
function recordingNotifier(): Notifier & {sent: string[];} {
  const sent: string[] = [];
  return {sent, send: async (message: string) => {
    sent.push(message);
    return {ok: true};
  }};
}

/** A trusted comment. */
function comment(body: string, authorAssociation = 'MEMBER'): GithubComment {
  return {body, author: 'alice', authorAssociation, createdAt: ''};
}

/** Issue 7, its body by an owner, with the comments given. */
function thread(body: string, comments: GithubComment[] = [], authorAssociation = 'OWNER'): IssueThread {
  return {issue: githubIssue({number: 7, body, authorAssociation, labels: ['autonomy-run', 'M']}), comments};
}

function contextOf(data: FakeGithubData = {}, config = configOf()): HoldContext & {github: FakeGithub; notifier: ReturnType<typeof recordingNotifier>;} {
  return {config, github: new FakeGithub({issues: {7: {labels: ['autonomy-run', 'M']}}, ...data}), messages: messages(config), notifier: recordingNotifier()};
}

const PLAN = 'The plan.\n\nGates: none.';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readThread', () => {
  it('reads the issue and its comments', async () => {
    const github = new FakeGithub({issues: {7: {body: PLAN}}, comments: {7: [comment('hi')]}});
    const read = await readThread(github, 7);
    expect(read).toEqual({ok: true, thread: {issue: expect.objectContaining({number: 7, body: PLAN}), comments: [comment('hi')]}});
  });

  it('answers the status of a read that failed', async () => {
    expect(await readThread(new FakeGithub({issues: {7: {}}, failing: {comments: 502}}), 7)).toEqual({ok: false, reason: 'thread unreadable: 502'});
    expect(await readThread(new FakeGithub(), 7)).toEqual({ok: false, reason: 'thread unreadable: 404'});
  });

  it('flags a read refused for its credential', async () => {
    expect(await readThread(new FakeGithub({issues: {7: {}}, failing: {issue: 401}}), 7)).toEqual({ok: false, reason: 'thread unreadable: 401', invalidCredential: true});
    expect(await readThread(new FakeGithub({issues: {7: {}}, failing: {comments: 403}}), 7)).toEqual({ok: false, reason: 'thread unreadable: 403', invalidCredential: true});
  });
});

describe('the trust of a plan', () => {
  it('holds an outsider body with no trusted amendment as untrusted, writing nothing', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread(PLAN, [comment('## Amendment (2026-12-07): mine\n\nGates: none.', 'NONE')], 'NONE'), ctx)).toEqual({outcome: OUTCOME_UNTRUSTED});
    expect(ctx.github.calls).toEqual([]);
  });

  it('fires an outsider body that a trusted amendment carries', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread('Run this', [comment('## Amendment (2026-12-07): the plan\n\nGates: none.')], 'NONE'), ctx)).toBeNull();
  });

  it('counts a comment whose first line matches amendmentHeading as an amendment, and only then', async () => {
    const bold = thread('Run this', [comment('**Amendment (2026-12-07)**: the plan\n\nGates: none.')], 'NONE');
    expect(await holdOf(bold, contextOf())).toEqual({outcome: OUTCOME_UNTRUSTED});
    const withOption = configOf({amendmentHeading: /^(?:#{1,6}[ \t]+|\*\*)Amendment\b/i});
    expect(await holdOf(bold, contextOf({}, withOption))).toBeNull();
    expect(await holdOf(thread('Run this', [comment('## Amendment (2026-12-07): the plan\n\nGates: none.')], 'NONE'), contextOf({}, withOption))).toBeNull();
  });

  it('does not count a comment that is not an amendment as carrying the plan', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread('Run this', [comment('Looks good.\n\nGates: none.')], 'NONE'), ctx)).toEqual({outcome: OUTCOME_UNTRUSTED});
  });
});

describe('the gate hold', () => {
  it('fires a plan whose Gates line names none', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread(PLAN), ctx)).toBeNull();
    expect(await holdOf(thread('- **Gates**: none'), ctx)).toBeNull();
    expect(await holdOf(thread('- **Gates:** none'), ctx)).toBeNull();
    expect(ctx.github.calls).toEqual([]);
  });

  it('fires a Spanish plan whose Gates line says ninguno', async () => {
    const ctx = contextOf({}, configOf({locale: 'es'}));
    expect(await holdOf(thread('El plan.\n\nGates: ninguno.'), ctx)).toBeNull();
  });

  it('holds a gate named in the body, taking the run label off with its comment', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread('Gates: money'), ctx)).toEqual({outcome: `${HOLD_GATE}money`});
    expect(ctx.github.calls).toEqual([
      {method: 'removeLabel', args: [7, 'autonomy-run']},
      {method: 'comment', args: [7, ctx.messages.gateHold(['money'])]}
    ]);
  });

  it('holds a gate named in a trusted amendment, every line counted', async () => {
    const ctx = contextOf();
    const amended = thread(PLAN, [comment('## Amendment (2026-12-07): more\n\nGates: deploy\nGates:')]);
    expect(await holdOf(amended, ctx)).toEqual({outcome: `${HOLD_GATE}deploy; `});
  });

  it.each(['none*', '*none', '**none**', '_none_', '**none**.', 'none_'])('holds the malformed value %s, never reading it as none', async (value) => {
    const ctx = contextOf();
    expect(await holdOf(thread(`Gates: ${value}`), ctx)).toEqual({outcome: `${HOLD_GATE}${value}`});
  });

  it.each(['none (no migration)', 'none. No migration, no secret.', 'none (see section 2. Details)', '`none`', 'None (a reason (nested))'])('reads %s as none, as trellis issue check does', async (value) => {
    expect(await holdOf(thread(`Gates: ${value}`), contextOf())).toBeNull();
  });

  it.each(['ninguno (sin migración)', 'nada.', 'ninguna. Sin migración.'])('reads the Spanish %s as none', async (value) => {
    expect(await holdOf(thread(`Gates: ${value}`), contextOf({}, configOf({locale: 'es'})))).toBeNull();
  });

  it('reads only the none words noGates gives, the tail still read as trellis reads it', async () => {
    const narrow = contextOf({}, configOf({locale: 'es', noGates: /^ninguno$/i}));
    expect(await holdOf(thread('Gates: ninguno (sin migración)'), narrow)).toBeNull();
    expect(await holdOf(thread('Gates: Ninguno. Sin migración.'), narrow)).toBeNull();
    expect(await holdOf(thread('Gates: nada'), contextOf({}, configOf({locale: 'es', noGates: /^ninguno$/i})))).toEqual({outcome: `${HOLD_GATE}nada`});
    expect(await holdOf(thread('Gates: ninguna (x)'), contextOf({}, configOf({locale: 'es', noGates: /^ninguno$/i})))).toEqual({outcome: `${HOLD_GATE}ninguna (x)`});
  });

  it.each(['deploy (prod)', 'none, deploy', 'none and deploy', 'none(reason)', 'none (', 'none ()', 'deploy. none'])('still holds %s, reported as written', async (value) => {
    expect(await holdOf(thread(`Gates: ${value}`), contextOf())).toEqual({outcome: `${HOLD_GATE}${value}`});
  });

  it('reports a gate by the name the plan wrote', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread('Gates: __init__'), ctx)).toEqual({outcome: `${HOLD_GATE}__init__`});
  });

  it('ignores a Gates line in an outsider comment', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread(PLAN, [comment('## Amendment (2026-12-07): mine\n\nGates: money', 'NONE')]), ctx)).toBeNull();
  });
});

describe('the plan hold', () => {
  it('holds a plan with no Gates line, with the first not-ready label', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread('The plan.'), ctx)).toEqual({outcome: HOLD_NO_GATES});
    expect(HOLD_NO_GATES).toBe('plan incomplete: 1 item, no Gates line');
    expect(ctx.github.calls).toEqual([
      {method: 'removeLabel', args: [7, 'autonomy-run']},
      {method: 'addLabel', args: [7, 'not-ready']},
      {method: 'comment', args: [7, ctx.messages.planHold()]}
    ]);
  });
});

describe('the dependency hold', () => {
  it('holds an open dependency', async () => {
    const ctx = contextOf({issues: {7: {labels: ['autonomy-run']}, 3: {open: true}, 4: {open: false}}});
    expect(await holdOf(thread(`Depends on: #3, #4\n\n${PLAN}`), ctx)).toEqual({outcome: `${HOLD_WAITING}#3`});
    expect(ctx.github.calls.filter(call => call.method !== 'issue')).toEqual([
      {method: 'removeLabel', args: [7, 'autonomy-run']},
      {method: 'comment', args: [7, ctx.messages.dependencyWait(['#3'])]}
    ]);
  });

  it('holds a dependency whose read fails, the safe side', async () => {
    const ctx = contextOf({failing: {issue: 502}});
    expect(await holdOf(thread(`Depends on: #3\n\n${PLAN}`), ctx)).toEqual({outcome: `${HOLD_WAITING}#3`});
  });

  it('ignores a dependency line in an outsider comment', async () => {
    const ctx = contextOf({issues: {7: {labels: ['autonomy-run']}, 3: {open: true}}});
    expect(await holdOf(thread(PLAN, [comment('Depends on: #3', 'NONE')]), ctx)).toBeNull();
  });

  it('does not hold an issue of another repository', async () => {
    const ctx = contextOf();
    expect(await holdOf(thread(`Depends on: other/repo#3\n\n${PLAN}`), ctx)).toBeNull();
    expect(ctx.github.calls).toEqual([]);
  });

  it('holds before the gates', async () => {
    const ctx = contextOf({issues: {7: {labels: ['autonomy-run']}, 3: {open: true}}});
    expect(await holdOf(thread('Depends on: #3\n\nGates: money'), ctx)).toEqual({outcome: `${HOLD_WAITING}#3`});
  });
});

describe('a hold that fails to write', () => {
  it('does not count a run label already taken off as a failure', async () => {
    const ctx = contextOf({issues: {7: {labels: ['M']}}});
    expect(await holdOf(thread('Gates: money'), ctx)).toEqual({outcome: `${HOLD_GATE}money`});
    expect(ctx.notifier.sent).toEqual([]);
  });

  it('logs, alerts and still holds, with the failures in the detail', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = contextOf({failing: {removeLabel: 500, comment: 403}});
    const hold = await holdOf(thread('Gates: money'), ctx);
    expect(hold).toEqual({outcome: `${HOLD_GATE}money`, detail: 'removeLabel 500 removeLabel failed; comment 403 comment failed'});
    expect(error).toHaveBeenCalledTimes(2);
    expect(ctx.notifier.sent).toEqual([ctx.messages.holdWriteFailed({issue: 7}, ['removeLabel 500 removeLabel failed', 'comment 403 comment failed'])]);
  });

  it('keeps the alert failure in the detail too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = contextOf({failing: {addLabel: 500}});
    ctx.notifier.send = async () => ({ok: false, error: 'down'});
    expect(await holdOf(thread('The plan.'), ctx)).toEqual({outcome: HOLD_NO_GATES, detail: 'addLabel 500 addLabel failed | alert failed: down'});
  });
});

describe('holdRun', () => {
  it('takes the run label off, puts the labels given and comments, in that order', async () => {
    const ctx = contextOf();
    expect(await holdRun(thread(PLAN), ctx, 'quota: 3 fires in 5 h', ['queued'], 'held')).toEqual({outcome: 'quota: 3 fires in 5 h'});
    expect(ctx.github.calls).toEqual([
      {method: 'removeLabel', args: [7, 'autonomy-run']},
      {method: 'addLabel', args: [7, 'queued']},
      {method: 'comment', args: [7, 'held']}
    ]);
  });

  it('writes no comment when given none', async () => {
    const ctx = contextOf();
    expect(await holdRun(thread(PLAN), ctx, 'quota: 3 fires in 5 h', ['queued'])).toEqual({outcome: 'quota: 3 fires in 5 h'});
    expect(ctx.github.calls.map(call => call.method)).toEqual(['removeLabel', 'addLabel']);
    expect(ctx.notifier.sent).toEqual([]);
  });

  it('keeps the run label when told to, and puts the labels given', async () => {
    const ctx = contextOf();
    expect(await holdRun(thread(PLAN), ctx, 'quota: 3 fires in 5 h', ['queued'], undefined, {keepRun: true})).toEqual({outcome: 'quota: 3 fires in 5 h'});
    expect(ctx.github.calls).toEqual([{method: 'addLabel', args: [7, 'queued']}]);
  });

  it('records a removal that failed first in its detail, alerted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ctx = contextOf({failing: {removeLabel: 500}});
    const held = await holdRun(thread(PLAN), ctx, 'quota: 1 fires in 1 h', ['queued']);
    expect(held.detail).toMatch(/^removeLabel 500/);
    expect(ctx.notifier.sent).toHaveLength(1);
  });
});

describe('namedGates', () => {
  const config = configOf();

  it.each<[string, IssueThread, string[] | null]>([
    ['none for a plan whose every line says none', thread('Plan.\n\nGates: none.'), []],
    ['the gate a line names', thread('Plan.\n\nGates: deploy'), ['deploy']],
    ['the gate a trusted amendment adds', thread('Plan.\n\nGates: none', [comment('## Amendment (2026-12-01)\n\nGates: migration')]), ['migration']],
    ['none when an untrusted comment adds a gate', thread('Plan.\n\nGates: none', [comment('## Amendment\n\nGates: deploy', 'NONE')]), []],
    ['null with no line', thread('Plan.'), null],
    ['null for a plan nobody trusted wrote', thread('Plan.\n\nGates: none', [], 'NONE'), null]
  ])('answers %s', (_name, issue, expected) => {
    expect(namedGates(issue, config)).toEqual(expected);
  });
});
