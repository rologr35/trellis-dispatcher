import type {Repository} from './config';

/**
 * An issue as GitHub links it in a text: `#n`, `owner/name#n` or the issue's URL. One reading, so
 * the dependency line and the closing keywords of a pull request agree on what a reference names.
 */

/** A reference read from a text. */
export interface IssueReference {
  /** Whether it is an issue of the configured repository. */
  own: boolean;
  number: number;
  /** `owner/name#n`: the configured repository's spelled as configured, another's as the text wrote it. */
  key: string;
  /** Whether the text wrote it as a pull request URL, which no closing keyword closes. */
  pull: boolean;
}

/**
 * The source of the pattern; groups: URL owner, URL name, owner, name, number. A pull request URL
 * counts, since its number is an issue's (`pull` says so). A reference glued to a word, a dot or
 * a path (`a.b#3`, `docs/#4`, a URL fragment) is not one; one after another reference and `/`, `:`
 * or `-` (`#4/#5`), after any other separator (`…/issues/3,#4`) or in emphasis (`_#5_`) is. Each
 * lookbehind reads a bounded run, so a line is read in linear time.
 */
export const ISSUE_REFERENCE = String.raw`(?:https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/|(?<![A-Za-z0-9.#]|(?<!#\d+)[\/:-])(?:([\w.-]+)\/([\w.-]+))?#)(\d+)(?![A-Za-z0-9]|_[A-Za-z0-9])`;

/**
 * Every reference of a text, in order.
 * @param text - The text
 * @param repository - The configured repository
 * @returns The references
 */
export function issueReferences(text: string, repository: Repository): IssueReference[] {
  return [...text.matchAll(new RegExp(ISSUE_REFERENCE, 'gi'))].map(match => readReference(match, 1, repository));
}

/**
 * The reference a match of a pattern built on `ISSUE_REFERENCE` found.
 * @param match - The match
 * @param first - The index of the pattern's first group in the match
 * @param repository - The configured repository
 * @returns The reference
 */
export function readReference(match: RegExpMatchArray, first: number, repository: Repository): IssueReference {
  const owner = match[first] ?? match[first + 3];
  const name = match[first + 1] ?? match[first + 4];
  const number = Number(match[first + 5]);
  const own = owner === undefined || `${owner}/${name}`.toLowerCase() === `${repository.owner}/${repository.name}`.toLowerCase();
  return {own, number, key: own ? `${repository.owner}/${repository.name}#${number}` : `${owner}/${name}#${number}`, pull: match[first + 2]?.toLowerCase() === 'pull'};
}
