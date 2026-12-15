import {describe, expect, it} from 'vitest';
import {type DispatcherConfig, type DispatcherConfigInput, readConfig} from './config';
import type {CheckRun, GithubComment} from './github/api';
import type {IssueThread} from './holds';
import {checksState, type MergeCandidate, mergeVerdict, pullVerdict} from './merge';
import {githubIssue, githubPullRequest} from './testing';

const INPUT: DispatcherConfigInput = {
  repository: {owner: 'owner', name: 'repo'},
  labels: {run: 'autonomy-run', notReady: ['not-ready']},
  routines: {executor: {S: 'run-s', M: 'run-m'}},
  targets: () => null,
  merge: {base: 'main', classes: {S: true, M: /^Verdict: satisfied$/m}, checks: ['test']}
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
function candidate(fields: Partial<MergeCandidate> = {}): MergeCandidate {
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

  it.each<[string, Partial<MergeCandidate>, string]>([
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
