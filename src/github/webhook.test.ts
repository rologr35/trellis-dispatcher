import {describe, expect, it} from 'vitest';
import {hmacHex} from '../signature';
import {
  branchIssue,
  closesIssues,
  parseIssueComment,
  parseLabeled,
  parseMergedChild,
  parseOpenedIssue,
  parsePullRequestLabeled,
  parsePullRequestState,
  parseUnlabeled,
  verifySignature
} from './webhook';

const CLASSES = ['S', 'M', 'L'];
const ISSUE_BRANCH = /^[0-9]+-[a-z0-9-]+$/;
const REPOSITORY = {owner: 'owner', name: 'repo'};

/**
 * An `issues` delivery that changed a label.
 * @param action - `labeled` or `unlabeled`
 * @param over - What the case changes in the issue
 * @returns The payload
 */
function labelDelivery(action: string, over: Record<string, unknown> = {}): unknown {
  return {
    action,
    label: {name: 'autonomy-run'},
    sender: {login: 'alice'},
    issue: {
      number: 12,
      state: 'open',
      assignees: [],
      labels: [{name: 'autonomy-run'}, {name: 'M'}, {name: 'enhancement'}],
      user: {login: 'bob'},
      author_association: 'MEMBER',
      ...over
    }
  };
}

describe('verifySignature', () => {
  const body = '{"action":"labeled"}';

  it('accepts the signature of the secret and refuses any other', async () => {
    const header = `sha256=${await hmacHex('secret', body)}`;
    expect(await verifySignature('secret', body, header)).toBe(true);
    expect(await verifySignature('other', body, header)).toBe(false);
    expect(await verifySignature('secret', `${body} `, header)).toBe(false);
  });

  it('refuses a missing header or one without its prefix', async () => {
    expect(await verifySignature('secret', body, null)).toBe(false);
    expect(await verifySignature('secret', body, await hmacHex('secret', body))).toBe(false);
  });

  it('refuses every delivery when the secret is empty or unset, never throwing', async () => {
    const header = `sha256=${await hmacHex('x', body)}`;
    expect(await verifySignature('', body, header)).toBe(false);
    expect(await verifySignature(undefined, body, header)).toBe(false);
  });
});

describe('a label change on an issue', () => {
  it('reads the label added, the issue, its classes, the author of its body and the sender', () => {
    expect(parseLabeled(labelDelivery('labeled'), CLASSES)).toEqual({
      label: 'autonomy-run',
      issue: 12,
      open: true,
      assigned: false,
      labels: ['autonomy-run', 'M', 'enhancement'],
      classes: ['M'],
      author: {login: 'bob', association: 'MEMBER'},
      sender: 'alice'
    });
  });

  it('takes the classes from the configuration', () => {
    expect(parseLabeled(labelDelivery('labeled'), ['enhancement'])?.classes).toEqual(['enhancement']);
  });

  it('reads a label taken off with the same shape, and each parser keeps only its action', () => {
    expect(parseUnlabeled(labelDelivery('unlabeled'), CLASSES)?.label).toBe('autonomy-run');
    expect(parseUnlabeled(labelDelivery('labeled'), CLASSES)).toBeNull();
    expect(parseLabeled(labelDelivery('unlabeled'), CLASSES)).toBeNull();
  });

  it('reads an assigned, closed issue whose author the delivery did not describe', () => {
    const read = parseLabeled(labelDelivery('labeled', {state: 'closed', assignees: [{login: 'alice'}], user: undefined, author_association: undefined}), CLASSES);
    expect(read).toMatchObject({open: false, assigned: true, author: {login: '', association: ''}});
  });

  it.each([null, 'labeled', {action: 'labeled'}, {action: 'labeled', label: {name: 'x'}, issue: {number: '12'}}])('answers null for %j', (payload) => {
    expect(parseLabeled(payload, CLASSES)).toBeNull();
  });
});

describe('an opened issue', () => {
  it('reads its title, body, labels, author and sender', () => {
    expect(parseOpenedIssue({
      action: 'opened',
      sender: {login: 'outsider'},
      issue: {number: 13, title: 'A bug', body: 'It breaks', labels: [{name: 'bug'}], user: {login: 'outsider'}, author_association: 'NONE'}
    })).toEqual({issue: 13, title: 'A bug', body: 'It breaks', labels: ['bug'], author: {login: 'outsider', association: 'NONE'}, sender: 'outsider'});
  });

  it('reads a missing title or body as empty, and keeps only an opening', () => {
    expect(parseOpenedIssue({action: 'opened', issue: {number: 13}})).toMatchObject({title: '', body: '', labels: []});
    expect(parseOpenedIssue({action: 'edited', issue: {number: 13}})).toBeNull();
  });
});

describe('a comment', () => {
  const delivery = (over: Record<string, unknown> = {}) => ({
    action: 'created',
    sender: {login: 'outsider'},
    issue: {number: 12, labels: [{name: 'autonomy-run'}]},
    comment: {body: '<!-- trellis:stopped -->', user: {login: 'outsider'}, author_association: 'CONTRIBUTOR'},
    ...over
  });

  it('reads the comment, its author and association, the issue and its labels', () => {
    expect(parseIssueComment(delivery())).toEqual({
      issue: 12,
      pull: false,
      labels: ['autonomy-run'],
      body: '<!-- trellis:stopped -->',
      author: {login: 'outsider', association: 'CONTRIBUTOR'},
      sender: 'outsider'
    });
  });

  it('says when the comment is on a pull request', () => {
    expect(parseIssueComment(delivery({issue: {number: 14, pull_request: {url: 'x'}}}))?.pull).toBe(true);
  });

  it('keeps only a comment written', () => {
    expect(parseIssueComment(delivery({action: 'edited'}))).toBeNull();
    expect(parseIssueComment(delivery({comment: {}}))).toBeNull();
  });
});

describe('a pull request', () => {
  it('reads a label added to it with its head branch and sender', () => {
    expect(parsePullRequestLabeled({action: 'labeled', label: {name: 'ready'}, sender: {login: 'alice'}, pull_request: {number: 20, head: {ref: '12-fix'}}}))
      .toEqual({label: 'ready', pull: 20, branch: '12-fix', sender: 'alice', sameRepository: false});
    expect(parsePullRequestLabeled({action: 'unlabeled', label: {name: 'ready'}, pull_request: {number: 20, head: {ref: '12-fix'}}})).toBeNull();
  });

  it('reads a merge: the issue of its branch, what it closes and when', () => {
    expect(parseMergedChild({
      action: 'closed',
      pull_request: {number: 20, merged: true, merged_at: '2026-12-01T10:00:00Z', body: 'Closes #12\nfixes #13, Closes #12', head: {ref: '12-fix'}, base: {ref: 'main'}}
    }, ISSUE_BRANCH, REPOSITORY)).toEqual({pull: 20, merged: true, base: 'main', child: 12, closes: [12, 13], mergedAt: '2026-12-01T10:00:00Z'});
  });

  it('reads a pull request closed without merging, from a branch of another shape', () => {
    expect(parseMergedChild({action: 'closed', pull_request: {number: 21, merged: false, head: {ref: 'feature/x'}}}, ISSUE_BRANCH, REPOSITORY))
      .toEqual({pull: 21, merged: false, base: '', child: null, closes: []});
    expect(parseMergedChild({action: 'opened', pull_request: {number: 21}}, ISSUE_BRANCH, REPOSITORY)).toBeNull();
  });

  it.each<[string, boolean, string]>([
    ['opened', false, 'open'],
    ['reopened', false, 'open'],
    ['edited', false, 'open'],
    ['closed', true, 'merged'],
    ['closed', false, 'closed']
  ])('reads %s (merged %s) as %s, with its branch and body', (action, merged, state) => {
    expect(parsePullRequestState({action, pull_request: {number: 20, merged, body: 'Closes #12', head: {ref: '12-fix'}}}))
      .toEqual({pull: 20, action, state, branch: '12-fix', body: 'Closes #12', sameRepository: false});
  });

  it('answers null for a delivery that neither writes nor ends it', () => {
    expect(parsePullRequestState({action: 'synchronize', pull_request: {number: 20}})).toBeNull();
  });
});

describe('the issue of a branch', () => {
  it.each<[string, RegExp, number | null]>([
    ['12-fix-the-thing', ISSUE_BRANCH, 12],
    ['feature/12-fix', ISSUE_BRANCH, null],
    ['12_fix', ISSUE_BRANCH, null],
    ['main', ISSUE_BRANCH, null],
    ['7-x', /^\d+-/g, 7],
    ['issue-12', /^issue-\d+$/, null],
    ['dev42/12-fix', /^[a-z0-9]+\/[0-9]+-/, null]
  ])('reads %s under %s as %s', (branch, shape, expected) => {
    expect(branchIssue(branch, shape)).toBe(expected);
    expect(branchIssue(branch, shape)).toBe(expected);
  });
});

describe('closesIssues', () => {
  it('reads the forms GitHub reads, deduplicated, and nothing else', () => {
    expect(closesIssues('Closes #1, resolved: #2\nFixes #3 and #4\nSee #5\nPart of #6\nCloses owner/other#7', REPOSITORY)).toEqual([1, 2, 3]);
  });

  it('reads a reference that spells out its own repository, or its issue URL, and no other repository', () => {
    expect(closesIssues('Closes owner/repo#8\nFixes https://github.com/owner/repo/issues/9\nCloses other/repo#10\nCloses https://github.com/other/repo/issues/11', REPOSITORY)).toEqual([8, 9]);
    expect(closesIssues('Fixes https://github.com/owner/repo/pull/6', REPOSITORY)).toEqual([]);
    expect(closesIssues('Fixes http://github.com/owner/repo/issues/12\nCloses https://www.github.com/Owner/Repo/issues/13', REPOSITORY)).toEqual([12, 13]);
  });
});

describe('the repository of a pull request head', () => {
  const repo = (name: string) => ({repo: {full_name: name}});

  it.each<[string, object, object, boolean]>([
    ['the base repository', repo('owner/repo'), repo('owner/repo'), true],
    ['the base repository in another case', repo('Owner/Repo'), repo('owner/repo'), true],
    ['a fork', repo('outsider/repo'), repo('owner/repo'), false],
    ['a deleted fork', {repo: null}, repo('owner/repo'), false],
    ['a head that names none', {}, repo('owner/repo'), false],
    ['neither side named', {}, {}, false]
  ])('says whether the head is %s', (_name, head, base, same) => {
    const pull_request = {number: 20, head: {ref: '12-fix', ...head}, base: {ref: 'main', ...base}};
    expect(parsePullRequestLabeled({action: 'labeled', label: {name: 'ready'}, pull_request})?.sameRepository).toBe(same);
    expect(parsePullRequestState({action: 'opened', pull_request})?.sameRepository).toBe(same);
  });
});
