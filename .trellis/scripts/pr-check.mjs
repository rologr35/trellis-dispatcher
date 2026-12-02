// The judgment of `trellis pr-check` (scripts/pr-check.sh holds the contract).
//   node pr-check.mjs <body|commit> <file> <has-setback:true|false> <branch|-> <loosened:true|false> <cycle head|-> <message file> <issue|->
// The message file is written when the shape of a commit is judged: the message as git will write it.

import {readFileSync, writeFileSync} from 'node:fs';
import {loadConfig} from '../lib/config.mjs';
import {LESSON, PR_SECTIONS, localeOf, requiredSections} from '../lib/locale.mjs';
import {styleMisses} from '../lib/style.mjs';
import {closedIssues, itemsOf, kindOf, lessonsOf, readBody, sectionOf, withoutLessons} from './issue-close.mjs';

const [, , mode, file, hasSetback, branchArg, loosened, cycleArg, messageFile, issueArg] = process.argv;
const branch = branchArg === '-' ? '' : branchArg;
// The issue of --issue, which stands in place of the one the branch names.
const given = issueArg === '-' ? '' : issueArg;
const config = loadConfig();
const tracker = config.get('tracker.kind');
const SECTIONS = PR_SECTIONS[localeOf(config)];
const required = requiredSections(config);
const actions = config.all('pr.action').filter(Boolean);

const misses = [];
const style = (text, what) => misses.push(...styleMisses(text, what, config.get('style.bareReference')));

const text = readFileSync(file, 'utf8');

if (mode === 'commit') {
  const scissors = text.search(/^# -+ >8 -+$/m);
  const message = (scissors === -1 ? text : text.slice(0, scissors))
    .split('\n')
    .filter(l => !l.startsWith('#'))
    .join('\n')
    .trim();
  const subject = message.split('\n')[0] ?? '';
  if (/^(Merge |Revert "|fixup! |squash! |amend! )/.test(subject)) process.exit(0);
  writeFileSync(messageFile, `${message}\n`);
  const types = 'feat|fix|chore|docs|refactor|test|ci|perf|build|style|revert';
  const withIssue = tracker === 'github';
  const shape = new RegExp(`^(?:${types})(?:\\([\\w./-]+(?:,[\\w./-]+)*\\))?!?: .+${withIssue ? ' \\(#(\\d+)\\)' : ''}$`).exec(subject);
  if (!shape) {
    misses.push(`commit: the first line is not \`type(scope): message${withIssue ? ' (#n)' : ''}\``);
  } else if (withIssue) {
    const own = given || /^(\d+)-/.exec(branch)?.[1];
    const said = given ? `the issue given is #${given}` : `the branch ${branch} is of #${own}`;
    if (own && shape[1] !== own) misses.push(`commit: cites #${shape[1]} and ${said}`);
  }
  style(message, 'commit');
} else {
  const body = readBody(text);
  const without = withoutLessons(body, localeOf(config));
  // A section's place is looked for in the prose, so a heading in code is none. Code is content, except
  // of the setback: one that only quotes says nothing.
  const contentOf = (name, source = body.lines) => sectionOf(body.outline, name, without(source));
  // What a line says without its bullet and check box: a bare one, left by what was blanked, says nothing.
  const said = line => line.replace(/^(?:[-*+]|\d+[.)])(?:\s+|$)(?:\[[ xX]\](?:\s+|$))?/, '');
  const setback = (contentOf(SECTIONS.setback, body.prose) ?? [])
    .map(said)
    .filter(l => /[\p{L}\p{N}]/u.test(l) && !SECTIONS.none.test(l));
  if (hasSetback === 'true') process.exit(setback.length > 0 ? 0 : 1);
  for (const name of required) {
    const content = contentOf(name);
    if (!content || content.length === 0) misses.push(`body: missing the section **${name}**`);
  }
  if (contentOf(SECTIONS.setback) && setback.length === 0) {
    misses.push(`body: **${SECTIONS.setback}** is empty; it says what regresses, its cost and why it was accepted`);
  }
  if (loosened === 'true' && setback.length === 0) {
    misses.push(`body: the branch loosens a ratchet (ratchet-loosened): **${SECTIONS.setback}** says what regresses, its cost and why it was accepted`);
  }
  for (const name of actions.length > 0 ? [SECTIONS.beforeMerging, SECTIONS.afterMerging] : []) {
    for (const item of itemsOf(body, name).filter(text => !SECTIONS.none.test(text))) {
      if (actions.some(action => item.replace(/^`/, '').startsWith(action))) continue;
      misses.push(`body: **${name}**: "${item}" does not start with one of the actions: ${actions.join(', ')}`);
    }
  }
  if (given || cycleArg !== '-') {
    const closed = closedIssues(body);
    // A branch whose shape does not start with a number does not say which issue is its own.
    const own = given || /^(\d+)-/.exec(cycleArg)?.[1];
    if (own ? !closed.includes(Number(own)) : closed.length === 0) {
      const which = given ? `#${given}` : `of ${cycleArg}`;
      misses.push(`body: does not close the issue ${which}; write \`Closes #${own ?? '<n>'}\` outside code`);
    }
    const {label, none, local, framework} = LESSON[localeOf(config)];
    const answers = `\`${label}: ${none}\`, \`${label}: ${local}: <what>\` or \`${label}: ${framework}: <what>\``;
    const lessons = lessonsOf(body, localeOf(config));
    if (lessons.length === 0) misses.push(`body: missing the line ${answers}, outside code`);
    if (lessons.length > 1) misses.push(`body: ${lessons.length} lesson lines, and it is one`);
    for (const {text} of lessons.filter(l => !l.valid)) misses.push(`body: \`${text}\` is not ${answers}`);
    for (const name of [SECTIONS.beforeMerging, SECTIONS.afterMerging]) {
      const kind = kindOf(contentOf(name), SECTIONS.none);
      if (kind === 'missing') misses.push(`body: missing the section **${name}**`);
      if (kind === 'prose') misses.push(`body: **${name}** is \`${SECTIONS.noneWord}\` or a list`);
    }
  }
  style(text, 'body');
}

if (misses.length === 0) process.exit(0);
console.error(`pr-check:\n${misses.map(m => `  - ${m}`).join('\n')}`);
process.exit(1);
