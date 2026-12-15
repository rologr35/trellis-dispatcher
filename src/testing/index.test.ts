import {describe, expect, it} from 'vitest';
import {GithubApi} from '../github/api';
import {verifySignature} from '../github/webhook';
import {FakeGithub, githubPullRequest, recordingFetch, signedWebhook} from './index';

const OPTIONS = {repository: {owner: 'owner', name: 'repo'}, userAgent: 'trellis-dispatcher-test'};

describe('FakeGithub', () => {
  it('answers from its data and records each call in order', async () => {
    const github = new FakeGithub({issues: {7: {title: 'feat: seven', labels: ['M']}}, comments: {7: [{body: 'hi', author: 'alice', authorAssociation: 'MEMBER', createdAt: ''}]}});
    expect((await github.issue(7)).data).toMatchObject({number: 7, title: 'feat: seven', labels: ['M'], open: true});
    expect(await github.issue(8)).toMatchObject({ok: false, status: 404});
    expect((await github.comments(7)).data).toHaveLength(1);
    await github.addLabel(7, 'autonomy-run');
    await github.comment(7, 'held');
    expect(github.calls).toEqual([
      {method: 'issue', args: [7]},
      {method: 'issue', args: [8]},
      {method: 'comments', args: [7]},
      {method: 'addLabel', args: [7, 'autonomy-run']},
      {method: 'comment', args: [7, 'held']}
    ]);
  });

  it('fails the methods it is told to, a 401 as an invalid credential', async () => {
    const github = new FakeGithub({failing: {addLabel: 401, removeLabel: 500}});
    expect(await github.addLabel(1, 'x')).toMatchObject({ok: false, status: 401, invalidCredential: true});
    expect(await github.removeLabel(1, 'x')).toMatchObject({ok: false, status: 500});
    expect((await github.removeLabel(1, 'x')).invalidCredential).toBe(false);
  });

  it('answers the open pull requests of a base and the check runs of a head, recording each call', async () => {
    const runs = {total: 1, runs: [{name: 'test', status: 'completed', conclusion: 'success'}]};
    const github = new FakeGithub({pullRequests: [{number: 20, branch: '7-x'}, {number: 21, base: 'develop'}], checkRuns: {abc: runs}});
    expect((await github.openPullRequests('main')).data).toEqual([githubPullRequest({number: 20, branch: '7-x'})]);
    expect((await github.checkRuns('abc')).data).toEqual(runs);
    expect((await github.checkRuns('def')).data).toEqual({total: 0, runs: []});
    expect(github.calls).toEqual([
      {method: 'openPullRequests', args: ['main']},
      {method: 'checkRuns', args: ['abc']},
      {method: 'checkRuns', args: ['def']}
    ]);
  });

  it('fails the reads of the merge it is told to', async () => {
    const github = new FakeGithub({failing: {checkRuns: 403, openPullRequests: 500}});
    expect(await github.checkRuns('abc')).toMatchObject({ok: false, status: 403, invalidCredential: true});
    expect(await github.openPullRequests('main')).toMatchObject({ok: false, status: 500});
  });

  it('flags a 403 as an invalid credential, unless the failure says otherwise', async () => {
    const github = new FakeGithub({failing: {comment: 403, addLabel: {status: 403, invalidCredential: false}}});
    expect(await github.comment(1, 'x')).toMatchObject({ok: false, status: 403, invalidCredential: true});
    expect((await github.addLabel(1, 'x')).invalidCredential).toBe(false);
  });

  it('answers a 404 for a label not on an issue it knows, as its labels change', async () => {
    const github = new FakeGithub({issues: {7: {labels: ['M']}}});
    expect(await github.removeLabel(7, 'autonomy-run')).toMatchObject({ok: false, status: 404, invalidCredential: false});
    expect((await github.removeLabel(7, 'M')).ok).toBe(true);
    expect((await github.removeLabel(7, 'M')).status).toBe(404);
    await github.addLabel(7, 'autonomy-run');
    expect((await github.issue(7)).data?.labels).toEqual(['autonomy-run']);
    expect((await github.removeLabel(7, 'autonomy-run')).ok).toBe(true);
  });

  it('reads an issue added to its data after it was built, and keeps a close', async () => {
    const data: {issues: Record<number, {labels?: string[];}>;} = {issues: {}};
    const github = new FakeGithub(data);
    data.issues[8] = {labels: ['autonomy-run']};
    expect((await github.issue(8)).data?.labels).toEqual(['autonomy-run']);
    expect((await github.removeLabel(8, 'autonomy-run')).ok).toBe(true);
    expect((await github.issue(8)).data?.labels).toEqual([]);
    await github.close(8);
    expect((await github.issue(8)).data?.open).toBe(false);
  });

  it('flags the object form of a 401 or 403 unless told otherwise', async () => {
    const github = new FakeGithub({failing: {comment: {status: 403}}});
    expect((await github.comment(1, 'x')).invalidCredential).toBe(true);
  });
});

describe('FakeGithub search', () => {
  const issues = {
    3: {labels: ['queued', 'M'], createdAt: '2026-12-03T00:00:00Z'},
    1: {labels: ['queued', 'M'], createdAt: '2026-12-05T00:00:00Z'},
    2: {labels: ['queued', 'autonomy-run'], createdAt: '2026-12-01T00:00:00Z'},
    4: {labels: ['queued'], createdAt: '2026-12-02T00:00:00Z', open: false},
    5: {labels: ['M'], createdAt: '2026-12-04T00:00:00Z'}
  };

  it('answers the search data as given without searchByQuery', async () => {
    const github = new FakeGithub({issues, search: [{number: 9}]});
    expect((await github.search('label:"queued"')).data?.map(each => each.number)).toEqual([9]);
  });

  it('answers by the labels of the query with searchByQuery, the open issues only, oldest first when it sorts so', async () => {
    const github = new FakeGithub({issues, searchByQuery: true});
    expect((await github.search('is:issue is:open label:"queued" -label:"autonomy-run" sort:created-asc')).data?.map(each => each.number)).toEqual([3, 1]);
    expect((await github.search('is:issue is:open label:"queued" label:"autonomy-run"')).data?.map(each => each.number)).toEqual([2]);
    expect((await github.search('is:issue is:open label:queued -label:M')).data?.map(each => each.number)).toEqual([2]);
  });

  it('answers the labels as the calls left them', async () => {
    const github = new FakeGithub({issues, searchByQuery: true});
    await github.removeLabel(3, 'queued');
    expect((await github.search('is:issue is:open label:"queued" -label:"autonomy-run" sort:created-asc')).data?.map(each => each.number)).toEqual([1]);
  });
});

describe('recordingFetch', () => {
  it('answers a real GithubApi from fixtures and records each URL and method', async () => {
    const fetch = recordingFetch([{method: 'GET', path: '/repos/owner/repo/issues/7', body: {number: 7, title: 'seven', state: 'open'}}]);
    const api = new GithubApi('token', fetch, OPTIONS);
    expect((await api.issue(7)).data).toMatchObject({number: 7, title: 'seven'});
    expect(await api.addLabel(7, 'autonomy-run')).toMatchObject({ok: false, status: 404});
    expect(fetch.requests).toEqual([
      {url: 'https://api.github.com/repos/owner/repo/issues/7', method: 'GET'},
      {url: 'https://api.github.com/repos/owner/repo/issues/7/labels', method: 'POST', body: '{"labels":["autonomy-run"]}'}
    ]);
    expect(fetch.requests.some(each => /\/merge$|\/graphql$/.test(new URL(each.url).pathname))).toBe(false);
  });

  it('matches a pattern and answers its status', async () => {
    const fetch = recordingFetch([{path: /\/comments$/, status: 201, body: {}}]);
    expect((await fetch('https://api.github.com/repos/owner/repo/issues/7/comments', {method: 'POST', body: '{}'})).status).toBe(201);
  });
});

describe('recordingFetch fixtures', () => {
  it('matches a global pattern on every request, not every other one', async () => {
    const fetch = recordingFetch([{path: /\/issues\/\d+$/g, body: {}}]);
    expect((await fetch('https://api.github.com/repos/owner/repo/issues/1')).status).toBe(200);
    expect((await fetch('https://api.github.com/repos/owner/repo/issues/1')).status).toBe(200);
  });

  it('answers a status with no body, as a 204, without a body', async () => {
    const fetch = recordingFetch([{method: 'DELETE', path: '/repos/owner/repo/issues/1/labels/x', status: 204}]);
    const api = new GithubApi('token', fetch, OPTIONS);
    expect(await api.removeLabel(1, 'x')).toMatchObject({ok: true, status: 204});
  });
});

describe('signedWebhook', () => {
  it('builds a delivery the webhook verification accepts, with its event and delivery headers', async () => {
    const request = await signedWebhook({secret: 'shh', event: 'issues', delivery: 'd-1', payload: {action: 'labeled'}});
    expect(request.method).toBe('POST');
    expect(request.headers.get('X-GitHub-Event')).toBe('issues');
    expect(request.headers.get('X-GitHub-Delivery')).toBe('d-1');
    const body = await request.text();
    expect(body).toBe('{"action":"labeled"}');
    expect(await verifySignature('shh', body, request.headers.get('X-Hub-Signature-256'))).toBe(true);
    expect(await verifySignature('other', body, request.headers.get('X-Hub-Signature-256'))).toBe(false);
  });
});
