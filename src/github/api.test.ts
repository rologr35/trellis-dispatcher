import {beforeEach, describe, expect, it, vi} from 'vitest';
import {GithubApi, GithubPulls, refusesToken} from './api';

const TOKEN = 'github-token';
const OPTIONS = {repository: {owner: 'owner', name: 'repo'}, userAgent: 'trellis-dispatcher-test'};

/**
 * The url of a call, whichever of the three shapes fetch takes it in.
 * @param input - What the client passed
 * @returns The url
 */
function urlOf(input: RequestInfo | URL): string {
  if(typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

describe('the GitHub client of the dispatcher', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  let api: GithubApi;
  const lastCall = () => {
    const last = fetchMock.mock.calls.at(-1);
    if(!last) throw new Error('no call');
    const [url, init] = last;
    return {
      url: urlOf(url),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : JSON.parse(init.body as string) as unknown
    };
  };

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>(async () => Response.json({number: 12}));
    api = new GithubApi(TOKEN, fetchMock, OPTIONS);
  });

  it('reads an issue of its repository, with the token, the user agent and the headers GitHub asks for', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      number: 12,
      title: 'feat: the next step',
      body: 'Depends on: #11',
      state: 'open',
      labels: [{name: 'autonomy-run'}, {name: 'M'}],
      assignees: [{login: 'alice'}],
      user: {login: 'bob'},
      author_association: 'MEMBER',
      updated_at: '2026-10-06T12:00:00Z',
      created_at: '2026-10-01T09:00:00Z'
    }));
    expect((await api.issue(12)).data).toEqual({
      number: 12,
      title: 'feat: the next step',
      body: 'Depends on: #11',
      open: true,
      assigned: true,
      assignees: ['alice'],
      labels: ['autonomy-run', 'M'],
      author: 'bob',
      authorAssociation: 'MEMBER',
      pull: false,
      updatedAt: '2026-10-06T12:00:00Z',
      createdAt: '2026-10-01T09:00:00Z'
    });
    const call = lastCall();
    expect(call.url).toBe('https://api.github.com/repos/owner/repo/issues/12');
    expect(call.method).toBe('GET');
    expect(call.headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(call.headers.get('Accept')).toBe('application/vnd.github+json');
    expect(call.headers.get('User-Agent')).toBe('trellis-dispatcher-test');
  });

  it('reads an issue the API answered without labels, assignees, author or body', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({number: 13, state: 'closed'}));
    expect((await api.issue(13)).data).toEqual({
      number: 13,
      title: '',
      body: '',
      open: false,
      assigned: false,
      assignees: [],
      labels: [],
      author: '',
      authorAssociation: '',
      pull: false,
      updatedAt: '',
      createdAt: ''
    });
  });

  it('closes an issue as completed, or as not planned', async () => {
    await api.close(12);
    expect(lastCall()).toMatchObject({method: 'PATCH', url: 'https://api.github.com/repos/owner/repo/issues/12', body: {state: 'closed', state_reason: 'completed'}});
    await api.close(12, 'not_planned');
    expect(lastCall().body).toEqual({state: 'closed', state_reason: 'not_planned'});
  });

  it('adds one label without touching the others, and takes one off by its encoded name', async () => {
    await api.addLabel(12, 'autonomy-run');
    expect(lastCall()).toMatchObject({method: 'POST', url: 'https://api.github.com/repos/owner/repo/issues/12/labels', body: {labels: ['autonomy-run']}});
    await api.removeLabel(12, 'not ready');
    expect(lastCall()).toMatchObject({method: 'DELETE', url: 'https://api.github.com/repos/owner/repo/issues/12/labels/not%20ready'});
  });

  it('takes assignees off an issue, the logins in the body, with the token', async () => {
    await api.removeAssignees(12, ['alice', 'bob']);
    expect(lastCall()).toMatchObject({method: 'DELETE', url: 'https://api.github.com/repos/owner/repo/issues/12/assignees', body: {assignees: ['alice', 'bob']}});
    expect(lastCall().headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('comments on an issue, the same way for a pull request number', async () => {
    await api.comment(12, 'Claude session: https://claude.ai/code/abc');
    expect(lastCall()).toMatchObject({method: 'POST', url: 'https://api.github.com/repos/owner/repo/issues/12/comments', body: {body: 'Claude session: https://claude.ai/code/abc'}});
  });

  it('reads the comments of an issue oldest first, each with its author and association', async () => {
    fetchMock.mockResolvedValueOnce(Response.json([
      {body: 'first', user: {login: 'alice'}, author_association: 'OWNER', created_at: '2026-10-01T09:00:00Z'},
      {body: 'second', user: {login: 'outsider'}, author_association: 'NONE'},
      {}
    ]));
    expect((await api.comments(12)).data).toEqual([
      {body: 'first', author: 'alice', authorAssociation: 'OWNER', createdAt: '2026-10-01T09:00:00Z'},
      {body: 'second', author: 'outsider', authorAssociation: 'NONE', createdAt: ''},
      {body: '', author: '', authorAssociation: '', createdAt: ''}
    ]);
    expect(lastCall().url).toBe('https://api.github.com/repos/owner/repo/issues/12/comments?per_page=100&page=1');
  });

  it('walks the pages of a long thread, so its last comment is read', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(Array.from({length: 100}, (_, index) => ({body: `c${index}`}))));
    fetchMock.mockResolvedValueOnce(Response.json([{body: 'the last one'}]));
    const read = await api.comments(12);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastCall().url).toMatch(/&page=2$/);
    expect(read.data).toHaveLength(101);
    expect(read.data?.at(-1)?.body).toBe('the last one');
  });

  it('fails a thread longer than it reads rather than answer it without its last comments', async () => {
    fetchMock.mockImplementation(async () => Response.json(Array.from({length: 100}, () => ({body: 'x'}))));
    const read = await api.comments(12);
    expect(read).toMatchObject({ok: false, error: 'more than 1000 comments'});
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });

  it('searches its repository only, and marks a pull request the search answered as such', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      items: [
        {number: 12, state: 'open', labels: [{name: 'S'}]},
        {number: 14, state: 'open', pull_request: {url: 'https://api.github.com/pulls/14'}}
      ]
    }));
    const result = await api.search('is:issue is:open label:autonomy-run');
    const query = encodeURIComponent('repo:owner/repo is:issue is:open label:autonomy-run');
    expect(lastCall().url).toBe(`https://api.github.com/search/issues?q=${query}&per_page=100`);
    expect(result.data?.map(issue => [issue.number, issue.pull])).toEqual([[12, false], [14, true]]);
  });

  it('walks the pages a search asks for, stops at a short one, and reads when a pull request was merged', async () => {
    const full = Array.from({length: 100}, (_, index) => ({number: index + 1, pull_request: {merged_at: '2026-10-20T10:00:00Z'}}));
    fetchMock.mockResolvedValueOnce(Response.json({items: full}));
    fetchMock.mockResolvedValueOnce(Response.json({items: [{number: 101, pull_request: {merged_at: null}}]}));
    const result = await api.search('is:pr is:merged', 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastCall().url).toMatch(/&per_page=100&page=2$/);
    expect(result.data).toHaveLength(101);
    expect(result.data?.[0].mergedAt).toBe('2026-10-20T10:00:00Z');
    expect(result.data?.[100]).not.toHaveProperty('mergedAt');
  });

  it('answers a status the API refused with its reason, and never throws', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Resource not accessible by personal access token', {status: 403}));
    expect(await api.addLabel(12, 'autonomy-run')).toEqual({ok: false, status: 403, error: 'Resource not accessible by personal access token', invalidCredential: true});

    fetchMock.mockResolvedValueOnce(new Response('', {status: 502}));
    expect(await api.issue(12)).toEqual({ok: false, status: 502, error: 'HTTP 502', invalidCredential: false});

    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const failed = await api.issue(12);
    expect(failed).toMatchObject({ok: false, status: 0});
    expect(failed.error).toContain('network down');
  });

  it('answers a 2xx whose body is not JSON, or cannot be read, as a failure with its status, never throwing', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>proxy</html>', {status: 200}));
    expect(await api.issue(12)).toEqual({ok: false, status: 200, error: 'not JSON: <html>proxy</html>'});

    const broken = new Response('{}', {status: 200});
    broken.text = async () => {
      throw new Error('connection reset');
    };
    fetchMock.mockResolvedValueOnce(broken);
    expect(await api.issue(12)).toEqual({ok: false, status: 200, error: 'unreadable body: Error: connection reset'});
  });

  it('reads a payload of an unexpected shape as its empty values, never throwing', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({number: 1, assignees: {login: 'a'}, labels: [null]}));
    const read = await api.issue(1);
    expect(read).toMatchObject({ok: true, data: {assignees: [], assigned: false, labels: []}});
    fetchMock.mockResolvedValueOnce(Response.json({items: 'none'}));
    expect(await api.search('x')).toEqual({ok: true, status: 200, data: []});
    fetchMock.mockResolvedValueOnce(Response.json([null, {body: 'x'}]));
    expect((await api.comments(1)).data?.map(each => each.body)).toEqual(['', 'x']);
  });

  it('reads every 403 as a bad token but a rate limit, an archived repository or a locked issue', async () => {
    fetchMock.mockResolvedValueOnce(new Response('You have exceeded a secondary rate limit', {status: 403}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('{}', {status: 403, headers: {'x-ratelimit-remaining': '0'}}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('{}', {status: 403, headers: {'retry-after': '60'}}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('Repository was archived so is read-only.', {status: 403}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('Unable to create comment because issue is locked.', {status: 403}));
    expect((await api.comment(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('Resource protected by organization SAML enforcement.', {status: 403}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(true);
    fetchMock.mockResolvedValueOnce(new Response('{"message":"Although you appear to have the correct authorization credentials, the org organization has enabled OAuth App access restrictions"}', {status: 403}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(true);
    fetchMock.mockResolvedValueOnce(new Response('Unable to create comment because issue is locked.', {status: 403, headers: {'x-github-sso': 'partial-results; organizations=1'}}));
    expect((await api.comment(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.', {status: 403}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response('Bad credentials', {status: 401}));
    expect((await api.addLabel(1, 'x')).invalidCredential).toBe(true);
  });

  it('reads a thread of exactly a thousand comments whole', async () => {
    let page = 0;
    fetchMock.mockImplementation(async () => Response.json(++page <= 10 ? Array.from({length: 100}, () => ({body: 'x'})) : []));
    const read = await api.comments(12);
    expect(read.ok).toBe(true);
    expect(read.data).toHaveLength(1000);
  });

  it('answers a write GitHub accepted with no body', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, {status: 204}));
    expect(await api.removeLabel(12, 'autonomy-run')).toEqual({ok: true, status: 204, data: null});
  });

  it('never calls a merge, a branch update, a variable or GraphQL, whatever it is asked', async () => {
    fetchMock.mockImplementation(async () => Response.json({}));
    await api.issue(1);
    await api.comments(1);
    await api.close(1);
    await api.comment(1, 'x');
    await api.addLabel(1, 'x');
    await api.removeLabel(1, 'x');
    await api.removeAssignees(1, ['x']);
    await api.search('x', 2);
    const methods = Object.getOwnPropertyNames(GithubApi.prototype).filter(name => name !== 'constructor');
    expect(methods.sort()).toEqual(['addLabel', 'close', 'comment', 'comments', 'issue', 'removeAssignees', 'removeLabel', 'search']);
    for(const [input] of fetchMock.mock.calls) {
      expect(urlOf(input)).not.toMatch(/\/merge|\/graphql|update-branch|\/variables/);
    }
  });
});

describe('the fetch the client is given', () => {
  it('is called with no this, as a Worker\'s global fetch requires', async () => {
    // A Worker's fetch throws "Illegal invocation" when it is called as the method of another object.
    const strictFetch = function(this: unknown) {
      if(this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(Response.json({number: 12, title: 't', body: '', state: 'open', labels: []}));
    } as unknown as typeof fetch;
    const result = await new GithubApi(TOKEN, strictFetch, OPTIONS).issue(12);
    expect(result).toMatchObject({ok: true, data: {number: 12}});
  });
});

describe('refusesToken', () => {
  it.each<[string, number, string, Record<string, string>, boolean]>([
    ['a 401', 401, 'Bad credentials', {}, true],
    ['a 403 that names no other reason', 403, 'Resource not accessible by personal access token', {}, true],
    ['a 403 of a spent primary rate limit', 403, '{}', {'x-ratelimit-remaining': '0'}, false],
    ['a 403 that asks to retry after', 403, '{}', {'retry-after': '60'}, false],
    ['a 403 of a secondary rate limit', 403, 'You have exceeded a secondary rate limit', {}, false],
    ['a 403 of an archived repository', 403, 'Repository was archived so is read-only.', {}, false],
    ['a 403 of a locked issue', 403, 'Unable to create comment because issue is locked.', {}, false],
    ['a 404', 404, 'Not Found', {}, false],
    ['a 500', 500, '', {}, false]
  ])('reads %s', (_name, status, text, headers, refused) => {
    expect(refusesToken(new Response(text, {status, headers}), text)).toBe(refused);
  });
});

describe('the pull request reads of the merge', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  let pulls: GithubPulls;

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>(async () => Response.json([]));
    pulls = new GithubPulls(TOKEN, fetchMock, OPTIONS);
  });

  it('lists the open pull requests of a base, oldest first, and reads each one', async () => {
    fetchMock.mockResolvedValueOnce(Response.json([
      {number: 20, title: 't', body: 'Closes #7', draft: false, labels: [{name: 'agent'}], head: {ref: '7-thing', sha: 'abc', repo: {full_name: 'Owner/Repo'}}, base: {ref: 'main', repo: {full_name: 'owner/repo'}}},
      {number: 21, title: 'u', body: null, draft: true, labels: [], head: {ref: '8-x', sha: 'def', repo: {full_name: 'someone/repo'}}, base: {ref: 'main'}},
      {number: 22, head: {ref: '9-y', sha: 'f00', repo: null}, base: {ref: 'main'}}
    ]));
    const result = await pulls.openPullRequests('main');
    const [url, init] = fetchMock.mock.calls[0];
    expect(urlOf(url)).toBe('https://api.github.com/repos/owner/repo/pulls?state=open&base=main&sort=created&direction=asc&per_page=100');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(result).toEqual({ok: true, status: 200, data: [
      {number: 20, title: 't', body: 'Closes #7', draft: false, labels: ['agent'], branch: '7-thing', headSha: 'abc', base: 'main', sameRepository: true},
      {number: 21, title: 'u', body: '', draft: true, labels: [], branch: '8-x', headSha: 'def', base: 'main', sameRepository: false},
      {number: 22, title: '', body: '', draft: false, labels: [], branch: '9-y', headSha: 'f00', base: 'main', sameRepository: false}
    ]});
  });

  it('encodes the base', async () => {
    await pulls.openPullRequests('release/1 x');
    expect(urlOf(fetchMock.mock.calls[0][0])).toContain('base=release%2F1%20x&');
  });

  it('reads the check runs of a commit and their total', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({total_count: 3, check_runs: [
      {name: 'test', status: 'completed', conclusion: 'success'},
      {name: 'lint', status: 'in_progress', conclusion: null}
    ]}));
    const result = await pulls.checkRuns('abc');
    expect(urlOf(fetchMock.mock.calls[0][0])).toBe('https://api.github.com/repos/owner/repo/commits/abc/check-runs?per_page=100');
    expect(result).toEqual({ok: true, status: 200, data: {total: 3, runs: [
      {name: 'test', status: 'completed', conclusion: 'success'},
      {name: 'lint', status: 'in_progress', conclusion: ''}
    ]}});
  });

  it('answers a refused token as the issue client does', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Resource not accessible by personal access token', {status: 403}));
    expect(await pulls.checkRuns('abc')).toMatchObject({ok: false, status: 403, invalidCredential: true});
  });

  it('reads the workflow runs of a commit and their total', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({total_count: 2, workflow_runs: [
      {id: 11, name: 'Check', event: 'pull_request', status: 'completed', conclusion: 'success', created_at: '2026-12-01T10:00:00Z', head_sha: 'abc'},
      {id: 12, name: 'Check', event: 'push', status: 'in_progress', conclusion: null, created_at: '2026-12-01T10:01:00Z'}
    ]}));
    const result = await pulls.workflowRuns('a b');
    const [url, init] = fetchMock.mock.calls[0];
    expect(urlOf(url)).toBe('https://api.github.com/repos/owner/repo/actions/runs?head_sha=a%20b&per_page=100');
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(result).toEqual({ok: true, status: 200, data: {total: 2, runs: [
      {id: 11, name: 'Check', event: 'pull_request', status: 'completed', conclusion: 'success', createdAt: '2026-12-01T10:00:00Z'},
      {id: 12, name: 'Check', event: 'push', status: 'in_progress', conclusion: '', createdAt: '2026-12-01T10:01:00Z'}
    ]}});
  });

  it('reads the jobs of a workflow run as check runs, with their total', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({total_count: 2, jobs: [
      {name: 'Unit tests', status: 'completed', conclusion: 'success'},
      {name: 'e2e', status: 'queued', conclusion: null}
    ]}));
    const result = await pulls.workflowJobs(11);
    expect(urlOf(fetchMock.mock.calls[0][0])).toBe('https://api.github.com/repos/owner/repo/actions/runs/11/jobs?per_page=100');
    expect(result).toEqual({ok: true, status: 200, data: {total: 2, runs: [
      {name: 'Unit tests', status: 'completed', conclusion: 'success'},
      {name: 'e2e', status: 'queued', conclusion: ''}
    ]}});
  });

  it('answers a token refused for the workflow reads as the issue client does', async () => {
    fetchMock.mockImplementation(async () => new Response('Resource not accessible by personal access token', {status: 403}));
    expect(await pulls.workflowRuns('abc')).toMatchObject({ok: false, status: 403, invalidCredential: true});
    expect(await pulls.workflowJobs(11)).toMatchObject({ok: false, status: 403, invalidCredential: true});
  });

  it('only reads: no merge, no branch update, no variable, no GraphQL', async () => {
    await pulls.openPullRequests('main');
    await pulls.checkRuns('abc');
    await pulls.workflowRuns('abc');
    await pulls.workflowJobs(11);
    const methods = Object.getOwnPropertyNames(GithubPulls.prototype).filter(name => name !== 'constructor');
    expect(methods.sort()).toEqual(['checkRuns', 'openPullRequests', 'workflowJobs', 'workflowRuns']);
    for(const [input, init] of fetchMock.mock.calls) {
      expect(init?.method).toBe('GET');
      expect(urlOf(input)).not.toMatch(/\/merge|\/graphql|update-branch|\/variables/);
    }
  });
});
