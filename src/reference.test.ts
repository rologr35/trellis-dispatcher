import {describe, expect, it} from 'vitest';
import {issueReferences} from './reference';

const REPOSITORY = {owner: 'Owner', name: 'repo'};

describe('issueReferences', () => {
  it('reads #n, owner/name#n and the issue URL, telling its repository apart from another', () => {
    expect(issueReferences('#1, owner/REPO#2, http://www.github.com/owner/repo/issues/3, other/repo#4, https://github.com/other/repo/issues/5', REPOSITORY)).toEqual([
      {own: true, number: 1, key: 'Owner/repo#1'},
      {own: true, number: 2, key: 'Owner/repo#2'},
      {own: true, number: 3, key: 'Owner/repo#3'},
      {own: false, number: 4, key: 'other/repo#4'},
      {own: false, number: 5, key: 'other/repo#5'}
    ]);
  });

  it('reads a pull request URL, whose number GitHub shares with the issues', () => {
    expect(issueReferences('https://github.com/owner/repo/pull/6', REPOSITORY)).toEqual([{own: true, number: 6, key: 'Owner/repo#6'}]);
  });

  it('reads no number that is not an issue reference, a URL fragment included', () => {
    expect(issueReferences('v1.2, 3 issues, https://example.com/docs/a.b#3, https://example.com/page#4', REPOSITORY)).toEqual([]);
  });

  it('spells another repository in lower case, so one issue written twice is one key', () => {
    expect(issueReferences('Other/Repo#3 other/repo#3', REPOSITORY).map(each => each.key)).toEqual(['other/repo#3', 'other/repo#3']);
  });
});
