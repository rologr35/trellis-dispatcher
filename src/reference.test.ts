import {describe, expect, it} from 'vitest';
import {issueReferences} from './reference';

const REPOSITORY = {owner: 'Owner', name: 'repo'};

describe('issueReferences', () => {
  it('reads #n, owner/name#n and the issue URL, telling its repository apart from another', () => {
    expect(issueReferences('#1, owner/REPO#2, http://www.github.com/owner/repo/issues/3, other/repo#4, https://github.com/other/repo/issues/5', REPOSITORY)).toEqual([
      {own: true, number: 1, key: 'Owner/repo#1', pull: false},
      {own: true, number: 2, key: 'Owner/repo#2', pull: false},
      {own: true, number: 3, key: 'Owner/repo#3', pull: false},
      {own: false, number: 4, key: 'other/repo#4', pull: false},
      {own: false, number: 5, key: 'other/repo#5', pull: false}
    ]);
  });

  it('reads a pull request URL, whose number GitHub shares with the issues', () => {
    expect(issueReferences('https://github.com/owner/repo/pull/6', REPOSITORY)).toEqual([{own: true, number: 6, key: 'Owner/repo#6', pull: true}]);
  });

  it('reads no number that is not an issue reference, a URL fragment included', () => {
    expect(issueReferences('v1.2, 3 issues, https://example.com/docs/a.b#3, https://example.com/page#4', REPOSITORY)).toEqual([]);
  });

  it('keeps the spelling the text used for another repository', () => {
    expect(issueReferences('Other/Repo#3', REPOSITORY).map(each => each.key)).toEqual(['Other/Repo#3']);
  });

  it('reads references written next to each other or in emphasis', () => {
    expect(issueReferences('#4/#5, #6-#7, #8:#9, _#10_', REPOSITORY).map(each => each.number)).toEqual([4, 5, 6, 7, 8, 9, 10]);
  });

  it('reads a reference written straight after a URL', () => {
    expect(issueReferences('https://github.com/owner/repo/issues/3,#4', REPOSITORY).map(each => each.number)).toEqual([3, 4]);
  });

  it('reads no reference glued to a path, a version or a word', () => {
    expect(issueReferences('example.com/docs/#4 v1.2/#3 1.#3 see a/b/c#3 #3_foo', REPOSITORY)).toEqual([]);
  });

  it('reads a long line in linear time', () => {
    const started = performance.now();
    issueReferences(`${'-'.repeat(60000)} #1`, REPOSITORY);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('says whether a reference is a pull request URL', () => {
    expect(issueReferences('https://github.com/owner/repo/PULL/6', REPOSITORY).map(each => each.pull)).toEqual([true]);
    expect(issueReferences('https://github.com/owner/repo/pull/6 #7', REPOSITORY).map(each => each.pull)).toEqual([true, false]);
  });
});
