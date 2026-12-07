# trellis-dispatcher

The dispatcher of trellis's Autonomy module: a Cloudflare Worker core that fires a routine when a person labels an issue, logs each fire, and closes it from what GitHub says. Projects import it module by module through the subpaths of `package.json`.

<!-- trellis:method -->
## Working method

`trellis sync` writes this block from trellis (`.trellis/`); it is changed in trellis, not here. It describes how Claude works in this project, on every turn.

### Before acting

- Claude studies the whole flow before touching it: who calls it, what it reads, what it writes, what tests it.
- The gaps that reading closes (code, config, history, logs) are closed before proposing. "Not established" is said only of what cannot be checked, and it is said.
- Claude proposes before acting and waits for approval. It first considers an external alternative (a library, a tool, a service) to building.
- Simple beats clever. No abstraction until two real uses. No "safe rollout" feature flags: what waits for a date ships switchable by configuration.
- The ratchet question: does this change loosen something that is prevented today? If so, it is said before doing it (see Ratchets).
- Before calling something done, the project's real typecheck and lint run (`trellis check`), not a reading of the diff.
- The report is honest: what failed is said with its output, what was not done is said, what was verified is stated plainly.

### Delivering

- Claude delivers the finished solution and escalates to a person only what needs one: a decision, an access, something irreversible.
- A question from the person mid-task is a question, not an order to change course.
- When Claude sees how to make its own work more efficient, it proposes it with data: what it costs today and what it would cost.

### Anti-duplication

- Search by files first and by lines after, before writing something that may exist.
- Every derived value has one canonical definition. A second copy is a defect even when it matches today.
- Changing the meaning of a metric sweeps all its consumers in the same change.
- The home of a new file is decided explicitly, by the layout of this `CLAUDE.md`.
- What is replaced is deleted in the same change that replaces it.
- Metrics are honest: they measure what they say they measure.

### Git

- Claude never commits on the release branch or the integration branch: each issue is worked in its worktree (`trellis worktree add <n> <slug>`).
- A push always carries an explicit refspec (`git push origin <branch>`): the guard judges a bare push by the branch of the checkout.
- Never `amend`, `reset` or `force-push` without the approval of that specific action. "Go ahead" or "continue" do not approve those actions.
- Changes in the working tree are never discarded to tidy up. An uncommitted change is not storage: work that outlives the session is committed on a branch in the same turn.

### Ratchets

- A ratchet keeps something that was cleaned up from growing back: suppressions, tests, lint rules, size limits, exception lists.
- Before loosening one, Claude objects with data: what regresses, what it costs and which alternative does not regress. Then it waits for the person. With their confirmation, `git config branch.<branch>.ratchet-loosened true`, and the pull request carries the **Setback** section.
- A new guard is measured against the merged history while planning, not when it runs: how many cases of the history it would have stopped, and how many without reason.
- A test rung that is switched off carries a return date (`offUntil`), and switching it on costs a full catch-up run.

### Worktrees

- `EnterWorktree` acts only when this text names it for the task: after `trellis worktree add`, with the path it prints.
- Leaving is with `ExitWorktree` and `keep`, never with `remove`: `trellis worktree prune` decides what is deleted.
- Inside a worktree session, Claude Code rejects Bash with git in complex form (heredocs, `$(...)`, loops, even the word in a path). Long text goes through Write and Bash runs simple lines.

### Conflicts in instruction files

A conflict in a `CLAUDE.md`, a rule or a skill is resolved from the branch's own version plus its own change, never by rebuilding the file from the integration branch.

### Memory

- Memory keeps preferences and pointers, not state. State (pending migrations, uncommitted code, the state of a template) is read again from its source when used.
- What another session did lives in its transcript (`~/.claude/projects/**/*.jsonl`), not in git. A hypothesis a cheap query can check is checked before acting on it.

### Cost

- More use of Claude is never free. A proposal that adds runs, reviews or subagents states its weight on the quota.
- The big lever is short tool output (read ranges, not whole files; filter the output), not lowering the effort.

### Plans

- Before proposing a plan, the `trellis-plan-reviewer` agent checks it in a clean context, with the request it answers: its verdict goes with the proposal, and each of its points as corrected or rejected, with the reason.
- No plan lives in a folder git ignores. Business context goes to `docs/`.
- What is learned from the code goes to the `CLAUDE.md` or the rule closest to that code, at the height of the concept.
- A plan that changes the model a kind of work runs on (a class, a gate, an agent) is written after reading every guard that enforces that pairing, at the claim and at the commit (a hook of the settings, a git hook, a check the config names), and names each one, or says there is none.

### Cycle

- The approved plan lives in the issue, written from the mould (`.trellis/templates/en/issue.md`) and created with `trellis issue create --title <t> --body-file <file>`, which checks it and labels it with its complexity (S, M or L, as the mould defines them: a gate never raises it).
- The body of an issue is never edited. A change of the plan is a comment headed `## Amendment (<date>)`, with the sections it replaces, whole, as `###` headings.
- An issue is worked with `/trellis-work <n>`: at pick-up `trellis issue check <n>` passes (with `--print`, the plan in force), and the integration branch is fetched before the body is written: a claim about it is checked there.
- An issue without a plan (a symptom, a lesson) is legitimate. It is created with `gh issue create` or `gh issue new`, which a guard wants after a search of the backlog, unclassed, and gets its plan later, as an amendment with the five sections and the complexity line.
- What a piece of work leaves for another issue goes through `trellis issue follow-up`.
- A pull request opens as a draft. `trellis-plan-check` runs, then `gh pr ready`; an S that only touches Markdown and names no gate skips it.
- Its body carries `Closes #<n>`, one line `Lesson:` (`none`, `local: <what>` or `framework: <what>`), **Before merging** and **After merging**, each `none` or a list.
- A merge goes through `/trellis-merge <pr>`.
- What merged work left undone: `gh issue list --state closed --label pending-actions`.

### Releases

- Every pull request is a releasable increment.
- What waits for a date ships switchable by configuration.
- A backfill never leaves an empty view between the deploy and a script.
- A test the plan names is written even when it cannot run locally, and the pull request says which rung is left waiting.
- A quality barrier reaches the release branch or does not exist. Lint goes inside the barrier: taking it out because of accumulated drift is irreversible in practice.

### Subagents

- A subagent or a routine receives the critical rules in its prompt, without being asked to read what the harness already loads for it.
- Its report carries a length cap and is a claim to verify, not a fact.
- It shares the file system: it writes with `mktemp`, and the parent uses unique names.
- A search takes a cheap model. Sibling jobs go in tabs, not in subagents.
<!-- /trellis:method -->

## Orientation

The project's instruction files and when each one loads. `trellis sync` writes the table.

<!-- trellis:orientation -->
| File | Loads | Covers |
|---|---|---|
<!-- /trellis:orientation -->

## Commands

<!-- trellis:commands -->
- `trellis check` runs, in order: `typecheck`, `lint`, `test`.
- `install`: `npm ci`. Installs the dependencies of the lockfile.
- `typecheck`: `npm run typecheck`. tsc over the sources and the tests, strict, without emitting. Then the sources and the template again against @cloudflare/workers-types 5 (tsconfig.v5.json).
- `lint`: `npm run lint`. ESLint over the sources and the tests.
- `test`: `npm test`. Every vitest suite.
- `secrets`: `gitleaks protect --staged --redact`. The secret scan of the staged change, and of the history in CI.
<!-- /trellis:commands -->

## Gates

<!-- trellis:gates -->
No gates: `[gate "<name>"]` in `trellis.config` declares them.
<!-- /trellis:gates -->

## Layout

- `src/`: the TypeScript sources, one module per subpath of `package.json` `exports`, each module with behaviour with its `*.test.ts` beside it (a file of constants alone, as `src/time.ts`, has none). No build step: a consumer compiles them from `node_modules`.
- `src/github/`: the GitHub adapter (the webhook parser and the REST client).
- `src/testing/`: the fakes and builders a consumer's suite imports (`trellis-dispatcher/testing`).
- `migrations/`: the D1 migrations of the core, which a consumer copies into its own directory.
- `template/`: the minimal Worker that wires the core, deployed by nobody from here.
- `.trellis/`, `.claude/skills/trellis-*`, `.claude/agents/trellis-*`: the copy of trellis, written by `trellis update`.

## Anti-duplication in this project

- Lengths of time: `src/time.ts`.
- The fire of a routine: `src/fire.ts`. The HMAC of a delivery: `src/signature.ts`.
- Every visible text (an alert, a comment on GitHub): `src/messages/`, one catalogue per locale.
- Every label, routine name, pattern and time zone: the `DispatcherConfig` a consumer passes, never a constant of a module.

## Conventions

- Strict TypeScript, ESM, imports without extension inside `src/`.
- A module answers a value for an expected failure (`{ok: false, ...}`) and throws only on a programming error.
- No name of a consumer anywhere: fixtures use `owner/repo`, logins such as `alice` and `outsider`.

## Never

- Never commit on the release branch or the integration branch.
- Never push without an explicit refspec.
- Never run a test rung that `TESTING.md` marks as not runnable by Claude.
- Never add a call that merges, updates a branch, writes a variable or talks GraphQL: the core cannot merge, by construction.
- Never commit a secret or a `.dev.vars`; the template names its secrets and holds none.

## Before calling it done

- [ ] `trellis check` green.
- [ ] `trellis hygiene` green if the change touches instructions.
- [ ] New tests per the map of `TESTING.md`, seen failing before passing.
- [ ] `trellis private-names --file` on every added file, `--text` on `git log -p origin/main..HEAD` before a push.
- [ ] Commit on the issue's branch, push with an explicit refspec, pull request with its `Lesson:` line, **Summary**, **Verification**, **Before merging** and **After merging**.
