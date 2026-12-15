import type {Locale} from './vocabulary';
import {HOUR_MS, MIN_PENDING_AGE_MINUTES, MINUTE_MS} from './time';
import {MERGE_LOOKUPS} from './merge';

/**
 * What a consumer tells the dispatcher about its project: every label, routine, pattern and time
 * zone the extracted Worker kept as constants. `readConfig` checks it and fills the defaults;
 * `trellisPreset` turns the keys of `trellis.config` that exist there into its input.
 */

/** A repository on GitHub. */
export interface Repository {
  owner: string;
  name: string;
}

/** The routine and the token a fire posts to, or null when none is configured. */
export type Target = {url: string; token: string;} | null;

/** Says where a routine of a person fires. */
export type Targets = (routine: string, actor: string | undefined, env: Record<string, unknown>) => Target;

export interface DispatcherConfig {
  repository: Repository;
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
    /**
     * trellis: `git.issueBranch`. The issue is the number before the branch's first dash, as
     * trellis's hooks read it, so a shape that does not start with it (`issue-12`) names no issue.
     */
    issueBranch: RegExp;
    closeOn: {opened: boolean; label?: string;};
    /** False where trellis's workflow closes the issues a pull request declares. */
    closeDeclared: boolean;
  };
  sessionComment: boolean;
  /**
   * What the first line of a trusted comment matches to be an amendment of the plan; without it,
   * a heading of any level that opens with the amendment word of the locale (`## Amendment …`).
   */
  amendmentHeading?: RegExp;
  /**
   * What the one name left of a `Gates:` value matches to say the plan names no gate, once its
   * reasons and its sentences after the first are dropped; without it, the none words of the locale.
   */
  noGates?: RegExp;
  /**
   * The merge of a ready pull request, which the core decides and `hooks.merge` makes; absent, the
   * core merges nothing and asks neither merge hook.
   */
  merge?: MergeConfig;
  /** A cap on the fires of the executor routines per window; absent, no cap. */
  quota?: QuotaConfig;
  /** The continuous mode: the issues queued with its label start as runs end; absent, nothing is chained. */
  chain?: ChainConfig;
  /**
   * `readConfig` refuses timings where `(maxRetries + 1) × cronMinutes` outlasts `retryWindowHours`:
   * every retry, and one tick for its give-up alert, must fit in the window.
   */
  timings: {
    unclosedAfterHours: number;
    cronMinutes: number;
    maxRetries: number;
    retryWindowHours: number;
    /**
     * How long a claim stays pending before the sweep expires it. The store never expires one
     * younger than `MIN_PENDING_AGE_MINUTES`, so a lower value acts as that floor.
     */
    pendingAfterMinutes: number;
  };
}

/** Which pull requests the core may have merged: see `src/merge.ts`. */
export interface MergeConfig {
  /** The only base branch merged into. */
  base: string;
  /** Each class whose pull requests may be merged, with the mark the pull request body must match, or null for none. */
  classes: Readonly<Record<string, RegExp | null>>;
  /**
   * The check runs that must be on the head and successful, or with `workflow` the jobs of its run;
   * never empty, so a check not yet created is never read as green.
   */
  checks: readonly string[];
  /** The logins whose assignment is a run's claim: an issue assigned only to them reads as unassigned. Absent, any assignee refuses it. */
  claimedBy?: readonly string[];
  /** A workflow whose latest run on the head, read through Actions, carries the jobs of `checks`. Absent, `checks` are check runs. */
  workflow?: string;
  /** A label the pull request must carry, checked before any read. Absent, none is needed. */
  label?: string;
  /** How many pull requests one tick reads whole at most, up to `MERGE_LOOKUPS`. Absent, `MERGE_CANDIDATES`. */
  candidates?: number;
}

/** At most `fires` fires of the routines of `routines.executor` in any `windowHours`. */
export interface QuotaConfig {
  /** Whole and positive. */
  fires: number;
  /** Positive. */
  windowHours: number;
}

/** The queue of the continuous mode: see `advanceChain` in `src/dispatcher.ts`. */
export interface ChainConfig {
  /** The label that queues an issue; none of the run, human, not-ready or class labels. */
  label: string;
  /** How many executor fires may be open when the chain starts one; whole and positive. */
  maxInFlight: number;
  /**
   * How the chain starts a queued issue. `label` (or absent): it puts the run label on, and the
   * label's own delivery fires it. `fire`: the queued issue already carries the run label, and the
   * chain fires it through the run label's path, with no label put.
   */
  startBy?: 'label' | 'fire';
}

/** What a consumer passes: the required keys, and any default it changes. */
export interface DispatcherConfigInput {
  repository: Repository;
  /** `en` or `es`. A string, so the value `trellis.config` writes passes; readConfig refuses any other by name. */
  locale?: string;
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
    /** A pattern, or its source as `trellis.config` writes it. */
    issueBranch?: RegExp | string;
    closeOn?: {opened?: boolean; label?: string;};
    closeDeclared?: boolean;
  };
  sessionComment?: boolean;
  /** A pattern, or its source, which is read with no flags and so case-sensitive; never global or sticky. */
  amendmentHeading?: RegExp | string;
  /** A pattern, or its source, read as `amendmentHeading` is. */
  noGates?: RegExp | string;
  /** Each class maps to `true` or to its mark, a pattern or its source read as `amendmentHeading` is. */
  merge?: {
    base: string;
    classes: Readonly<Record<string, true | RegExp | string>>;
    checks: readonly string[];
    claimedBy?: readonly string[];
    workflow?: string;
    label?: string;
    candidates?: number;
  };
  quota?: QuotaConfig;
  /** `maxInFlight` is 1 by default. */
  chain?: {label: string; maxInFlight?: number; startBy?: 'label' | 'fire';};
  timings?: Partial<DispatcherConfig['timings']>;
}

/**
 * The longest a routine's name or a ref may be: what `readConfig` accepts and `POST /runs/finish`
 * takes back. A routine a consumer fires on its own, outside `routines.executor`, never passes
 * through `readConfig`: it keeps to this length, or its run cannot report its end.
 */
export const NAME_LENGTH = 100;

/**
 * A routine's name as the core takes it: not blank, and at most `NAME_LENGTH` long. The one reading
 * `readConfig` and `POST /runs/finish` share.
 * @param value - The name given
 * @returns Whether it is one
 */
export function isRoutineName(value: unknown): value is string {
  return nonEmpty(value) && value.length <= NAME_LENGTH;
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
    retryWindowHours: 12,
    pendingAfterMinutes: MIN_PENDING_AGE_MINUTES
  },
  chain: {maxInFlight: 1}
} as const satisfies Omit<DispatcherConfig, 'repository' | 'labels' | 'routines' | 'targets' | 'chain'> & {labels: Omit<DispatcherConfig['labels'], 'run' | 'notReady'>; chain: Omit<ChainConfig, 'label'>;};

const LOCALES: readonly string[] = ['en', 'es'];

/** The keys an input may carry, per level: any other one is a typo, refused by name. */
const KNOWN_KEYS: Readonly<Record<string, readonly string[]>> = {
  '': ['repository', 'locale', 'timeZone', 'start', 'labels', 'routines', 'targets', 'marks', 'trustedAssociations', 'pullRequest', 'sessionComment', 'amendmentHeading', 'noGates', 'merge', 'quota', 'chain', 'timings'],
  repository: ['owner', 'name'],
  labels: ['run', 'notReady', 'human', 'classes', 'humanOnlyClasses'],
  routines: ['executor'],
  marks: ['stop'],
  pullRequest: ['issueBranch', 'closeOn', 'closeDeclared'],
  'pullRequest.closeOn': ['opened', 'label'],
  merge: ['base', 'classes', 'checks', 'claimedBy', 'workflow', 'label', 'candidates'],
  quota: ['fires', 'windowHours'],
  chain: ['label', 'maxInFlight', 'startBy'],
  timings: Object.keys(DEFAULTS.timings)
};

/** The timings whose product must fit the retry window: the ones named when it does not. */
const RETRY_TIMINGS = ['maxRetries', 'cronMinutes', 'retryWindowHours'] as const;

/** The timings that count something, and so are whole numbers. */
const COUNTS: readonly string[] = ['cronMinutes', 'maxRetries'];

/** A POSIX bracket class, equivalence class or collating symbol inside a bracket expression, which bash reads in `git.issueBranch` and JavaScript does not. */
const POSIX_CLASS = /\[[^\]]*\[([:=.])[^\]]+?\1\]/;

/**
 * Checks a consumer's configuration and fills its defaults.
 * @param input - What the consumer passed
 * @returns The configuration, or the keys that are missing or of the wrong shape
 */
export function readConfig(input: unknown): {config: DispatcherConfig;} | {invalid: string[];} {
  const given = (isObject(input) ? input : {}) as Partial<Record<keyof DispatcherConfigInput, unknown>>;
  const invalid: string[] = unknownKeys(given);
  const repository = isObject(given.repository) ? given.repository : {};
  if(!nonEmpty(repository.owner)) invalid.push('repository.owner');
  if(!nonEmpty(repository.name)) invalid.push('repository.name');
  const labels = isObject(given.labels) ? given.labels : {};
  if(!nonEmpty(labels.run)) invalid.push('labels.run');
  if(!labelList(labels.notReady) || labels.notReady.length === 0) invalid.push('labels.notReady');
  for(const key of ['classes', 'humanOnlyClasses'] as const) {
    if(labels[key] !== undefined && !labelList(labels[key])) invalid.push(`labels.${key}`);
  }
  if(labels.human !== undefined && !nonEmpty(labels.human)) invalid.push('labels.human');
  const routines = isObject(given.routines) ? given.routines : {};
  const executor = routines.executor;
  if(!isObject(executor) || Object.keys(executor).length === 0 || !Object.values(executor).every(isRoutineName)) invalid.push('routines.executor');
  if(typeof given.targets !== 'function') invalid.push('targets');
  if(given.locale !== undefined && !LOCALES.includes(given.locale as string)) invalid.push('locale');
  if(given.timeZone !== undefined && !validTimeZone(given.timeZone)) invalid.push('timeZone');
  if(given.start !== undefined && given.start !== 'person' && given.start !== 'label') invalid.push('start');
  for(const key of ['marks', 'pullRequest', 'timings'] as const) {
    if(given[key] !== undefined && !isObject(given[key])) invalid.push(key);
  }
  if(given.sessionComment !== undefined && typeof given.sessionComment !== 'boolean') invalid.push('sessionComment');
  const marks = isObject(given.marks) ? given.marks : {};
  if(marks.stop !== undefined && (!labelList(marks.stop) || marks.stop.length === 0)) invalid.push('marks.stop');
  if(given.trustedAssociations !== undefined && !labelList(given.trustedAssociations)) invalid.push('trustedAssociations');
  const pullRequest = isObject(given.pullRequest) ? given.pullRequest : {};
  const issueBranch = patternOf(pullRequest.issueBranch);
  if(pullRequest.issueBranch !== undefined && issueBranch === null) invalid.push('pullRequest.issueBranch');
  if(pullRequest.closeDeclared !== undefined && typeof pullRequest.closeDeclared !== 'boolean') invalid.push('pullRequest.closeDeclared');
  if(pullRequest.closeOn !== undefined && !isObject(pullRequest.closeOn)) invalid.push('pullRequest.closeOn');
  const closeOnGiven = isObject(pullRequest.closeOn) ? pullRequest.closeOn : {};
  if(closeOnGiven.opened !== undefined && typeof closeOnGiven.opened !== 'boolean') invalid.push('pullRequest.closeOn.opened');
  if(closeOnGiven.label !== undefined && !nonEmpty(closeOnGiven.label)) invalid.push('pullRequest.closeOn.label');
  const amendmentHeading = testPattern(given.amendmentHeading);
  if(given.amendmentHeading !== undefined && amendmentHeading === null) invalid.push('amendmentHeading');
  const noGates = testPattern(given.noGates);
  if(given.noGates !== undefined && noGates === null) invalid.push('noGates');
  const merge = given.merge === undefined ? undefined : mergeOf(given.merge, labels, invalid);
  const quota = given.quota === undefined ? undefined : quotaOf(given.quota, invalid);
  const chain = given.chain === undefined ? undefined : chainOf(given.chain, labels, invalid);
  const timings = isObject(given.timings) ? given.timings : {};
  for(const [key, value] of Object.entries(timings)) {
    if(!Object.hasOwn(DEFAULTS.timings, key)) continue;
    if(typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || (COUNTS.includes(key) && !Number.isInteger(value))) invalid.push(`timings.${key}`);
  }
  // Every retry, and one tick more for its give-up alert, must fit in the window, or a refused fire
  // leaves the window before it is given up, unalerted.
  const retry = {...DEFAULTS.timings, ...timings} as Record<string, number>;
  if(!invalid.some(key => key.startsWith('timings')) && (retry.maxRetries + 1) * retry.cronMinutes * MINUTE_MS > retry.retryWindowHours * HOUR_MS) {
    invalid.push(...RETRY_TIMINGS.filter(key => Object.hasOwn(timings, key)).map(key => `timings.${key}`));
  }
  if(invalid.length > 0) return {invalid};
  const valid = given as unknown as DispatcherConfigInput;
  const closeOn = valid.pullRequest?.closeOn ?? {};
  return {
    config: {
      repository: {owner: valid.repository.owner, name: valid.repository.name},
      locale: (valid.locale ?? DEFAULTS.locale) as Locale,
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
        issueBranch: issueBranch ?? DEFAULTS.pullRequest.issueBranch,
        closeOn: {
          opened: closeOn.opened ?? DEFAULTS.pullRequest.closeOn.opened,
          ...closeOn.label === undefined ? {} : {label: closeOn.label}
        },
        closeDeclared: valid.pullRequest?.closeDeclared ?? DEFAULTS.pullRequest.closeDeclared
      },
      sessionComment: valid.sessionComment ?? DEFAULTS.sessionComment,
      ...amendmentHeading === null ? {} : {amendmentHeading},
      ...noGates === null ? {} : {noGates},
      ...merge === undefined ? {} : {merge},
      ...quota === undefined ? {} : {quota},
      ...chain === undefined ? {} : {chain},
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
 * each value once. Each value is passed on as written, the defaults of trellis filling what is
 * unset: `readConfig` judges them, so an empty run label (trellis has no default for it), a locale
 * it does not know or a pattern that does not compile is refused by name, never replaced.
 * @param values - The three keys, as `trellis config get` prints them
 * @returns The run label, the issue branch and the locale of the input
 */
export function trellisPreset(values: TrellisValues): {locale: string; labels: {run: string;}; pullRequest: {issueBranch: string;};} {
  return {
    locale: values['project.locale'] || DEFAULTS.locale,
    labels: {run: values['autonomy.runLabel']},
    pullRequest: {issueBranch: values['git.issueBranch'] || TRELLIS_ISSUE_BRANCH}
  };
}

/**
 * The targets a Worker's secrets name: `FIRE_URL_<ROUTINE>__<LOGIN>` with
 * `FIRE_TOKEN_<ROUTINE>__<LOGIN>`, so each person registers their own routines and the routine of
 * whoever put the label fires, then `FIRE_URL_<ROUTINE>` with `FIRE_TOKEN_<ROUTINE>`. Each name
 * upper-cased, any character outside `A-Z0-9` an underscore. A level counts only with both set.
 * @param routine - The routine
 * @param actor - The login whose routine fires, if known
 * @param env - The Worker's bindings and secrets
 * @returns The target, or null when no level names both
 */
export const envTargets: Targets = (routine, actor, env) => {
  const name = (value: string) => value.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_');
  const suffixes = actor ? [`${name(routine)}__${name(actor)}`, name(routine)] : [name(routine)];
  for(const suffix of suffixes) {
    const url = env[`FIRE_URL_${suffix}`];
    const token = env[`FIRE_TOKEN_${suffix}`];
    if(nonEmpty(url) && nonEmpty(token)) return {url, token};
  }
  return null;
};

/**
 * Whether a text's author is one whose plan, stop mark or dependency line counts.
 * @param config - The configuration
 * @param association - The `author_association` GitHub gave the text
 * @returns Whether it counts
 */
export function isTrusted(config: Pick<DispatcherConfig, 'trustedAssociations'>, association: string | undefined): boolean {
  return association !== undefined && config.trustedAssociations.includes(association);
}

/**
 * Whether a comment is a stop mark: its first line, trimmed, is one of `marks.stop`. Who wrote it
 * is `isTrusted`'s to say.
 * @param config - The configuration
 * @param body - The comment's body
 * @returns Whether it stops a run
 */
export function isStopMark(config: Pick<DispatcherConfig, 'marks'>, body: string): boolean {
  return config.marks.stop.includes(body.split('\n', 1)[0].trim());
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function labelList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(nonEmpty);
}

/**
 * The keys of an input no level knows, by their path.
 * @param given - The input
 * @returns The paths
 */
function unknownKeys(given: Record<string, unknown>): string[] {
  const found: string[] = [];
  const walk = (value: unknown, path: string): void => {
    const known = KNOWN_KEYS[path];
    if(known === undefined || !isObject(value)) return;
    for(const [key, inner] of Object.entries(value)) {
      const at = path === '' ? key : `${path}.${key}`;
      if(known.includes(key)) walk(inner, at);
      else found.push(at);
    }
  };
  walk(given, '');
  return found;
}

/**
 * A pattern given as one, or as its source. A source with a POSIX bracket class (`[[:digit:]]`),
 * which bash reads in `trellis.config` and JavaScript compiles into another meaning, is refused.
 * @param value - What the input gave
 * @returns The pattern, or null when it is neither one nor a source that compiles
 */
function patternOf(value: unknown): RegExp | null {
  if(value instanceof RegExp) return POSIX_CLASS.test(value.source) ? null : value;
  if(typeof value !== 'string' || value === '' || POSIX_CLASS.test(value)) return null;
  try {
    return new RegExp(value);
  } catch {
    return null;
  }
}

/**
 * A pattern a value is tested against, as `patternOf` reads it, and never global or sticky: their
 * `test` moves `lastIndex`, so the same value would answer differently on its next test.
 * @param value - The pattern, or its source
 * @returns The pattern, or null when it is not one or keeps state
 */
function testPattern(value: unknown): RegExp | null {
  const pattern = patternOf(value);
  return pattern === null || pattern.global || pattern.sticky ? null : pattern;
}

/**
 * The merge of an input, its faults pushed by path. A class must be one of `labels.classes` and
 * none of `labels.humanOnlyClasses`: a class only a person starts is not one the core finishes alone.
 * @param value - What the input gave as `merge`
 * @param labels - The input's labels, for its classes
 * @param invalid - Where the faults go
 * @returns The merge, or undefined when it has a fault
 */
function mergeOf(value: unknown, labels: Record<string, unknown>, invalid: string[]): MergeConfig | undefined {
  if(!isObject(value)) {
    invalid.push('merge');
    return undefined;
  }
  const before = invalid.length;
  if(!nonEmpty(value.base)) invalid.push('merge.base');
  const known = labelList(labels.classes) ? labels.classes : DEFAULTS.labels.classes;
  const humanOnly = labelList(labels.humanOnlyClasses) ? labels.humanOnlyClasses : DEFAULTS.labels.humanOnlyClasses;
  const classes: Record<string, RegExp | null> = {};
  if(!isObject(value.classes) || Object.keys(value.classes).length === 0) invalid.push('merge.classes');
  else {
    for(const [name, mark] of Object.entries(value.classes)) {
      const pattern = mark === true ? null : testPattern(mark);
      if(!known.includes(name) || humanOnly.includes(name) || (mark !== true && pattern === null)) invalid.push(`merge.classes.${name}`);
      else classes[name] = pattern;
    }
  }
  if(!labelList(value.checks) || value.checks.length === 0) invalid.push('merge.checks');
  if(value.claimedBy !== undefined && (!labelList(value.claimedBy) || value.claimedBy.length === 0)) invalid.push('merge.claimedBy');
  for(const key of ['workflow', 'label'] as const) {
    if(value[key] !== undefined && !nonEmpty(value[key])) invalid.push(`merge.${key}`);
  }
  if(value.candidates !== undefined && (!wholePositive(value.candidates) || value.candidates > MERGE_LOOKUPS)) invalid.push('merge.candidates');
  if(invalid.length > before) return undefined;
  const optional = Object.fromEntries((['claimedBy', 'workflow', 'label', 'candidates'] as const).filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  return {base: value.base as string, classes, checks: value.checks as readonly string[], ...optional};
}

/**
 * The quota of an input, its faults pushed by path.
 * @param value - What the input gave as `quota`
 * @param invalid - Where the faults go
 * @returns The quota, or undefined when it has a fault
 */
function quotaOf(value: unknown, invalid: string[]): QuotaConfig | undefined {
  if(!isObject(value)) {
    invalid.push('quota');
    return undefined;
  }
  const before = invalid.length;
  if(!wholePositive(value.fires)) invalid.push('quota.fires');
  if(!positive(value.windowHours)) invalid.push('quota.windowHours');
  if(invalid.length > before) return undefined;
  return {fires: value.fires as number, windowHours: value.windowHours as number};
}

/**
 * The chain of an input, its faults pushed by path. Its label is none of the labels the core reads
 * otherwise, as the input gives them or their defaults: one that is would start or hold a run by itself.
 * @param value - What the input gave as `chain`
 * @param labels - The input's labels
 * @param invalid - Where the faults go
 * @returns The chain, or undefined when it has a fault
 */
function chainOf(value: unknown, labels: Record<string, unknown>, invalid: string[]): ChainConfig | undefined {
  if(!isObject(value)) {
    invalid.push('chain');
    return undefined;
  }
  const before = invalid.length;
  const taken = [
    labels.run,
    labels.human ?? DEFAULTS.labels.human,
    ...labelList(labels.notReady) ? labels.notReady : [],
    ...labelList(labels.classes) ? labels.classes : DEFAULTS.labels.classes
  ];
  if(!nonEmpty(value.label) || taken.includes(value.label)) invalid.push('chain.label');
  if(value.maxInFlight !== undefined && !wholePositive(value.maxInFlight)) invalid.push('chain.maxInFlight');
  if(value.startBy !== undefined && value.startBy !== 'label' && value.startBy !== 'fire') invalid.push('chain.startBy');
  if(invalid.length > before) return undefined;
  const startBy = value.startBy === undefined ? {} : {startBy: value.startBy as 'label' | 'fire'};
  return {label: value.label as string, maxInFlight: (value.maxInFlight as number | undefined) ?? DEFAULTS.chain.maxInFlight, ...startBy};
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function wholePositive(value: unknown): value is number {
  return positive(value) && Number.isInteger(value);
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
