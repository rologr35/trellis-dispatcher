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

  it('reads no number that is not an issue reference', () => {
    expect(issueReferences('v1.2, 3 issues, https://github.com/owner/repo/pull/6', REPOSITORY)).toEqual([]);
  });
});
