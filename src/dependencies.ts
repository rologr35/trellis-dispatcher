import {type DispatcherConfig, isTrusted} from './config';
import type {GithubIssue} from './github/api';
import {vocabulary} from './vocabulary';

/**
 * Waiting, as data. The line `Depends on: #a, owner/repo#b` (the word of the locale) names what has
 * to close before an issue's turn, in the body or in a comment, and the last one written is the one
 * that counts, because a comment is how a plan is amended. Only a trusted author's line counts: in a
 * public repository anybody can comment.
 */

/** A text and how GitHub relates its author to the repository. */
export interface Authored {
  body: string;
  authorAssociation: string;
}

/** What a dependency line names. */
export interface Dependencies {
  /** The issues of the configured repository. */
  issues: number[];
  /** The issues of other repositories, as `owner/name#n`, which this core cannot read. */
  external: string[];
}

/** What the dispatcher does with an issue whose dependencies it just evaluated. */
export type DependencyVerdict = {act: 'label';} | {act: 'human'; reason: string;} | {act: 'none'; reason: string;};

/** Every issue a dependency line names, with or without its repository. */
const REFERENCE = /(?:\b([\w.-]+)\/([\w.-]+))?#(\d+)\b/g;

/**
 * The line of a word, however the text wrote its label: bulleted, in bold, any case.
 * @param word - The word of the locale, `Depends on` or `Depende de`
 * @returns The pattern, global and multiline
 */
function dependsLine(word: string): RegExp {
  const escaped = word.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll(' ', '[ \\t]+');
  return new RegExp(`^[ \\t]*(?:[-*+][ \\t]*)?(?:\\*\\*)?${escaped}(?:\\*\\*)?[ \\t]*:(.*)$`, 'gim');
}

/**
 * What the last dependency line of a text names. A text with several (a body amended twice in the
 * same comment) is read by its last one, the same rule that decides between the body and a comment.
 * @param text - The body or the comment
 * @param config - The locale and the repository
 * @returns What it names, or null when it carries no line
 */
export function parseDependencies(text: string, config: Pick<DispatcherConfig, 'locale' | 'repository'>): Dependencies | null {
  const last = [...text.matchAll(dependsLine(vocabulary(config.locale).dependsOn))].at(-1);
  if(!last) return null;
  const own = `${config.repository.owner}/${config.repository.name}`.toLowerCase();
  const found: Dependencies = {issues: [], external: []};
  for(const [, owner, name, number] of last[1].matchAll(REFERENCE)) {
    const repository = owner === undefined ? own : `${owner}/${name}`;
    if(repository.toLowerCase() === own) {
      if(!found.issues.includes(Number(number))) found.issues.push(Number(number));
    } else if(!found.external.includes(`${repository}#${number}`)) {
      found.external.push(`${repository}#${number}`);
    }
  }
  return found;
}

/**
 * The dependencies of an issue as they stand: the last line a trusted author wrote wins, so a
 * comment amends the body and a later comment amends an earlier one. A line that names no issue
 * removes the dependencies, which is how a plan says the wait is over. An untrusted author's line,
 * in the body or in a comment, is not read.
 * @param issue - The issue's body and its author's association
 * @param comments - Its comments, oldest first
 * @param config - The locale, the repository and the trusted associations
 * @returns What it waits for, empty when nothing
 */
export function dependenciesOf(issue: Authored, comments: readonly Authored[], config: Pick<DispatcherConfig, 'locale' | 'repository' | 'trustedAssociations'>): Dependencies {
  for(const text of [...comments].reverse()) {
    if(!isTrusted(config, text.authorAssociation)) continue;
    const named = parseDependencies(text.body, config);
    if(named) return named;
  }
  const fromBody = isTrusted(config, issue.authorAssociation) ? parseDependencies(issue.body, config) : null;
  return fromBody ?? {issues: [], external: []};
}

/**
 * What to do with an issue whose dependencies were just evaluated: put the run label on it, which
 * the dispatcher then fires as any other (whether it does so itself or only alerts is `start`, the
 * caller's to read); hand it to a person, because a human-only class takes the
 * label only from a person, an issue with the human label never runs alone and neither does an
 * issue without exactly one class; or nothing, with the reason for the log.
 * @param issue - The issue as GitHub answered it
 * @param stillOpen - What it waits for that is still open: an issue of the repository, or `owner/name#n`
 * @param config - The labels
 * @returns The verdict
 */
export function dependencyVerdict(issue: GithubIssue, stillOpen: readonly (number | string)[], config: Pick<DispatcherConfig, 'labels'>): DependencyVerdict {
  const {run, human, classes, humanOnlyClasses, notReady} = config.labels;
  if(stillOpen.length > 0) {
    return {act: 'none', reason: `waiting for ${stillOpen.map(each => (typeof each === 'number' ? `#${each}` : each)).join(', ')}`};
  }
  if(!issue.open) return {act: 'none', reason: 'closed'};
  if(issue.pull) return {act: 'none', reason: 'a pull request'};
  if(issue.assigned) return {act: 'none', reason: 'assigned'};
  if(issue.labels.includes(run)) return {act: 'none', reason: `already carries ${run}`};
  const held = notReady.find(label => issue.labels.includes(label));
  if(held) return {act: 'none', reason: `carries ${held}`};
  const carried = issue.labels.filter(label => classes.includes(label));
  if(carried.length !== 1) return {act: 'human', reason: carried.length === 0 ? 'no class label' : 'more than one class label'};
  if(humanOnlyClasses.includes(carried[0])) return {act: 'human', reason: `class ${carried[0]} takes ${run} only from a person`};
  if(issue.labels.includes(human)) return {act: 'human', reason: `label ${human} runs in a session, never alone`};
  return {act: 'label'};
}
