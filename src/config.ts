import type {Locale} from './vocabulary';

/**
 * What a consumer tells the dispatcher about its project: every label, routine, pattern and time
 * zone the extracted Worker kept as constants. `readConfig` checks it and fills the defaults;
 * `trellisPreset` turns the keys of `trellis.config` that exist there into its input.
 */

/** The routine and the token a fire posts to, or null when none is configured. */
export type Target = {url: string; token: string;} | null;

/** Says where a routine of a person fires. */
export type Targets = (routine: string, actor: string | undefined, env: Record<string, unknown>) => Target;

export interface DispatcherConfig {
  repository: {owner: string; name: string;};
  locale: Locale;
  /** IANA, read through `Intl`. */
  timeZone: string;
  /** Who starts an issue: a person always, or the label put back by the core when its dependencies close. */
  start: 'person' | 'label';
  labels: {
    /** trellis: `autonomy.runLabel`. */
    run: string;
    human: string;
    classes: readonly string[];
    humanOnlyClasses: readonly string[];
    /** The labels that say an issue is not ready to run; the first one is the one a hold puts. */
    notReady: readonly string[];
  };
  routines: {
    /** Class to routine name. */
    executor: Readonly<Record<string, string>>;
  };
  targets: Targets;
  marks: {
    /** What the first line of a comment that stops a run carries. */
    stop: readonly string[];
  };
  /** The `author_association` values whose text counts: a plan, a stop mark, a dependency line. */
  trustedAssociations: readonly string[];
  pullRequest: {
    /** trellis: `git.issueBranch`; the issue is the leading number of the branch. */
    issueBranch: RegExp;
    closeOn: {opened: boolean; label?: string;};
    /** False where trellis's workflow closes the issues a pull request declares. */
    closeDeclared: boolean;
  };
  sessionComment: boolean;
  timings: {unclosedAfterHours: number; cronMinutes: number; maxRetries: number; retryWindowHours: number;};
}

/** What a consumer passes: the required keys, and any default it changes. */
export interface DispatcherConfigInput {
  repository: {owner: string; name: string;};
  locale?: Locale;
  timeZone?: string;
  start?: 'person' | 'label';
  labels: {
    run: string;
    notReady: readonly string[];
    human?: string;
    classes?: readonly string[];
    humanOnlyClasses?: readonly string[];
  };
  routines: {executor: Readonly<Record<string, string>>;};
  targets: Targets;
  marks?: {stop?: readonly string[];};
  trustedAssociations?: readonly string[];
  pullRequest?: {
    issueBranch?: RegExp;
    closeOn?: {opened?: boolean; label?: string;};
    closeDeclared?: boolean;
  };
  sessionComment?: boolean;
  timings?: Partial<DispatcherConfig['timings']>;
}

/** trellis's own stop mark, the first line of the comment `trellis issue stop` writes. */
export const TRELLIS_STOP_MARK = '<!-- trellis:stopped -->';

/** trellis's default of `git.issueBranch`. */
export const TRELLIS_ISSUE_BRANCH = '^[0-9]+-[a-z0-9-]+$';

/** Every default, which a consumer's input overrides key by key. */
export const DEFAULTS = {
  locale: 'en',
  timeZone: 'UTC',
  start: 'person',
  labels: {
    human: 'human',
    classes: ['S', 'M', 'L'],
    humanOnlyClasses: ['L']
  },
  marks: {stop: [TRELLIS_STOP_MARK]},
  trustedAssociations: ['OWNER', 'MEMBER', 'COLLABORATOR'],
  pullRequest: {
    issueBranch: new RegExp(TRELLIS_ISSUE_BRANCH),
    closeOn: {opened: false},
    closeDeclared: false
  },
  sessionComment: false,
  timings: {
    unclosedAfterHours: 2,
    cronMinutes: 15,
    maxRetries: 8,
    retryWindowHours: 12
  }
} as const satisfies Omit<DispatcherConfig, 'repository' | 'labels' | 'routines' | 'targets'> & {labels: Omit<DispatcherConfig['labels'], 'run' | 'notReady'>;};

const LOCALES: readonly string[] = ['en', 'es'];

/**
 * Checks a consumer's configuration and fills its defaults.
 * @param input - What the consumer passed
 * @returns The configuration, or the keys that are missing or of the wrong shape
 */
export function readConfig(input: unknown): {config: DispatcherConfig;} | {invalid: string[];} {
  const given = (isObject(input) ? input : {}) as Partial<Record<keyof DispatcherConfigInput, unknown>>;
  const invalid: string[] = [];
  const repository = isObject(given.repository) ? given.repository : {};
  if(!nonEmpty(repository.owner)) invalid.push('repository.owner');
  if(!nonEmpty(repository.name)) invalid.push('repository.name');
  const labels = isObject(given.labels) ? given.labels : {};
  if(!nonEmpty(labels.run)) invalid.push('labels.run');
  if(!stringList(labels.notReady) || labels.notReady.length === 0) invalid.push('labels.notReady');
  for(const key of ['classes', 'humanOnlyClasses'] as const) {
    if(labels[key] !== undefined && !stringList(labels[key])) invalid.push(`labels.${key}`);
  }
  if(labels.human !== undefined && !nonEmpty(labels.human)) invalid.push('labels.human');
  const routines = isObject(given.routines) ? given.routines : {};
  const executor = routines.executor;
  if(!isObject(executor) || Object.keys(executor).length === 0 || !Object.values(executor).every(nonEmpty)) invalid.push('routines.executor');
  if(typeof given.targets !== 'function') invalid.push('targets');
  if(given.locale !== undefined && !LOCALES.includes(given.locale as string)) invalid.push('locale');
  if(given.timeZone !== undefined && !validTimeZone(given.timeZone)) invalid.push('timeZone');
  if(given.start !== undefined && given.start !== 'person' && given.start !== 'label') invalid.push('start');
  const marks = isObject(given.marks) ? given.marks : {};
  if(marks.stop !== undefined && (!stringList(marks.stop) || marks.stop.length === 0 || !marks.stop.every(nonEmpty))) invalid.push('marks.stop');
  if(given.trustedAssociations !== undefined && !stringList(given.trustedAssociations)) invalid.push('trustedAssociations');
  const pullRequest = isObject(given.pullRequest) ? given.pullRequest : {};
  if(pullRequest.issueBranch !== undefined && !(pullRequest.issueBranch instanceof RegExp)) invalid.push('pullRequest.issueBranch');
  const timings = isObject(given.timings) ? given.timings : {};
  for(const [key, value] of Object.entries(timings)) {
    if(!(key in DEFAULTS.timings) || typeof value !== 'number' || !(value > 0)) invalid.push(`timings.${key}`);
  }
  if(invalid.length > 0) return {invalid};
  const valid = given as unknown as DispatcherConfigInput;
  const closeOn = valid.pullRequest?.closeOn ?? {};
  return {
    config: {
      repository: {owner: valid.repository.owner, name: valid.repository.name},
      locale: valid.locale ?? DEFAULTS.locale,
      timeZone: valid.timeZone ?? DEFAULTS.timeZone,
      start: valid.start ?? DEFAULTS.start,
      labels: {
        run: valid.labels.run,
        human: valid.labels.human ?? DEFAULTS.labels.human,
        classes: valid.labels.classes ?? DEFAULTS.labels.classes,
        humanOnlyClasses: valid.labels.humanOnlyClasses ?? DEFAULTS.labels.humanOnlyClasses,
        notReady: valid.labels.notReady
      },
      routines: {executor: valid.routines.executor},
      targets: valid.targets,
      marks: {stop: valid.marks?.stop ?? DEFAULTS.marks.stop},
      trustedAssociations: valid.trustedAssociations ?? DEFAULTS.trustedAssociations,
      pullRequest: {
        issueBranch: valid.pullRequest?.issueBranch ?? DEFAULTS.pullRequest.issueBranch,
        closeOn: {
          opened: closeOn.opened ?? DEFAULTS.pullRequest.closeOn.opened,
          ...closeOn.label === undefined ? {} : {label: closeOn.label}
        },
        closeDeclared: valid.pullRequest?.closeDeclared ?? DEFAULTS.pullRequest.closeDeclared
      },
      sessionComment: valid.sessionComment ?? DEFAULTS.sessionComment,
      timings: {...DEFAULTS.timings, ...valid.timings}
    }
  };
}

/** The keys of `trellis.config` the dispatcher reads, as `trellis config get` prints them. */
export interface TrellisValues {
  'autonomy.runLabel': string;
  'git.issueBranch'?: string;
  'project.locale'?: string;
}

/**
 * The part of the input that `trellis.config` already says, so a project that runs trellis writes
 * each value once. `autonomy.runLabel` has no default in trellis: an empty one is passed on, and
 * `readConfig` refuses it.
 * @param values - The three keys, as `trellis config get` prints them
 * @returns The run label, the issue branch and the locale of the input
 */
export function trellisPreset(values: TrellisValues): {locale: Locale; labels: {run: string;}; pullRequest: {issueBranch: RegExp;};} {
  const locale = values['project.locale'] || DEFAULTS.locale;
  return {
    locale: (LOCALES.includes(locale) ? locale : DEFAULTS.locale) as Locale,
    labels: {run: values['autonomy.runLabel']},
    pullRequest: {issueBranch: new RegExp(values['git.issueBranch'] || TRELLIS_ISSUE_BRANCH)}
  };
}

/**
 * Whether a text's author is one whose plan, stop mark or dependency line counts.
 * @param config - The configuration
 * @param association - The `author_association` GitHub gave the text
 * @returns Whether it counts
 */
export function isTrusted(config: Pick<DispatcherConfig, 'trustedAssociations'>, association: string | undefined): boolean {
  return association !== undefined && config.trustedAssociations.includes(association);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function stringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(each => typeof each === 'string');
}

function validTimeZone(value: unknown): boolean {
  if(typeof value !== 'string' || value === '') return false;
  try {
    new Intl.DateTimeFormat('en', {timeZone: value});
    return true;
  } catch {
    return false;
  }
}
