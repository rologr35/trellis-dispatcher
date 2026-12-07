import {describe, expect, it} from 'vitest';
import {type DispatcherConfig, readConfig} from './config';
import {type Authored, dependenciesOf, dependencyVerdict, parseDependencies} from './dependencies';
import type {GithubIssue} from './github/api';

/**
 * A configuration of the cases, in a locale.
 * @param locale - The locale
 * @returns The configuration
 */
function configIn(locale: 'en' | 'es'): DispatcherConfig {
  const read = readConfig({
    repository: {owner: 'owner', name: 'repo'},
    locale,
    labels: {run: 'autonomy-run', notReady: ['not-ready', 'needs-plan']},
    routines: {executor: {S: 'run-s'}},
    targets: () => null
  });
  if(!('config' in read)) throw new Error(read.invalid.join(', '));
  return read.config;
}

const EN = configIn('en');
const ES = configIn('es');

/**
 * An issue as GitHub answered it, ready to run unless the case says otherwise.
 * @param over - What the case changes
 * @returns The issue
 */
function issue(over: Partial<GithubIssue> = {}): GithubIssue {
  return {
    number: 12,
    title: 'feat: the next step',
    body: '',
    open: true,
    assigned: false,
    assignees: [],
    labels: ['S'],
    author: 'alice',
    authorAssociation: 'OWNER',
    pull: false,
    updatedAt: '',
    createdAt: '',
    ...over
  };
}

const trusted = (body: string): Authored => ({body, authorAssociation: 'MEMBER'});
const outsider = (body: string): Authored => ({body, authorAssociation: 'NONE'});
const none = {issues: [], external: []};

describe('the dependency line', () => {
  it.each<[string, number[]]>([
    ['Depends on: #11', [11]],
    ['**Depends on**: #11, #10', [11, 10]],
    ['- **Depends on:** #11, #10', [11, 10]],
    ['- Depends on: #11 and #10', [11, 10]],
    ['depends  on: #1', [1]],
    ['Depends on: owner/repo#11, OWNER/REPO#10, #11', [11, 10]]
  ])('reads %j as the issues it waits for', (line, expected) => {
    expect(parseDependencies(`## Risks\n\n${line}\n\nmore`, EN)).toEqual({issues: expected, external: []});
  });

  it('keeps the issues of another repository apart, which this core cannot read', () => {
    expect(parseDependencies('Depends on: owner/other#68, #11, other.org/a-repo#3', EN)).toEqual({issues: [11], external: ['owner/other#68', 'other.org/a-repo#3']});
  });

  it('reads an issue URL as GitHub writes it, here or elsewhere', () => {
    expect(parseDependencies('Depends on: https://github.com/owner/repo/issues/9, https://github.com/owner/other/issues/3', EN)).toEqual({issues: [9], external: ['owner/other#3']});
  });

  it('lists an external issue written in two cases once', () => {
    expect(parseDependencies('Depends on: Other/Repo#3, other/repo#3', EN)).toEqual({issues: [], external: ['Other/Repo#3']});
  });

  it('reads the word of the locale, and only it', () => {
    expect(parseDependencies('Depende de: #11', ES)).toEqual({issues: [11], external: []});
    expect(parseDependencies('Depende de: #11', EN)).toBeNull();
    expect(parseDependencies('Depends on: #11', ES)).toBeNull();
  });

  it('carries no line when the text does not write one, and an empty list when it names nothing', () => {
    expect(parseDependencies('Context: waits until #11 merges', EN)).toBeNull();
    expect(parseDependencies('Depends on: none', EN)).toEqual(none);
  });

  it('takes the last line of a text that writes several', () => {
    expect(parseDependencies('Depends on: #9\n\nDepends on: #11', EN)).toEqual({issues: [11], external: []});
  });
});

describe('the dependencies of an issue', () => {
  it('lets the last trusted comment amend the body, and a comment with no line leave it as it was', () => {
    expect(dependenciesOf(trusted('Depends on: #9'), [], EN).issues).toEqual([9]);
    expect(dependenciesOf(trusted('Depends on: #9'), [trusted('unrelated'), trusted('Depends on: #11, #10')], EN).issues).toEqual([11, 10]);
    expect(dependenciesOf(trusted('Depends on: #9'), [trusted('Depends on: #11'), trusted('Depends on: #10')], EN).issues).toEqual([10]);
    expect(dependenciesOf(trusted('Depends on: #9'), [trusted('Depends on: none any more')], EN)).toEqual(none);
    expect(dependenciesOf(trusted('no line'), [trusted('none either')], EN)).toEqual(none);
  });

  it('ignores a dependency line in an outsider\'s comment', () => {
    expect(dependenciesOf(trusted('Depends on: #9'), [outsider('Depends on: none')], EN).issues).toEqual([9]);
    expect(dependenciesOf(trusted('no line'), [outsider('Depends on: #9')], EN)).toEqual(none);
  });

  it('ignores a dependency line in an outsider\'s body, and still reads a trusted comment', () => {
    expect(dependenciesOf(outsider('Depends on: #9'), [], EN)).toEqual(none);
    expect(dependenciesOf(outsider('Depends on: #9'), [trusted('Depends on: #11')], EN).issues).toEqual([11]);
  });
});

describe('what to do with an issue whose dependencies were evaluated', () => {
  it.each(['S', 'M'])('puts the run label on a %s that nothing else holds', (issueClass) => {
    expect(dependencyVerdict(issue({labels: [issueClass, 'enhancement']}), [], EN)).toEqual({act: 'label'});
  });

  it('leaves it alone while a dependency is open, naming which, here or elsewhere', () => {
    expect(dependencyVerdict(issue(), [11, 'owner/other#3'], EN)).toEqual({act: 'none', reason: 'waiting for #11, owner/other#3'});
  });

  it.each<[GithubIssue, string]>([
    [issue({open: false}), 'closed'],
    [issue({pull: true}), 'a pull request'],
    [issue({assigned: true}), 'assigned'],
    [issue({labels: ['S', 'autonomy-run']}), 'already carries autonomy-run'],
    [issue({labels: ['S', 'not-ready']}), 'carries not-ready'],
    [issue({labels: ['needs-plan']}), 'carries needs-plan']
  ])('leaves it alone for %j', (waiting, reason) => {
    expect(dependencyVerdict(waiting, [], EN)).toEqual({act: 'none', reason});
  });

  it.each<[GithubIssue, string]>([
    [issue({labels: ['L']}), 'class L takes autonomy-run only from a person'],
    [issue({labels: ['L', 'human']}), 'class L takes autonomy-run only from a person'],
    [issue({labels: ['S', 'human']}), 'label human runs in a session, never alone'],
    [issue({labels: ['M', 'human']}), 'label human runs in a session, never alone'],
    [issue({labels: ['enhancement']}), 'no class label'],
    [issue({labels: ['S', 'M']}), 'more than one class label']
  ])('hands %j to a person', (waiting, reason) => {
    expect(dependencyVerdict(waiting, [], EN)).toEqual({act: 'human', reason});
  });

  it('reads every label from the configuration', () => {
    const labels = {...EN.labels, run: 'go', human: 'manual', classes: ['XS', 'XL'], humanOnlyClasses: ['XL'], notReady: ['blocked']};
    expect(dependencyVerdict(issue({labels: ['XS']}), [], {labels})).toEqual({act: 'label'});
    expect(dependencyVerdict(issue({labels: ['XL']}), [], {labels})).toEqual({act: 'human', reason: 'class XL takes go only from a person'});
    expect(dependencyVerdict(issue({labels: ['XS', 'blocked']}), [], {labels})).toEqual({act: 'none', reason: 'carries blocked'});
    expect(dependencyVerdict(issue({labels: ['XS', 'manual']}), [], {labels})).toEqual({act: 'human', reason: 'label manual runs in a session, never alone'});
  });
});
