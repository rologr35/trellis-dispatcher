import {describe, expect, it} from 'vitest';
import {type DispatcherConfig, type DispatcherConfigInput, envTargets, isTrusted, readConfig, trellisPreset} from './config';
import {MIN_PENDING_AGE_MINUTES} from './time';

const targets = () => null;

/** The required keys alone, the run label as a test of trellis would set it. */
const REQUIRED: DispatcherConfigInput = {
  repository: {owner: 'owner', name: 'repo'},
  labels: {run: 'autonomy-run', notReady: ['not-ready']},
  routines: {executor: {S: 'run-s', M: 'run-m'}},
  targets
};

/**
 * Reads an input that has to be valid.
 * @param input - The input
 * @returns The configuration
 */
function valid(input: unknown): DispatcherConfig {
  const read = readConfig(input);
  if(!('config' in read)) throw new Error(`invalid: ${read.invalid.join(', ')}`);
  return read.config;
}

describe('readConfig', () => {
  it('keeps the required keys as given', () => {
    const config = valid(REQUIRED);
    expect(config.repository).toEqual({owner: 'owner', name: 'repo'});
    expect(config.labels.run).toBe('autonomy-run');
    expect(config.labels.notReady).toEqual(['not-ready']);
    expect(config.routines.executor).toEqual({S: 'run-s', M: 'run-m'});
    expect(config.targets).toBe(targets);
  });

  it.each<[string, (config: DispatcherConfig) => unknown, unknown]>([
    ['locale', config => config.locale, 'en'],
    ['timeZone', config => config.timeZone, 'UTC'],
    ['start', config => config.start, 'person'],
    ['labels.human', config => config.labels.human, 'human'],
    ['labels.classes', config => config.labels.classes, ['S', 'M', 'L']],
    ['labels.humanOnlyClasses', config => config.labels.humanOnlyClasses, ['L']],
    ['marks.stop', config => config.marks.stop, ['<!-- trellis:stopped -->']],
    ['trustedAssociations', config => config.trustedAssociations, ['OWNER', 'MEMBER', 'COLLABORATOR']],
    ['pullRequest.issueBranch', config => config.pullRequest.issueBranch.source, '^[0-9]+-[a-z0-9-]+$'],
    ['pullRequest.closeOn', config => config.pullRequest.closeOn, {opened: false}],
    ['pullRequest.closeDeclared', config => config.pullRequest.closeDeclared, false],
    ['sessionComment', config => config.sessionComment, false],
    ['amendmentHeading', config => config.amendmentHeading, undefined],
    ['noGates', config => config.noGates, undefined],
    ['timings', config => config.timings, {unclosedAfterHours: 2, cronMinutes: 15, maxRetries: 8, retryWindowHours: 12, pendingAfterMinutes: MIN_PENDING_AGE_MINUTES}]
  ])('defaults %s', (_key, read, expected) => {
    expect(read(valid(REQUIRED))).toEqual(expected);
  });

  it('reads amendmentHeading as a RegExp, a string with no flags and a RegExp with its own', () => {
    expect(valid({...REQUIRED, amendmentHeading: '^\\*\\*Amendment'}).amendmentHeading).toEqual(/^\*\*Amendment/);
    expect(valid({...REQUIRED, amendmentHeading: /^\*\*amendment/i}).amendmentHeading).toEqual(/^\*\*amendment/i);
  });

  it('reads noGates as a RegExp, a string with no flags and a RegExp with its own', () => {
    expect(valid({...REQUIRED, noGates: '^ninguno$'}).noGates).toEqual(/^ninguno$/);
    expect(valid({...REQUIRED, noGates: /^ninguno$/i}).noGates).toEqual(/^ninguno$/i);
  });

  it('lets the input override each default, a timing alone keeping the others', () => {
    const config = valid({
      ...REQUIRED,
      locale: 'es',
      timeZone: 'America/New_York',
      start: 'label',
      labels: {...REQUIRED.labels, human: 'person', classes: ['XS', 'S'], humanOnlyClasses: []},
      marks: {stop: ['stop-run']},
      trustedAssociations: ['OWNER'],
      pullRequest: {issueBranch: /^\d+-[a-z]+$/, closeOn: {opened: true, label: 'ready'}, closeDeclared: true},
      sessionComment: true,
      timings: {maxRetries: 3, retryWindowHours: 1}
    });
    expect(config.locale).toBe('es');
    expect(config.timeZone).toBe('America/New_York');
    expect(config.start).toBe('label');
    expect(config.labels).toEqual({run: 'autonomy-run', human: 'person', classes: ['XS', 'S'], humanOnlyClasses: [], notReady: ['not-ready']});
    expect(config.marks.stop).toEqual(['stop-run']);
    expect(config.trustedAssociations).toEqual(['OWNER']);
    expect(config.pullRequest).toEqual({issueBranch: /^\d+-[a-z]+$/, closeOn: {opened: true, label: 'ready'}, closeDeclared: true});
    expect(config.sessionComment).toBe(true);
    expect(config.timings).toEqual({unclosedAfterHours: 2, cronMinutes: 15, maxRetries: 3, retryWindowHours: 1, pendingAfterMinutes: MIN_PENDING_AGE_MINUTES});
  });

  it('keeps a pendingAfterMinutes as given, the store holding the floor', () => {
    expect(valid({...REQUIRED, timings: {pendingAfterMinutes: 45}}).timings.pendingAfterMinutes).toBe(45);
    expect(valid({...REQUIRED, timings: {pendingAfterMinutes: 5}}).timings.pendingAfterMinutes).toBe(5);
  });

  it.each<[string, unknown]>([
    ['labels.run', {...REQUIRED, labels: {notReady: ['not-ready']}}],
    ['labels.run', {...REQUIRED, labels: {run: '', notReady: ['not-ready']}}],
    ['labels.notReady', {...REQUIRED, labels: {run: 'autonomy-run'}}],
    ['labels.notReady', {...REQUIRED, labels: {run: 'autonomy-run', notReady: []}}],
    ['routines.executor', {...REQUIRED, routines: undefined}],
    ['routines.executor', {...REQUIRED, routines: {executor: {}}}],
    ['routines.executor', {...REQUIRED, routines: {executor: {S: 'r'.repeat(101)}}}],
    ['targets', {...REQUIRED, targets: undefined}],
    ['repository.owner', {...REQUIRED, repository: {name: 'repo'}}],
    ['repository.name', {...REQUIRED, repository: {owner: 'owner'}}]
  ])('refuses a missing required key, naming it: %s', (key, input) => {
    expect(readConfig(input)).toEqual({invalid: [key]});
  });

  it('names an inherited key of timings once', () => {
    expect(readConfig({...REQUIRED, timings: {toString: 'x'}})).toEqual({invalid: ['timings.toString']});
  });

  it('names every missing key of an empty input', () => {
    expect(readConfig(undefined)).toEqual({invalid: ['repository.owner', 'repository.name', 'labels.run', 'labels.notReady', 'routines.executor', 'targets']});
  });

  it.each<[string, Partial<Record<string, unknown>>]>([
    ['locale', {locale: 'fr'}],
    ['timeZone', {timeZone: 'Nowhere/Never'}],
    ['start', {start: 'always'}],
    ['marks.stop', {marks: {stop: []}}],
    ['trustedAssociations', {trustedAssociations: 'OWNER'}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: 5}}],
    ['timings.maxRetries', {timings: {maxRetries: 0}}],
    ['timings.retries', {timings: {retries: 3}}],
    ['timings', {timings: 'abc'}],
    ['marks', {marks: ['x']}],
    ['pullRequest', {pullRequest: 'yes'}],
    ['sessionComment', {sessionComment: 'false'}],
    ['pullRequest.closeDeclared', {pullRequest: {closeDeclared: 'no'}}],
    ['pullRequest.closeOn.opened', {pullRequest: {closeOn: {opened: 1}}}],
    ['pullRequest.closeOn.label', {pullRequest: {closeOn: {label: 5}}}],
    ['pullRequest.closeOn', {pullRequest: {closeOn: true}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '[bad'}}],
    ['amendmentHeading', {amendmentHeading: '[bad'}],
    ['amendmentHeading', {amendmentHeading: 5}],
    ['amendmentHeading', {amendmentHeading: /^Amendment/g}],
    ['amendmentHeading', {amendmentHeading: /^Amendment/y}],
    ['noGates', {noGates: '(bad'}],
    ['noGates', {noGates: ['none']}],
    ['noGates', {noGates: /^none$/g}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[[:digit:]]+-[[:alnum:]-]+$'}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[0-9]+-[a-z[:digit:]-]+$'}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: /^[0-9]+-[^[:space:]]+$/}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[0-9]+-[[=a=]b-]+$'}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[0-9]+[[.hyphen.]][a-z]+$'}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[0-9]+-[[=A=]b-]+$'}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[0-9]+-[[.0.]]+$'}}],
    ['pullRequest.issueBranch', {pullRequest: {issueBranch: '^[0-9]+-[[=é=]]$'}}],
    ['labels.notReady', {labels: {run: 'autonomy-run', notReady: ['']}}],
    ['labels.classes', {labels: {run: 'autonomy-run', notReady: ['x'], classes: ['S', '']}}],
    ['trustedAssociations', {trustedAssociations: ['OWNER', '']}],
    ['timings.maxRetries', {timings: {maxRetries: 2.5}}],
    ['timings.unclosedAfterHours', {timings: {unclosedAfterHours: Infinity}}],
    ['timings.pendingAfterMinutes', {timings: {pendingAfterMinutes: -1}}],
    ['timings.maxRetries', {timings: {maxRetries: 48}}],
    ['timings.retryWindowHours', {timings: {retryWindowHours: 2}}],
    ['timings.pendingAfterMinutes', {timings: {pendingAfterMinutes: Number.NaN}}],
    ['sessionComments', {sessionComments: true}],
    ['labels.humanOnly', {labels: {run: 'autonomy-run', notReady: ['x'], humanOnly: []}}],
    ['pullRequest.closedeclared', {pullRequest: {closedeclared: true}}],
    ['pullRequest.closeOn.open', {pullRequest: {closeOn: {open: true}}}],
    ['marks.stops', {marks: {stops: ['x']}}],
    ['repository.url', {repository: {owner: 'owner', name: 'repo', url: 'x'}}],
    ['routines.intake', {routines: {executor: {S: 'run-s'}, intake: {}}}]
  ])('refuses an optional key of the wrong shape, or a key it does not know, naming it: %s', (key, over) => {
    expect(readConfig({...REQUIRED, ...over})).toEqual({invalid: [key]});
  });
});

describe('merge', () => {
  const MERGE = {base: 'main', classes: {S: true, M: '^Verdict: satisfied$'}, checks: ['test']};

  it('is absent without the key', () => {
    expect(valid(REQUIRED).merge).toBeUndefined();
  });

  it('reads the base, each class with its mark or none, and the checks', () => {
    const {merge} = valid({...REQUIRED, merge: MERGE});
    expect(merge).toEqual({base: 'main', classes: {S: null, M: /^Verdict: satisfied$/}, checks: ['test']});
  });

  it('keeps a mark given as a RegExp with its flags', () => {
    expect(valid({...REQUIRED, merge: {...MERGE, classes: {M: /^verdict: satisfied$/im}}}).merge?.classes.M).toEqual(/^verdict: satisfied$/im);
  });

  it.each<[string, unknown]>([
    ['merge', 'yes'],
    ['merge.base', {...MERGE, base: ' '}],
    ['merge.base', {classes: MERGE.classes, checks: MERGE.checks}],
    ['merge.classes', {...MERGE, classes: {}}],
    ['merge.classes', {...MERGE, classes: ['S']}],
    ['merge.classes.X', {...MERGE, classes: {X: true}}],
    ['merge.classes.L', {...MERGE, classes: {L: true}}],
    ['merge.classes.M', {...MERGE, classes: {M: /^Verdict/g}}],
    ['merge.classes.M', {...MERGE, classes: {M: '(bad'}}],
    ['merge.classes.S', {...MERGE, classes: {S: false}}],
    ['merge.checks', {...MERGE, checks: []}],
    ['merge.checks', {base: 'main', classes: MERGE.classes}],
    ['merge.checks', {...MERGE, checks: ['test', '']}],
    ['merge.claimedBy', {...MERGE, claimedBy: []}],
    ['merge.claimedBy', {...MERGE, claimedBy: ['alice', ' ']}],
    ['merge.claimedBy', {...MERGE, claimedBy: 'alice'}],
    ['merge.workflow', {...MERGE, workflow: ' '}],
    ['merge.workflow', {...MERGE, workflow: 7}],
    ['merge.label', {...MERGE, label: ''}],
    ['merge.candidates', {...MERGE, candidates: 0}],
    ['merge.candidates', {...MERGE, candidates: 1.5}],
    ['merge.candidates', {...MERGE, candidates: 21}],
    ['merge.candidates', {...MERGE, candidates: '3'}],
    ['merge.order', {...MERGE, order: 'last'}]
  ])('refuses %s', (key, merge) => {
    expect(readConfig({...REQUIRED, merge})).toEqual({invalid: [key]});
  });

  it('keeps the claimants, the workflow, the label and the candidates', () => {
    const {merge} = valid({...REQUIRED, merge: {...MERGE, claimedBy: ['alice'], workflow: 'Check', label: 'agent', candidates: 20}});
    expect(merge).toEqual({base: 'main', classes: {S: null, M: /^Verdict: satisfied$/}, checks: ['test'], claimedBy: ['alice'], workflow: 'Check', label: 'agent', candidates: 20});
  });
});

describe('quota', () => {
  it('is absent without the key', () => {
    expect(valid(REQUIRED).quota).toBeUndefined();
  });

  it('keeps the fires and the window as given, a window of a fraction of an hour included', () => {
    expect(valid({...REQUIRED, quota: {fires: 3, windowHours: 0.5}}).quota).toEqual({fires: 3, windowHours: 0.5});
  });

  it.each<[string, unknown]>([
    ['quota', 3],
    ['quota.fires', {windowHours: 5}],
    ['quota.fires', {fires: 0, windowHours: 5}],
    ['quota.fires', {fires: 1.5, windowHours: 5}],
    ['quota.fires', {fires: '3', windowHours: 5}],
    ['quota.windowHours', {fires: 3}],
    ['quota.windowHours', {fires: 3, windowHours: 0}],
    ['quota.windowHours', {fires: 3, windowHours: Number.POSITIVE_INFINITY}],
    ['quota.window', {fires: 3, windowHours: 5, window: 5}]
  ])('refuses %s', (key, quota) => {
    expect(readConfig({...REQUIRED, quota})).toEqual({invalid: [key]});
  });
});

describe('chain', () => {
  it('is absent without the key', () => {
    expect(valid(REQUIRED).chain).toBeUndefined();
  });

  it('defaults maxInFlight to one, and keeps one given', () => {
    expect(valid({...REQUIRED, chain: {label: 'queued'}}).chain).toEqual({label: 'queued', maxInFlight: 1});
    expect(valid({...REQUIRED, chain: {label: 'queued', maxInFlight: 3}}).chain).toEqual({label: 'queued', maxInFlight: 3});
  });

  it('leaves startBy absent without it, and keeps label or fire', () => {
    expect(valid({...REQUIRED, chain: {label: 'queued'}}).chain).not.toHaveProperty('startBy');
    expect(valid({...REQUIRED, chain: {label: 'queued', startBy: 'label'}}).chain).toEqual({label: 'queued', maxInFlight: 1, startBy: 'label'});
    expect(valid({...REQUIRED, chain: {label: 'queued', startBy: 'fire'}}).chain).toEqual({label: 'queued', maxInFlight: 1, startBy: 'fire'});
  });

  it.each<[string, unknown]>([
    ['chain', 'queued'],
    ['chain.label', {}],
    ['chain.label', {label: ' '}],
    ['chain.label', {label: 'autonomy-run'}],
    ['chain.label', {label: 'human'}],
    ['chain.label', {label: 'not-ready'}],
    ['chain.label', {label: 'M'}],
    ['chain.maxInFlight', {label: 'queued', maxInFlight: 0}],
    ['chain.maxInFlight', {label: 'queued', maxInFlight: 1.5}],
    ['chain.startBy', {label: 'queued', startBy: 'search'}],
    ['chain.startBy', {label: 'queued', startBy: ''}],
    ['chain.startBy', {label: 'queued', startBy: true}],
    ['chain.order', {label: 'queued', order: 'age'}]
  ])('refuses %s', (key, chain) => {
    expect(readConfig({...REQUIRED, chain})).toEqual({invalid: [key]});
  });

  it('refuses a label equal to a human label or a not-ready label the input names', () => {
    expect(readConfig({...REQUIRED, labels: {...REQUIRED.labels, human: 'by-hand'}, chain: {label: 'by-hand'}})).toEqual({invalid: ['chain.label']});
    expect(readConfig({...REQUIRED, labels: {...REQUIRED.labels, notReady: ['not-ready', 'blocked']}, chain: {label: 'blocked'}})).toEqual({invalid: ['chain.label']});
  });
});

describe('trellisPreset', () => {
  it('maps the three keys of trellis.config', () => {
    const preset = trellisPreset({'autonomy.runLabel': 'autonomy-run', 'git.issueBranch': '^[0-9]+-[a-z]+$', 'project.locale': 'es'});
    expect(preset).toEqual({locale: 'es', labels: {run: 'autonomy-run'}, pullRequest: {issueBranch: '^[0-9]+-[a-z]+$'}});
  });

  it('accepts a plain class that starts and ends with a dot or a colon', () => {
    expect(valid({...REQUIRED, pullRequest: {issueBranch: '^[0-9]+-[.a-z.]+$'}}).pullRequest.issueBranch).toEqual(/^[0-9]+-[.a-z.]+$/);
    expect(valid({...REQUIRED, pullRequest: {issueBranch: '^[0-9]+-[:a-z:]+$'}}).pullRequest.issueBranch).toEqual(/^[0-9]+-[:a-z:]+$/);
  });

  it('compiles an issue branch given as text, as trellisPreset passes it', () => {
    expect(valid({...REQUIRED, pullRequest: {issueBranch: '^[0-9]+-[a-z]+$'}}).pullRequest.issueBranch).toEqual(/^[0-9]+-[a-z]+$/);
  });

  it('passes on a locale or an issue branch trellis.config got wrong, which readConfig then names', () => {
    const preset = trellisPreset({'autonomy.runLabel': 'autonomy-run', 'git.issueBranch': '[bad', 'project.locale': 'ES'});
    expect(readConfig({...REQUIRED, ...preset, labels: {...preset.labels, notReady: ['not-ready']}})).toEqual({invalid: ['locale', 'pullRequest.issueBranch']});
  });

  it('falls back to the defaults of trellis for the branch and the locale', () => {
    expect(trellisPreset({'autonomy.runLabel': 'autonomy-run'})).toEqual({locale: 'en', labels: {run: 'autonomy-run'}, pullRequest: {issueBranch: '^[0-9]+-[a-z0-9-]+$'}});
  });

  it('merges into an input readConfig accepts, the consumer adding what trellis does not say', () => {
    const preset = trellisPreset({'autonomy.runLabel': 'autonomy-run', 'project.locale': 'es'});
    const input: DispatcherConfigInput = {...REQUIRED, ...preset, labels: {...preset.labels, notReady: ['not-ready']}};
    const config = valid(input);
    expect(config.locale).toBe('es');
    expect(config.labels.run).toBe('autonomy-run');
  });

  it('passes on the empty run label of a trellis.config without one, which readConfig refuses', () => {
    const preset = trellisPreset({'autonomy.runLabel': ''});
    expect(readConfig({...REQUIRED, ...preset, labels: {...preset.labels, notReady: ['not-ready']}})).toEqual({invalid: ['labels.run']});
  });
});

describe('isTrusted', () => {
  const config = valid(REQUIRED);

  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('trusts %s', (association) => {
    expect(isTrusted(config, association)).toBe(true);
  });

  it.each(['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE', undefined])('does not trust %s', (association) => {
    expect(isTrusted(config, association)).toBe(false);
  });
});

describe('envTargets', () => {
  const env = {
    FIRE_URL_RUN_M__ALICE: 'https://fire.example/alice', FIRE_TOKEN_RUN_M__ALICE: 'ta',
    FIRE_URL_RUN_M: 'https://fire.example/m', FIRE_TOKEN_RUN_M: 'tm',
    FIRE_URL_MY_ROUTINE: 'https://fire.example/r', FIRE_TOKEN_MY_ROUTINE: 'tr',
    FIRE_URL_HALF: 'https://fire.example/h'
  };

  it('picks the pair of the person over the routine', () => {
    expect(envTargets('run-m', 'alice', env)).toEqual({url: 'https://fire.example/alice', token: 'ta'});
  });

  it('falls back to the routine for another person or none', () => {
    expect(envTargets('run-m', 'outsider', env)).toEqual({url: 'https://fire.example/m', token: 'tm'});
    expect(envTargets('run-m', undefined, env)).toEqual({url: 'https://fire.example/m', token: 'tm'});
  });

  it('turns every character outside A-Z0-9 into an underscore', () => {
    expect(envTargets('my.routine', 'outsider', env)).toEqual({url: 'https://fire.example/r', token: 'tr'});
  });

  it('answers null with half a pair, an empty value or nothing', () => {
    expect(envTargets('half', undefined, env)).toBeNull();
    expect(envTargets('run-m', undefined, {FIRE_URL_RUN_M: 'u', FIRE_TOKEN_RUN_M: ''})).toBeNull();
    expect(envTargets('none', 'alice', env)).toBeNull();
  });
});
