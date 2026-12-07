import type {Words} from './index';

/** The words of the core in English. */
export const en: Words = {
  noReference: '(no reference)',
  outcomes: {
    pr: 'pull request opened',
    planned: 'plan written',
    amended: 'amendment written',
    noop: 'nothing to write',
    stopped: 'stopped',
    error: 'error'
  },
  unclosed: (hours, at) => `no close ${hours} h after the start (${at}Z)`,
  rejected: detail => `start refused (${detail})`,
  retryPolicy: (minutes, max) => `Retry: the dispatcher retries it every ${minutes} min, up to ${max} times; it says when it starts or gives up`,
  retryAccepted: attempt => `retry ${attempt} accepted`,
  relabelByHand: run => `Start it by hand: take the label ${run} off and put it back`,
  runNowByHand: (routine, text) => `Start it by hand: Run now of ${routine} with the text "${text}"`,
  unblocked: title => `unblocked, yours: ${title}`,
  unblockedReason: reason => `Its dependencies are closed; no label because ${reason}`,
  invalidToken: 'GitHub token of the Worker invalid (401/403): it stops reading plans, closing issues and chaining dependencies',
  waitingHeader: '⏳ Waiting for a person',
  waitKinds: {permission: 'permission', question: 'question'},
  noTarget: 'no target configured, not fired',
  notRead: (run, reason) => `${run} not fired, the plan could not be read (${reason})`,
  holdWriteFailed: failures => `the hold could not be written on GitHub (${failures}); not fired`,
  releaseFailed: failure => `its dependencies closed, but the run label could not be moved (${failure}); the next tick tries again`,
  closeFailed: (issue, pull, error) => `Could not close #${issue}, which PR #${pull} declares: ${error}`,
  logFailed: (outcome, error) => `the log row could not be written (${outcome}): ${error}`,
  sessionLine: (url, routine, at) => `Claude session: ${url} (${routine}, ${at})`,
  dependencyWait: (named, run, several) => `Waiting for ${named}: put ${run} back once ${several ? 'they close' : 'it closes'}`,
  dependencyWaitByItself: (named, run, several) => `Waiting for ${named}: the dispatcher puts ${run} back once ${several ? 'they close' : 'it closes'}, or alerts when a person must`,
  gateHold: run => `The dispatcher does not fire ${run}: the plan names a hard gate, which never runs alone.`,
  emptyLine: '(empty line)',
  gateHoldNext: 'A person does it in their session: every `Gates:` line of the plan and its amendments counts, so an amendment does not lift it.',
  planHold: run => `The dispatcher does not fire ${run}: the plan has no \`Gates:\` line.`,
  planHoldNext: (run, notReady) => `An amendment adds it, \`Gates: none\` or the gates it touches; then \`${notReady}\` comes off and \`${run}\` goes on.`,
  waitWithdrawn: 'its wait for a dependency is withdrawn; the dispatcher will not resume it',
  waitNotWithdrawn: 'the withdrawal could not be recorded; its wait for a dependency still stands. Write the stop mark again',
  withdrawn: 'mandate withdrawn: the run stops at its next check; if it still opens a pull request, it is closed without merging',
  personStarts: 'a person starts every run'
};
