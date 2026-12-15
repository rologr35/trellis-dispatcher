import {type DispatcherConfig, isTrusted} from './config';
import {HOLD_WAITING} from './events';
import type {GithubIssue} from './github/api';
import {classesOf} from './github/webhook';
import {issueReferences} from './reference';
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

/**
 * The reasons a run label is not acted on, which the verdict here and the dispatcher's decision on
 * a label both write: one spelling of each, since the log is read by them.
 */
export const REASONS = {
  closed: 'closed',
  assigned: 'assigned',
  noClass: 'no class label',
  manyClasses: 'more than one class label',
  human: (label: string) => `label ${label} runs in a session, never alone`,
  carries: (label: string) => `carries ${label}`,
  pull: 'a pull request',
  takenOff: (label: string) => `${label} taken off`,
  reclassed: (routine: string) => `the class it carries now fires ${routine}`,
  running: (routine: string) => `a fire of ${routine} is open`
} as const;

/**
 * The first not-ready label an issue carries: the one reading of `labels.notReady`.
 * @param labels - The labels the issue carries
 * @param config - The labels of the configuration
 * @returns The label, or undefined when it carries none
 */
export function notReadyLabel(labels: readonly string[], config: Pick<DispatcherConfig, 'labels'>): string | undefined {
  return config.labels.notReady.find(label => labels.includes(label));
}

/** What the dispatcher does with an issue whose dependencies it just evaluated. */
export type DependencyVerdict = {act: 'label';} | {act: 'human'; reason: string;} | {act: 'none'; reason: string;};

/**
 * The line of a word, however the text wrote its label: bulleted, in bold (`**Gates**:` or
 * `**Gates:**`), any case. The one
 * reading of a labelled line of a plan: `Depends on:` here, `Gates:` in the holds.
 * @param word - The word of the locale, `Depends on`, `Depende de` or `Gates`
 * @returns The pattern, global and multiline, whose first group is what follows the colon
 */
export function labelledLine(word: string): RegExp {
  const escaped = word.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll(' ', '[ \\t]+');
  return new RegExp(`^[ \\t]*(?:[-*+][ \\t]*)?(?:\\*\\*)?${escaped}(?:\\*\\*)?[ \\t]*:(?:\\*\\*)?(.*)$`, 'gim');
}

/**
 * What the last dependency line of a text names. A text with several (a body amended twice in the
 * same comment) is read by its last one, the same rule that decides between the body and a comment.
 * @param text - The body or the comment
 * @param config - The locale and the repository
 * @returns What it names, or null when it carries no line
 */
export function parseDependencies(text: string, config: Pick<DispatcherConfig, 'locale' | 'repository'>): Dependencies | null {
  const last = [...text.matchAll(labelledLine(vocabulary(config.locale).dependsOn))].at(-1);
  if(!last) return null;
  const found: Dependencies = {issues: [], external: []};
  for(const reference of issueReferences(last[1], config.repository)) {
    if(reference.own) {
      if(!found.issues.includes(reference.number)) found.issues.push(reference.number);
    } else if(!found.external.some(each => each.toLowerCase() === reference.key.toLowerCase())) {
      found.external.push(reference.key);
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
  const {run, human, classes, humanOnlyClasses} = config.labels;
  if(stillOpen.length > 0) {
    return {act: 'none', reason: `${HOLD_WAITING}${stillOpen.map(each => (typeof each === 'number' ? `#${each}` : each)).join(', ')}`};
  }
  if(!issue.open) return {act: 'none', reason: REASONS.closed};
  if(issue.pull) return {act: 'none', reason: REASONS.pull};
  if(issue.assigned) return {act: 'none', reason: REASONS.assigned};
  if(issue.labels.includes(run)) return {act: 'none', reason: `already carries ${run}`};
  const held = notReadyLabel(issue.labels, config);
  if(held) return {act: 'none', reason: REASONS.carries(held)};
  const carried = classesOf(issue.labels, classes);
  if(carried.length !== 1) return {act: 'human', reason: carried.length === 0 ? REASONS.noClass : REASONS.manyClasses};
  if(humanOnlyClasses.includes(carried[0])) return {act: 'human', reason: `class ${carried[0]} takes ${run} only from a person`};
  if(issue.labels.includes(human)) return {act: 'human', reason: REASONS.human(human)};
  return {act: 'label'};
}
