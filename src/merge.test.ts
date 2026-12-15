import {describe, expect, it} from 'vitest';
import {type DispatcherConfig, type DispatcherConfigInput, readConfig} from './config';
import type {CheckRun, GithubComment, WorkflowRun} from './github/api';
import type {IssueThread} from './holds';
import {checksState, type MergeReading, type MergeResult, mergeNext, mergeVerdict, pullVerdict, workflowRun, workflowState} from './merge';
import {githubIssue, githubPullRequest} from './testing';

const MERGE_INPUT: NonNullable<DispatcherConfigInput['merge']> = {base: 'main', classes: {S: true, M: /^Verdict: satisfied$/m}, checks: ['test']};
const INPUT: DispatcherConfigInput = {
  repository: {owner: 'owner', name: 'repo'},
  labels: {run: 'autonomy-run', notReady: ['not-ready']},
  routines: {executor: {S: 'run-s', M: 'run-m'}},
  targets: () => null,
  merge: MERGE_INPUT
};

function configOf(input: Partial<DispatcherConfigInput> = {}): DispatcherConfig {
  const read = readConfig({...INPUT, ...input});
  if(!('config' in read)) throw new Error(read.invalid.join(', '));
  return read.config;
}

const CONFIG = configOf();

/** A run of a check, completed and green unless told otherwise. */
function run(name: string, conclusion = 'success', status = 'completed'): CheckRun {
  return {name, status, conclusion};
}

/** Issue 7 of class S, open and trusted, with a plan that names no gate. */
function thread(fields: Parameters<typeof githubIssue>[0] = {}, comments: GithubComment[] = []): IssueThread {
  return {issue: githubIssue({number: 7, body: 'Plan.\n\nGates: none.', authorAssociation: 'OWNER', labels: ['S'], ...fields}), comments};
}

/** A candidate that merges, with what differs. */
function candidate(fields: Partial<MergeReading> = {}): MergeReading {
  return {pull: githubPullRequest({number: 20, branch: '7-thing', headSha: 'abc', base: 'main', sameRepository: true}), thread: thread(), checks: 'success', ...fields};
}

describe('checksState', () => {
  it.each<[string, CheckRun[], number | undefined, readonly string[], string]>([
    ['every run green and the required one there', [run('test'), run('lint', 'skipped'), run('docs', 'neutral')], undefined, ['test'], 'success'],
    ['a run that failed', [run('test'), run('lint', 'failure')], undefined, ['test'], 'failure'],
    ['a run cancelled', [run('test'), run('lint', 'cancelled')], undefined, ['test'], 'failure'],
    ['a required run skipped', [run('test', 'skipped')], undefined, ['test'], 'failure'],
    ['a run still in progress', [run('test'), run('lint', '', 'in_progress')], undefined, ['test'], 'pending'],
    ['a required run queued', [run('test', '', 'queued')], undefined, ['test'], 'pending'],
    ['a failure beside a pending run', [run('test', '', 'queued'), run('lint', 'failure')], undefined, ['test'], 'failure'],
    ['no run', [], undefined, ['test'], 'missing'],
    ['a required run not created yet', [run('lint')], undefined, ['test'], 'missing'],
    ['more runs than one page read', [run('test')], 101, ['test'], 'failure']
  ])('answers %s', (_name, runs, total, required, expected) => {
    expect(checksState({total: total ?? runs.length, runs}, required)).toBe(expected);
  });
});

describe('pullVerdict', () => {
  it('answers the issue the branch delivers', () => {
    expect(pullVerdict(candidate().pull, CONFIG)).toEqual({eligible: true, issue: 7});
  });

  it.each<[string, Parameters<typeof githubPullRequest>[0], string]>([
    ['a draft', {draft: true}, 'draft'],
    ['another base', {base: 'develop'}, 'base develop'],
    ['a fork', {sameRepository: false}, 'branch of a fork'],
    ['a branch that names no issue', {branch: 'feature/x'}, 'branch names no issue'],
    ['a pull request for a person', {labels: ['human']}, 'pr carries human'],
    ['a pull request not ready', {labels: ['not-ready']}, 'pr carries not-ready'],
    ['a body that closes another issue', {body: 'Closes #7\nCloses #9'}, 'closes #9']
  ])('refuses %s', (_name, fields, reason) => {
    expect(pullVerdict({...candidate().pull, ...fields}, CONFIG)).toEqual({eligible: false, reason});
  });

  it('accepts a body that closes only its own issue', () => {
    expect(pullVerdict({...candidate().pull, body: 'Closes #7'}, CONFIG)).toEqual({eligible: true, issue: 7});
  });

  it('refuses every pull request of a configuration with no merge', () => {
    expect(pullVerdict(candidate().pull, configOf({merge: undefined}))).toEqual({eligible: false, reason: 'no merge configured'});
  });
});

describe('mergeVerdict', () => {
  it('accepts an S with no mark', () => {
    expect(mergeVerdict(candidate(), CONFIG)).toEqual({eligible: true, issueClass: 'S'});
  });

  it('accepts an M whose body carries its mark', () => {
    const pull = {...candidate().pull, body: 'Review.\nVerdict: satisfied\nDone.'};
    expect(mergeVerdict(candidate({pull, thread: thread({labels: ['M']})}), CONFIG)).toEqual({eligible: true, issueClass: 'M'});
  });

  it.each<[string, Partial<MergeReading>, string]>([
    ['a draft', {pull: {...candidate().pull, draft: true}}, 'draft'],
    ['an issue that is a pull request', {thread: thread({pull: true})}, 'issue #7 is a pull request'],
    ['an issue closed', {thread: thread({open: false})}, 'issue #7 closed'],
    ['an issue assigned', {thread: thread({assigned: true, assignees: ['alice']})}, 'issue #7 assigned'],
    ['an issue with no class', {thread: thread({labels: []})}, 'issue #7 has not one class'],
    ['an issue with two classes', {thread: thread({labels: ['S', 'M']})}, 'issue #7 has not one class'],
    ['a class it does not merge', {thread: thread({labels: ['L']})}, 'class L not merged'],
    ['an issue for a person', {thread: thread({labels: ['S', 'human']})}, 'issue #7 carries human'],
    ['an issue not ready', {thread: thread({labels: ['S', 'not-ready']})}, 'issue #7 carries not-ready'],
    ['an issue a trusted stop mark stopped', {thread: thread({}, [{body: '<!-- trellis:stopped -->\nenough', author: 'alice', authorAssociation: 'MEMBER', createdAt: ''}])}, 'issue #7 stopped'],
    ['a plan with a gate', {thread: thread({body: 'Plan.\n\nGates: deploy'})}, 'gate: deploy'],
    ['a gate an amendment adds', {thread: thread({}, [{body: '## Amendment (2026-12-01)\n\nGates: migration', author: 'alice', authorAssociation: 'MEMBER', createdAt: ''}])}, 'gate: migration'],
    ['a plan with no Gates line', {thread: thread({body: 'Plan.'})}, 'no trusted Gates line'],
    ['a plan nobody trusted wrote', {thread: thread({authorAssociation: 'NONE'})}, 'no trusted Gates line'],
    ['an M without its mark', {thread: thread({labels: ['M']})}, 'no mark of class M'],
    ['checks pending', {checks: 'pending'}, 'checks pending'],
    ['checks failed', {checks: 'failure'}, 'checks failure'],
    ['checks missing', {checks: 'missing'}, 'checks missing']
  ])('refuses %s', (_name, fields, reason) => {
    expect(mergeVerdict(candidate(fields), CONFIG)).toEqual({eligible: false, reason});
  });

  it('ignores a stop mark nobody trusted wrote', () => {
    expect(mergeVerdict(candidate({thread: thread({}, [{body: '<!-- trellis:stopped -->', author: 'outsider', authorAssociation: 'NONE', createdAt: ''}])}), CONFIG).eligible).toBe(true);
  });

  it('refuses a thread of another issue than the branch names', () => {
    expect(mergeVerdict(candidate({thread: thread({number: 8})}), CONFIG)).toEqual({eligible: false, reason: 'thread of #8, branch of #7'});
  });
});

describe('merge.label', () => {
  const LABELLED = configOf({merge: {...MERGE_INPUT, label: 'agent'}});

  it('refuses a pull request without the label, before any read', () => {
    expect(pullVerdict(candidate().pull, LABELLED)).toEqual({eligible: false, reason: 'pr lacks agent'});
  });

  it('accepts one that carries it', () => {
    expect(pullVerdict({...candidate().pull, labels: ['agent']}, LABELLED)).toEqual({eligible: true, issue: 7});
  });

  it('asks for no label without the key', () => {
    expect(pullVerdict({...candidate().pull, labels: []}, CONFIG).eligible).toBe(true);
  });
});

describe('merge.claimedBy', () => {
  const CLAIMED = configOf({merge: {...MERGE_INPUT, claimedBy: ['alice', 'bob']}});

  it('accepts an issue assigned only to logins that claim a run, in any case', () => {
    expect(mergeVerdict(candidate({thread: thread({assigned: true, assignees: ['Alice', 'bob']})}), CLAIMED)).toEqual({eligible: true, issueClass: 'S'});
  });

  it('refuses one assigned to a login outside them', () => {
    expect(mergeVerdict(candidate({thread: thread({assigned: true, assignees: ['alice', 'outsider']})}), CLAIMED)).toEqual({eligible: false, reason: 'issue #7 assigned'});
  });

  it('refuses any assigned issue without the key', () => {
    expect(mergeVerdict(candidate({thread: thread({assigned: true, assignees: ['alice']})}), CONFIG)).toEqual({eligible: false, reason: 'issue #7 assigned'});
  });
});

/** A run of a workflow on the head, completed and green unless told otherwise. */
function workflow(id: number, fields: Partial<WorkflowRun> = {}): WorkflowRun {
  return {id, name: 'Check', event: 'pull_request', status: 'completed', conclusion: 'success', createdAt: `2026-12-01T10:0${id}:00Z`, ...fields};
}

describe('workflowRun', () => {
  it('picks the latest run of the name', () => {
    expect(workflowRun([workflow(1), workflow(3), workflow(2)], 'Check')?.id).toBe(3);
  });

  it('breaks a tie of moments by id', () => {
    expect(workflowRun([workflow(4, {createdAt: 'x'}), workflow(5, {createdAt: 'x'})], 'Check')?.id).toBe(5);
  });

  it('passes over a later run cancelled or skipped while another remains', () => {
    expect(workflowRun([workflow(1), workflow(2, {conclusion: 'cancelled'}), workflow(3, {conclusion: 'skipped', event: 'push'})], 'Check')?.id).toBe(1);
  });

  it('keeps a cancelled run when it is the only one', () => {
    expect(workflowRun([workflow(2, {conclusion: 'cancelled'})], 'Check')?.id).toBe(2);
  });

  it('keeps a run in progress, which has no conclusion yet', () => {
    expect(workflowRun([workflow(1), workflow(2, {status: 'in_progress', conclusion: ''})], 'Check')?.id).toBe(2);
  });

  it('ignores the runs of other names, and answers undefined with none', () => {
    expect(workflowRun([workflow(1, {name: 'Deploy'})], 'Check')).toBeUndefined();
  });
});

describe('workflowState', () => {
  it.each<[string, WorkflowRun | undefined, CheckRun[], number | undefined, string]>([
    ['no run', undefined, [], undefined, 'missing'],
    ['every required job green, another skipped', workflow(1), [run('test'), run('e2e', 'skipped')], undefined, 'success'],
    ['a required job skipped', workflow(1), [run('test', 'skipped')], undefined, 'failure'],
    ['a job that failed', workflow(1), [run('test'), run('e2e', 'failure')], undefined, 'failure'],
    ['a job still running', workflow(1, {status: 'in_progress', conclusion: ''}), [run('test'), run('e2e', '', 'in_progress')], undefined, 'pending'],
    ['a required job not listed while the run goes on', workflow(1, {status: 'in_progress', conclusion: ''}), [run('lint')], undefined, 'pending'],
    ['a required job not listed once the run completed', workflow(1), [run('lint')], undefined, 'missing'],
    ['every listed job green while the run goes on, a later job not listed yet', workflow(1, {status: 'in_progress', conclusion: ''}), [run('test')], undefined, 'pending'],
    ['more jobs than one page read', workflow(1), [run('test')], 101, 'failure']
  ])('answers %s', (_name, picked, jobs, total, expected) => {
    expect(workflowState(picked, {total: total ?? jobs.length, runs: jobs}, ['test'])).toBe(expected);
  });
});

describe('mergeNext', () => {
  const refusal = (extra: object): MergeResult => ({ok: false, reason: 'r', ...extra} as MergeResult);

  it('reads next, and then as its deprecated alias', () => {
    expect(mergeNext(refusal({next: 'wait'}))).toBe('wait');
    expect(mergeNext(refusal({next: 'retry'}))).toBe('retry');
    expect(mergeNext(refusal({then: 'wait'}))).toBe('wait');
    expect(mergeNext(refusal({then: 'retry'}))).toBe('retry');
  });

  it('reads next when both are given and differ', () => {
    expect(mergeNext(refusal({next: 'retry', then: 'wait'}))).toBe('retry');
    expect(mergeNext(refusal({next: 'wait', then: 'retry'}))).toBe('wait');
  });

  it('falls back to then only when next is absent or undefined', () => {
    expect(mergeNext(refusal({next: undefined, then: 'wait'}))).toBe('wait');
    expect(mergeNext(refusal({next: 'bogus', then: 'wait'}))).toBeUndefined();
  });

  it('answers nothing for a refusal with neither, an unknown value, or a merge', () => {
    expect(mergeNext(refusal({}))).toBeUndefined();
    expect(mergeNext(refusal({next: 'bogus'}))).toBeUndefined();
    expect(mergeNext(refusal({then: 'bogus'}))).toBeUndefined();
    expect(mergeNext({ok: true, next: 'wait'} as unknown as MergeResult)).toBeUndefined();
  });
});
