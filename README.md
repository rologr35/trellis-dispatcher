# trellis-dispatcher

The dispatcher of trellis's Autonomy module, as a core a Cloudflare Worker imports. When a person puts the run label on an issue, it fires the routine of the issue's class, with the text `#<n>`. It logs each fire in a D1 table, and closes it from what GitHub says: a pull request from the issue's branch, a stop mark, or the run label taken off. A cron sweeps the fires that never reported their end, retries the refused ones, and puts the run label back when an issue's dependencies close.

The core never merges by itself. With `merge` in its configuration, it picks a ready pull request by a fixed rule, and the consumer's `hooks.merge` merges it (see [Merging a ready pull request](#merging-a-ready-pull-request) and [What the core never does](#what-the-core-never-does)).

## Install

The package is the TypeScript sources, installed from git at a tag. There is no build step: Wrangler and Vitest compile it from `node_modules`.

```bash
npm install github:rologr35/trellis-dispatcher#v0.8.0
npm install --save-dev wrangler @cloudflare/workers-types
```

Start from [`template/`](template/), the smallest Worker that wires the core. Copy `template/wrangler.jsonc` and `template/src/index.ts` into your project, then:

1. Copy the core's migrations into your own migrations directory. One directory serves both the core's tables and your own. Each release's notes name the new migrations.

   ```bash
   mkdir -p migrations && cp node_modules/trellis-dispatcher/migrations/*.sql migrations/
   ```

2. Create the database. Put the id it prints in `database_id` of `wrangler.jsonc`, then apply the migrations.

   ```bash
   npx wrangler d1 create trellis-dispatcher
   npx wrangler d1 migrations apply trellis-dispatcher --remote
   ```

   A project whose `events` table already exists, from the Worker this core was extracted from, adds only the last column:

   ```sql
   ALTER TABLE events ADD COLUMN actor TEXT;
   ```

3. Set the variables of `wrangler.jsonc` (below) and the [secrets](#secrets), then `npx wrangler deploy`.

The Worker hands the dispatcher its `deps` on every call: the store (`new D1EventStore(env.DB)`), `fetch`, and the clock, and optionally `waitUntil: ctx.waitUntil.bind(ctx)`. Pass `fetch.bind(globalThis)`, as the template does: a hook that calls `ctx.deps.fetch(…)` calls it as a method of `deps`, and a Worker's unbound global `fetch` then throws "Illegal invocation". The core itself calls it with no `this`.

The root, `trellis-dispatcher`, exports every module. Each module also has its own subpath (`trellis-dispatcher/config`, `trellis-dispatcher/dispatcher`, and so on; see `exports` in `package.json`). `trellis-dispatcher/testing` holds the fakes for a suite and is not in the root.

## Configuration

`readConfig(input)` checks a `DispatcherConfigInput` and fills its defaults. It answers `{config}` or `{invalid}`, the paths of the keys that are missing, of the wrong shape, or unknown (a typo is refused by name). The keys, their types and their defaults are in [`src/config.ts`](src/config.ts): `DispatcherConfigInput`, `DispatcherConfig` and `DEFAULTS`.

The required keys:

- `repository`: `{owner, name}`, the one repository the Worker serves.
- `labels.run`: the label that starts a run (trellis's `autonomy.runLabel`).
- `labels.notReady`: the labels that say an issue is not ready; the hold of a plan with no `Gates:` line puts the first one.
- `routines.executor`: the class label to the routine it fires, such as `{S: 'executor-s', M: 'executor-m'}`.
- `targets(routine, actor, env)`: where a routine fires. `envTargets` reads them from the Worker's secrets (see [Secrets](#secrets)).

The template reads `repository`, `labels.run`, `labels.notReady`, `locale` and `timeZone` from the `vars` of `wrangler.jsonc`:

| Variable | Key |
|---|---|
| `REPOSITORY_OWNER`, `REPOSITORY_NAME` | `repository` |
| `RUN_LABEL` | `labels.run` |
| `NOT_READY_LABEL` | `labels.notReady` |
| `LOCALE` | `locale` (`en` or `es`) |
| `TIME_ZONE` | `timeZone` (IANA) |

`amendmentHeading` says which trusted comments amend a plan: the first line of the comment must match it. Without it, a heading of any level that opens with the amendment word of the locale (`## Amendment …`, `## Enmienda …`) does. A string is read with no flags, so it is case-sensitive; a RegExp keeps its own, and one with `g` or `y` is refused. A project whose older amendments open in bold gives, for example, `/^(?:#{1,6}[ \t]+|\*\*)Amendment\b/i`.

`noGates` says which words of a `Gates:` line name no gate, read as `amendmentHeading` is. Without it, the none words of the locale count (see [Holds](#holds)). A project whose own guard counts only `ninguno` gives `/^ninguno$/i`, so the core never fires a plan that guard holds.

`merge` lets the core pick a ready pull request for `hooks.merge` to merge: `{base, classes, checks}`, and optionally `claimedBy`, `workflow`, `label` and `candidates`. Without it, the core reads no pull request and merges nothing. See [Merging a ready pull request](#merging-a-ready-pull-request).

`quota` caps the fires of the routines of `routines.executor`: `{fires, windowHours}`, at most `fires` (whole, positive) in any `windowHours` (positive). Without it, there is no cap.

`chain` turns on the continuous mode: `{label, maxInFlight, startBy}`. `label` queues an issue, and must differ from the run label, the human label, every not-ready label and every class label. `maxInFlight` (default 1, whole and positive) is how many executor fires may be open when the chain starts one. `startBy` (`'label'` or `'fire'`, absent reads as `'label'`) is how the chain starts an issue: by putting the run label on, or by firing an issue that already carries it. Without `chain`, nothing is chained. See [The continuous mode and the quota](#the-continuous-mode-and-the-quota).

`timings` set the cadence of the scheduled passes:

- `cronMinutes` must match the cron of `wrangler.jsonc`. `readConfig` cannot see the cron, so nothing ties the two.
- `readConfig` refuses timings where every retry, plus one tick for its give-up alert, does not fit in `retryWindowHours`.
- `pendingAfterMinutes` is how long a claimed delivery stays pending before the sweep expires it. The store never expires one younger than `MIN_PENDING_AGE_MINUTES` (`src/time.ts`), so a lower value acts as that floor.

A project that runs trellis writes three of these values once, in `trellis.config`. `trellisPreset` turns them into input:

```ts
const preset = trellisPreset({
  'autonomy.runLabel': '…',   // trellis config get autonomy.runLabel
  'git.issueBranch': '…',     // trellis config get git.issueBranch
  'project.locale': 'en'      // trellis config get project.locale
});
const result = readConfig({...preset, repository, labels: {...preset.labels, notReady}, routines, targets: envTargets});
```

## Secrets

Every secret is a Worker secret, set with `npx wrangler secret put <NAME>`. The template names them and holds none. A local `wrangler dev` reads them from `.dev.vars`, which git ignores.

| Secret | What it is |
|---|---|
| `GITHUB_WEBHOOK_SECRET` | The secret of the GitHub webhook; `POST /github` checks its signature. |
| `GITHUB_TOKEN` | A fine-grained token to the one repository: issues read and write, pull requests read, metadata read, and, with `merge`, checks read (with `merge.workflow`, actions read instead). Without it, a run label is logged as `no github token` and nothing fires. |
| `FINISH_SECRET` | The bearer of `POST /runs/finish` and `POST /runs/waiting`. Every routine holds it. |
| `FIRE_URL_<ROUTINE>__<LOGIN>`, `FIRE_TOKEN_<ROUTINE>__<LOGIN>` | The fire URL and token of one person's routine. |
| `FIRE_URL_<ROUTINE>`, `FIRE_TOKEN_<ROUTINE>` | The routine's fire URL and token when the person who labelled has none of their own. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional. The bot and the chat the alerts go to, with `telegramFromEnv` (see [Alerts to Telegram](#alerts-to-telegram)). Without both, the template alerts to the Worker's log. |

`envTargets` upper-cases the routine and the login, and turns any character outside `A-Z0-9` into an underscore: routine `executor-s` of login `alice` is `FIRE_URL_EXECUTOR_S__ALICE`. A level counts only with both its URL and its token set. A fire token spends and signs as the person whose routine it fires.

## The GitHub webhook and the routes

In the repository's settings, add a webhook:

- Payload URL: `https://<your worker>/github`.
- Content type: `application/json`.
- Secret: the value of `GITHUB_WEBHOOK_SECRET`.
- Events: **Issues**, **Issue comments** and **Pull requests**.

The routes of the core, all `POST`:

| Route | Who calls it | Body | Answers |
|---|---|---|---|
| `/github` | GitHub | A delivery, signed. `ping` answers `pong`. An `issues` or `issue_comment` delivery the core does not act on goes to `hooks.issueEvent`, and an event other than the three above to `hooks.otherEvent`; without the hook, either is answered 204. | 401 on a bad signature, 400 on a delivery it cannot read, 502 when a fire is refused. |
| `/runs/finish` | A routine, at its end | `{issue?, ref?, routine, outcome, detail?, session_url?}`, one of `issue` or `ref`. `outcome` is one of `FINISH_OUTCOMES` (`src/dispatcher.ts`). | `recorded`, 401 without the bearer, 400 on a body out of shape. |
| `/runs/waiting` | A cloud session that waits for a person | `{issue?, branch?, type, message, session_url?}`, one of `issue` or `branch`. `type` is a key of `WAIT_KINDS` (`src/messages/index.ts`). | 200, 401, 400, or 502 when the alert fails. |

A route the core does not serve goes to `hooks.route`, or is answered 404.

## Routines

A run label on an issue with one class label fires that class's routine, `routines.executor[class]`. The text is `#<n>`, followed by what `hooks.fireSuffix` answers. The routine is the one `targets` answers for the person who put the label. When `targets` answers null, the fire is logged as `no target` and alerted. Nothing fires.

The fire is skipped, and the skip logged with its reason, when the issue is closed or assigned, carries a not-ready label or `labels.human`, has no class label or more than one, or its class has no routine.

The delivery is not the last word. Before it fires, the core reads the issue again and decides once more on what it reads: a delivery that arrives late, or one redelivered by hand, fires nothing on an issue since closed or assigned, and the class the issue carries now is the one fired. When the run label is no longer on it, the skip is logged as `<run label> taken off`, with `#<n>` in `detail` and no issue, so that it ends no dependency hold. A label taken off after that read and before the fire's row is written goes unnoticed.

A Worker cut off between the fire and its row leaves a run that goes on with no row. Its claim stays pending until the first cron tick past `timings.pendingAfterMinutes`, which is never less than `MIN_PENDING_AGE_MINUTES`, and then expires. No pass reconciles the run: nothing alerts that it never closed, and only its own report to `POST /runs/finish` reaches the log.

A fire closes when:

- the run label is taken off;
- a trusted author's comment opens with a stop mark (`marks.stop`, by default trellis's `<!-- trellis:stopped -->`);
- a pull request from the issue's branch (`pullRequest.issueBranch`) is opened, when `pullRequest.closeOn.opened` is set, or gets `pullRequest.closeOn.label`. The branch must be of the repository itself: a pull request from a fork closes nothing;
- the routine reports its end to `POST /runs/finish`.

With `pullRequest.closeDeclared`, a merged pull request closes the issues it declares (`Closes #<n>`), and never a pull request it names so. Leave it off where trellis's workflow already closes them. With `sessionComment`, the fire writes the session's link on the issue.

A refused fire is retried by the cron (see [The scheduled passes](#the-scheduled-passes)), with the routine of the same person.

## Holds

Before it fires, the core reads the issue and its comments once. When no trusted author (`trustedAssociations`: by default owner, member and collaborator) wrote the issue or an amendment of it, the run is skipped as `untrusted plan`, and nothing is written on GitHub. Otherwise it holds the run, takes the run label off, and comments why, when:

- a trusted `Depends on` line names an issue of the repository that is still open: `waiting for #<n>`;
- a trusted `Gates:` line names a gate: `hard gate: <gates>`;
- the plan has no `Gates:` line: the first not-ready label is put on, and `plan incomplete: 1 item, no Gates line` is logged.

Only text by a trusted author counts: a stop mark, a `Depends on` line or a `Gates:` line by anyone else is ignored. Every `Gates:` line of the body and of the trusted amendments counts, so the hold errs on the side of holding. A `Gates:` line names no gate when it says the none word, read as `trellis issue check` reads it: its reasons in parentheses dropped (`none (no migration)`), then its first sentence (`none. No migration.`), and then one name left, the none word (`none` in `en`; `ninguno`, `ninguna` or `nada` in `es`, a superset of trellis's `ninguno`). `noGates` narrows or replaces the none words: the one name left must match it; the reading of the reasons and the sentences stays. A list (`none, deploy`), an empty value, emphasis (`**none**`) and `none(reason)`, with no space, name a gate.

`hooks.brake` can skip a run before the thread is read, and is asked again when the read shows another class. `hooks.hold` can hold it after the core's holds, and makes its own writes.

When a held issue's dependencies all close, `start` decides what happens:

- `person` (the default): the core alerts that the issue is ready, and a person labels it again.
- `label`: the core puts the run label back itself, but for a class in `labels.humanOnlyClasses` (by default `L`), which it only alerts.

When the hold could not take the run label off (GitHub failed, other than with a 404), the label is still on the issue once its dependencies close. The core then takes it off itself, and goes on as above: it puts it back, or alerts. A write of that release that fails is alerted once a day per issue, and tried again on the next tick.

A person cancels a wait for a dependency, after which the core neither resumes nor alerts the issue:

- with a stop mark in a trusted author's comment, which always works;
- or by taking the run label off, while it is one the hold could not take off. The core judges this by its log and not by who sent the delivery, so it works when the token is the person's own.

Either is logged as `wait withdrawn` and alerted; when that row cannot be written, the alert says the wait still stands. Putting the run label again starts over: if it is still on the issue after a stop mark, take it off first, since the core does not. On an issue whose run is open, either one closes that run only; a stop mark written after it cancels the wait.

## The continuous mode and the quota

**The quota.** With `quota`, a run label is held right before its fire, after the core's holds, `hooks.hold` and the `targets` check, when the fires of the executor routines started within the last `windowHours` reach `fires`. It is logged `quota: <n> fires in <h> h`:

- without `chain`, the run label is taken off and a comment says to put it back once the window frees;
- with `chain`, the run label is swapped for `chain.label`, with no comment, so the chain starts it once the window frees; with `chain.startBy: 'fire'` the run label stays on and `chain.label` is put beside it, since that chain fires what carries both; but for a class of `labels.humanOnlyClasses`, which the chain never starts, it is taken off with the comment.

A retry of a refused fire counts once it fires, but is not checked: its first fire was. The count is `EventStore.countFires`. A store of your own without it cannot count, so every run label under a quota is skipped as `quota unreadable`, with no write on GitHub, alerted once a day; the chain then moves nothing, and alerts the same, once a day.

**The chain.** With `chain`, a person (or a routine of yours) queues an issue by putting `chain.label` on it, or your `hooks.chainQueue` answers the queue from your own store. When a run ends (its report on `POST /runs/finish`, a stop mark, the run label taken off, its pull request opened or labelled as `pullRequest.closeOn` says) and on every cron tick, the core advances the chain. A report whose fire a GitHub event already closed does not advance it again. Each advance:

1. With `startBy: 'label'`, it takes `chain.label` off any open issue that carries both it and the run label, as read now: a removal an earlier advance could not make. With `'fire'` an issue that carries both is the queue, and nothing is repaired.
2. It stops when `maxInFlight` executor fires are open. A fire `sweepUnclosed` already alerted as dead is not counted.
3. It stops when the quota is spent, or cannot be counted.
4. The queue: the entries of `hooks.chainQueue`, if given, in its order, then the core's search (an issue the hook already named is not tried twice), oldest first, of `chain.label`, leaving out the human label and the classes of `labels.humanOnlyClasses` (those wait for a person), and with `'label'` the issues that carry the run label, with `'fire'` those that do not. A hook that throws is logged and ends the advance: the search would start another queue.
5. The pick: each entry is read again, in order, and the first that may start is picked. It is an issue of no class only a person starts, still carrying `chain.label` when the search listed it (an entry of your hook need not). With `'label'` it does not carry the run label, and the run label would fire it: open, unassigned, no not-ready label, one class with an executor routine. With `'fire'` it carries the run label, the run label as read fires it, no executor fire of it is still open (a person may have labelled it meanwhile), and `hooks.brake`, asked with the issue as the start will fire it (without `chain.label`, and unassigned when its entry releases every assignee), lets it go: a refusal (or a brake that throws) passes it over before any write, its labels as they were. An entry that fails this stays where it is and does not block the ones behind it.
6. `hooks.chainBrake(issue, ctx, now)`, if given, on the picked issue, before any write: a reason starts nothing on this advance, logged to the console with no row; a brake that throws counts as a reason.
7. The start, under the claim `chain:<n>:<moment>`:
   - `'label'`: it puts the run label on, then takes `chain.label` off, so a failure between the two leaves both labels, which the next advance repairs. It logs `chained` under the ref `chain#<n>`, with no `issue`, so the row ends no wait for a dependency. A put that fails is logged `chain failed` and alerted once a day per issue; the issue stays queued. The run label's own delivery then fires the issue through the normal path: the brake, the read, the holds, the quota and `targets`. The label is put with the core's token, so the delivery's sender, and the routine `targets` picks, is that token's owner, as for `start: 'label'`.
   - `'fire'`: it takes `chain.label` off; it takes off the logins the entry names in `release` (see below) and reads the issue again; then it runs the run label's path on the issue as read, as a delivery would: the read, the holds, `hooks.hold`, `targets` (asked with no actor), the quota and the fire; `hooks.brake` is not asked again, since the pick asked it, but for the class the issue carries now when it changed since. A `chain.label` that the pick read and that is already gone when the start takes it off (another advance's start took the issue, or a person unqueued it) ends the start before any write, logged `chain taken` with no alert. Its row, `fire` or `skip`, carries the issue under the chain's claim. A release, a read or a removal of `chain.label` that fails is logged `chain failed` under the ref `chain#<n>`, alerted once a day per issue, and fires nothing. A failed removal of `chain.label` leaves the issue as it was; a failed release or read leaves it without `chain.label`, which only an entry of your queue can reach, and your queue lists it again. A quota hold inside the path puts `chain.label` back, so the issue stays queued; a hold of the core (a dependency, a gate, a plan) takes the run label off, as for a person's label; any other skip keeps the run label without `chain.label`. Either way the issue leaves the core's queue.

**Your own queue and brake.** `hooks.chainQueue(ctx, now)` answers the entries to try first as `ChainEntry[]`, `{issue, release?}`, from your own store and in your own order; the core's search of `chain.label` follows them, so an issue the quota queued is not lost. Null is the same as no entries. `release` names the logins of a run's claim, for a run a usage limit cut that left its issue assigned to the run's account with the run label on: with `startBy: 'fire'`, an issue whose every assignee is among them reads as unassigned, and the start takes them off (`GithubApi.removeAssignees`, the token's issues write) before it fires. An issue assigned to anyone else is passed over. `release` is not read with `'label'`: a cut run keeps the run label, so a resume needs `'fire'`. `hooks.chainBrake(issue, ctx, now)` pauses the chain on your own readings, such as a plan's usage or a spend ceiling. The core does not know that a run was cut, nor when a limit resets: your store records it (`hooks.onFinish`) and answers the entry when it is time.

What to know:

- The caps are soft by one per concurrent end. An issue the chain started is not counted in flight until its fire is logged, usually seconds; an end or a tick in that gap can start one more than `maxInFlight`, and two runs checking the quota at once can fire one past it. A refused fire holds no slot while the retry pass works on it.
- Every end frees its slot, an `error` or a `noop` included, so a routine that fails at once spends the queue as fast as the quota allows. A run that died holds its slot until `sweepUnclosed` alerts it, after `timings.unclosedAfterHours`.
- With `merge`, the slot frees when the run ends, not when its pull request merges: the next issue can start first.
- A chained issue a hold stops (a dependency, a gate, `hooks.hold`) loses its run label, and leaves the queue: `start: 'label'` resumes a dependency hold, a person the rest. One `hooks.brake` skips, whose plan no trusted author wrote, or whose routine has no target, keeps the run label and leaves the queue too, as a person's run label does today. A brake that skips for a passing reason can put `chain.label` back itself.
- A quota hold with `chain` whose removal of the run label fails is alerted as any hold write; the next advance then takes `chain.label` off, and a person takes the run label off.
- To stop the chain, take `chain.label` off the queue, or `chain` out of the configuration. A stop mark or a run label taken off ends its run, which starts the next queued issue.
- On a webhook or the finish route, an advance adds up to two searches and the reads of the hits to the answer, whatever `hooks.passes` says. With `'fire'` a start adds the reads of a run label's path there too: the thread, the holds' reads, the quota count, the fire, its session comment and the label removal. An advance that fails there is logged, and the answer stands.
- With `'fire'`, a run a person starts by its run label on an issue that carries `chain.label` takes `chain.label` off right before its fire, so the chain does not fire it again once that run ends. Two advances at once can still start one entry of your queue twice when its issue lacks `chain.label`: the chain label's removal is what tells them apart. A person who takes the run label off and puts it back while a chain start of that issue is in flight (seconds) can fire it twice too.
- An issue your queue keeps answering is tried on every advance, one row each, when a missing target or a skip leaves it startable: your queue reads the log to leave it out.
- A fire the chain starts has no actor, so `targets` picks the routine's own target, not a person's.
- A brake that answers a reason stops the chain with no row and no alert: your brake alerts it.

## The scheduled passes

`scheduled(env, deps, now)` runs one cron tick. `now` is the tick's moment (the template passes `controller.scheduledTime`). The core's passes run first, in this order:

1. `expireStalePending`: expires claims older than `timings.pendingAfterMinutes`, so that no hold or retry waits on a Worker that is gone.
2. `sweepUnclosed`: alerts once for each fire with no close after `timings.unclosedAfterHours`. `hooks.onUnclosed(fire, ctx)` is asked first; when it answers true, the hook has dealt with the fire and the core sends nothing.
3. `retryRejected`: fires each refused fire again, with the routine of the person who labelled the issue, while the issue still asks for it. After `timings.maxRetries` attempts, it gives up and alerts once.
   - While the same routine has a fire open on the same issue or ref, started within `timings.unclosedAfterHours`, the retry is withdrawn (`withdrawn`, `a fire of <routine> is open`): it never fires a routine twice on one subject. An older open fire is one `sweepUnclosed` treats as a run that died, and stops nothing; if your runs last longer, raise `timings.unclosedAfterHours`.
   - `hooks.retryMandate` decides first whether the mandate of a fire still stands; without it, or when it answers undefined, the core reads the issue again and withdraws the retry when the run label would not fire it now.
   - A refused retry asks `hooks.onFireRefused` and `hooks.deferRefused`, as a first fire does. A detail of `onFireRefused` logs the retry `retried` and ends it, unalerted. `deferRefused` answering true logs the retry `deferred`, unalerted, and spends no attempt; a first fire it defers stays `rejected`, since that is the outcome the pass lists. A deferred fire is retried on every tick, one row each, and a fire deferred at least once is given up, alerted once, on the last tick of `timings.retryWindowHours` if `maxRetries` has not come first. The store keeps listing such a fire for one more window, so a tick that finds it past its own (the last one was missed) gives it up instead of letting it drop. A fire whose ticks are all missed for that second window too (the cron down for a whole window) leaves the list unalerted.
4. `retryDeclaredCloses`: closes again each issue that a merged pull request declares and that failed to close.
5. `labelUnblocked`: unblocks the issues the core held for a dependency, as `start` says, and releases a run label a hold could not take off (see [Holds](#holds)).
6. `advanceChain`, only with `chain`: starts the next queued issue (see [The continuous mode and the quota](#the-continuous-mode-and-the-quota)).
7. `mergeReady`, only with `merge`: hands one ready pull request to `hooks.merge` (see [Merging a ready pull request](#merging-a-ready-pull-request)).

Then come `hooks.passes`, in the order they are registered. `advanceChain` and `mergeReady`, named among them as strings (`passes: [mine, 'mergeReady']`), run there instead of at their own place, so your heavier passes can come first; a name of a pass the configuration does not run is passed over, and `createDispatcher` throws on another name, or one given twice. A pass that throws is logged, and the next pass runs. A token GitHub refuses is alerted at most once a day.

## Hooks

`createDispatcher(config, {hooks, notifier})` takes the hooks, every one optional (`DispatcherHooks` in `src/dispatcher.ts`). Each hook receives the `Ctx`: the config, the env, the deps, the GitHub client (null without a token), the notifier and the messages. With `deps.waitUntil`, the context of a GitHub delivery also carries `alerts`, the notifier the core's own alerts go through after the answer; `notifier` stays the real one.

| Hook | When |
|---|---|
| `route` | A route the core does not serve. |
| `otherEvent` | A GitHub event the core does not read. |
| `issueEvent` | An `issues` or `issue_comment` delivery the core did not claim. See [Your own GitHub events](#your-own-github-events). |
| `brake` | A run label, before the thread is read, and again after it when the issue then carries another class: a reason skips it. |
| `hold` | A run label, after the core's holds: a reason holds it. |
| `onNotReady` | A run label skipped because the issue carries a `labels.notReady` label, after its skip is logged, with that label. The core sends no alert of its own. |
| `fireSuffix` | The text after `#<n>` in a fire. |
| `onFireRefused` | A refused fire, first or retried: a detail takes it over, logged as `retried`. |
| `deferRefused` | Whether a refused fire waits for the retry pass without an alert; a deferred retry spends no attempt. |
| `retryMandate` | A refused fire the retry pass is about to send: undefined leaves it to the core's reading against the run label, null fires it with no read, a reason withdraws it. |
| `onUnclosed` | A fire with no close past `timings.unclosedAfterHours`: true takes it over. |
| `onPullRequest` | A pull request delivery `parsePullRequestState` reads, after the core, with its state and the delivery. |
| `onLabelClose` | A pull request labelled `closeOn.label` that closes a fire, with that fire, before the finish alert: a text ends the alert. |
| `onFinish` | A routine's report, after the core logged it. |
| `mergeVeto` | A pull request the rule of the merge accepts, before `merge`: a reason leaves it to a person. |
| `merge` | The merge of the pull request the core picked, with your own token: `{ok: true}`, or `{ok: false, reason, next?}`. Required with `merge` in the configuration. |
| `chainQueue` | Each advance of the chain, once a slot is free and the quota allows: the entries to try first, as `{issue, release?}[]`, before the core's search. See [The continuous mode and the quota](#the-continuous-mode-and-the-quota). |
| `chainBrake` | Each start of the chain, once an issue is picked and before any write: a reason starts nothing on that advance. |
| `passes` | The consumer's own passes of a cron tick, `{name, run(ctx, now)}`, and the names `'advanceChain'` and `'mergeReady'` to place those core passes among them. |

The notifier is where alerts go: `{send(message)}`, answering `{ok, error?}`. It never throws. The default, `consoleNotifier`, writes to the Worker's log; `telegramFromEnv` sends to a Telegram chat (see [Alerts to Telegram](#alerts-to-telegram)). Every alert and comment text is in `src/messages/`, in `en` and `es`.

## Alerts to Telegram

`trellis-dispatcher/telegram` sends each alert to a Telegram chat, through the bot API's `sendMessage`: plain text, no parse mode, link previews off.

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`); it answers the bot token.
2. Write to the bot from the chat that will get the alerts (or add it to a group), then read the chat id in `https://api.telegram.org/bot<token>/getUpdates`, as `message.chat.id`.
3. Set both as Worker secrets: `npx wrangler secret put TELEGRAM_BOT_TOKEN` and `npx wrangler secret put TELEGRAM_CHAT_ID`.

Pass the notifier where the dispatcher is built, with the fetch of the deps, as the template does:

```ts
const deps = {store: new D1EventStore(env.DB), fetch: fetch.bind(globalThis), now: () => new Date()};
const dispatcher = createDispatcher(config, {notifier: telegramFromEnv(env, deps.fetch)});
```

`telegramFromEnv` answers `consoleNotifier` when neither secret is set, so a Worker without a chat logs its alerts. With one set and not the other, every alert fails as `telegram not configured`, so the mistake shows. `telegramNotifier({token, chatId, fetch})` takes the values directly.

A text over Telegram's 4096 characters is cut, ending with `…`. Each send waits at most `TELEGRAM_TIMEOUT_MS` (5 s). A send that fails is not retried, and the bot token is replaced by `***` in what is kept.

Where the failure shows depends on `deps.waitUntil`, the Worker's `ctx.waitUntil` bound (`ctx.waitUntil.bind(ctx)`; the template passes it from `fetch`):

- With it, the alerts of a GitHub delivery (`/github`) go after the answer, one after another in the order the core sent them, kept alive by `waitUntil` (Cloudflare gives it up to 30 s). A Telegram that hangs no longer holds the answer for each alert, so the delivery's claim completes and its row is written. A send that fails is only logged (`alert failed: telegram <status> <description>`): the row of a webhook decision no longer keeps it in its detail, since the row is written before the send ends. The alerts of one request go one after another, each at most 5 s with Telegram, so about six alerts that all hang fit in those 30 s; an alert still in flight when the runtime ends the request's background work is lost. These are still awaited, each up to 5 s, because what they send is the result of a row or of the caller, and none of them is ordered with the core's deferred alerts: a hook's own `ctx.notifier.send` (it answers what the transport answered), the alert of a dependency-hold write that failed, and any alert sent once under a claim (the quota unreadable, the refused token, a failed chain label, a failed release, the merge lookups full), whose row keeps `alert failed: …`. A hook that sends two alerts while Telegram hangs can still hold the answer past 10 s.
- Without it (a test, another runtime), every alert is awaited and the row keeps `alert failed: …` in its detail, as in 0.6.0. A delivery that sends two alerts or more while Telegram hangs can then outlast GitHub's 10 s: GitHub marks it failed, the Worker may stop partway, the claim stays pending until the sweep expires it, and a redelivery is answered as a duplicate.
- The cron passes and the `/runs/finish` and `/runs/waiting` routes always await their alerts: a cron has no 10 s bound, and `/runs/waiting` answers 502 when its alert fails.

The token and the chat id are trimmed, so a secret put with a trailing newline still works.

## Your own GitHub events

A Worker that handles GitHub events of its own hands them to `createDispatcher` through four hooks. Each but `otherEvent` receives the delivery as `GithubDelivery`: `{event, id, payload}`, the `X-GitHub-Event`, the `X-GitHub-Delivery` and the parsed body. The parsers of `src/github/webhook.ts` (`parseLabeled`, `parseUnlabeled`, `parseIssueComment`, `parsePullRequestState`, `parsePullRequestLabeled`) read the shapes the core reads.

- `issueEvent(delivery, ctx)`: an `issues` or `issue_comment` delivery the core answered without claiming it. For example: another label than the run label, an issue opened, edited or closed, the run label taken off with no fire to close and no wait to withdraw, a comment created that is no stop mark, a comment edited or deleted, a stop mark by an author whose association `trustedAssociations` does not name, and a stop mark with no fire to close and no wait to withdraw. Read the payload, not the list, to know what it is. Its response is the answer, and null answers 204. It is called after the core. A delivery the core claims while handling it, or finds claimed then, never reaches it; one whose id the core claimed on an earlier delivery can, so your own claim decides (below).
- `onPullRequest(state, ctx, delivery)`: a pull request delivery that wrote or ended one (`opened`, `reopened`, `edited`, `closed`), the ones `parsePullRequestState` reads, redeliveries included, after the core. No hook sees the other `pull_request` actions.
- `onLabelClose(fire, labeled, ctx, delivery)`: a `pull_request` `labeled` delivery of `pullRequest.closeOn.label` that closes a fire, called with the fire it closes (its issue, routine and session) after the core claimed the delivery and before it sends the finish alert. A text it answers ends that alert, for example sections of the pull request body, which `delivery.payload` carries; it can write to GitHub itself, for example the session line as a comment on the pull request. It is not called when the core closes nothing (another label, a fork's branch, no open fire, a redelivery) nor for the other closes. One that throws is logged, and the alert goes without its text.
- `otherEvent(event, payload, ctx)`: an event the core does not read.

The claim keeps one delivery from being decided twice, by the core or by your hook:

- In `issueEvent`, claim `delivery.id` with `ctx.deps.store.claim` before you write, act only when it answers true, and write your row with `ctx.deps.store.complete`. The core can own the id from an earlier delivery of the same event, such as a stop mark redelivered once its fire closed, and then your claim answers false.
- In `onPullRequest` and `onLabelClose`, never claim `delivery.id`: the core claims it whenever it closes a fire or declared issues. Claim `` `${HOOK_DELIVERY_PREFIX}${delivery.id}` `` instead. The core never claims a key with that prefix.

A row your hook writes is a row of the log, and the core's passes read it by its fields, not by who wrote it. A `skip` with an `issue` ends a wait for a dependency, as any later row of that issue does. A `fire` that is `rejected` is retried. Complete every claim you take: a claim left pending is expired by the first tick past `timings.pendingAfterMinutes` (never less than `MIN_PENDING_AGE_MINUTES`), as if its Worker had died, and is never taken again.

```ts
const dispatcher = createDispatcher(config, {hooks: {
  async issueEvent(delivery, ctx) {
    const labeled = parseLabeled(delivery.payload, ctx.config.labels.classes);
    if(labeled?.label !== 'plan') return null;
    if(!await ctx.deps.store.claim(delivery.id)) return new Response('duplicate delivery');
    // … fire the planning routine, which reports its end to /runs/finish as the core's do …
    await ctx.deps.store.complete(delivery.id, {kind: 'fire', issue: labeled.issue, routine: 'plan', outcome: OUTCOME_FIRED});
    return new Response('planned');
  },
  async onPullRequest(state, ctx, delivery) {
    const key = `${HOOK_DELIVERY_PREFIX}${delivery.id}`;
    if(state.state !== 'merged' || !await ctx.deps.store.claim(key)) return;
    // … continue your pass from the merge, reading delivery.payload …
    await ctx.deps.store.complete(key, {kind: 'skip', outcome: 'continued', detail: `pr #${state.pull}`});
  }
}});
```

### Your own reads and calls

Two rules of the core are exported, so your own reads of `events` and your own calls to GitHub apply them as the core does:

- The ordering of the log: a row is later than another by `created_at`, then by `id` within the same millisecond. In SQL, `laterThanSql('l', 'r')` is the condition that the row aliased `l` comes after the row aliased `r`. In TypeScript, `byEventOrder(a, b)` compares two `EventOrderKey`s (`{id, createdAt}`), oldest first, and `eventOrderOf(row)` reads a row of `events` as one.
- The reading of a refused token: `refusesToken(response, text)` is true for a 401, and for a 403 that is not a rate limit, an archived repository or a locked issue. It is what sets `invalidCredential` on the core's own calls.

## Merging a ready pull request

The core can pick a pull request that is ready to merge, by a fixed rule, and hand it to your `hooks.merge`. The core's GitHub clients have no call that merges, so the merge is always your own call, with a token of your own.

```ts
const result = readConfig({
  // …
  merge: {base: 'main', classes: {S: true, M: /^Verdict: satisfied$/m}, checks: ['test']}
});
const dispatcher = createDispatcher(result.config, {hooks: {
  async merge(candidate, ctx) {
    // Your own call, pinned to the head the core read.
    const response = await ctx.deps.fetch(`https://api.github.com/repos/owner/repo/pulls/${candidate.pull.number}/merge`, {
      method: 'PUT',
      headers: {Authorization: `Bearer ${String(ctx.env.MERGE_TOKEN)}`, Accept: 'application/vnd.github+json', 'User-Agent': 'my-worker'},
      body: JSON.stringify({sha: candidate.pull.headSha, merge_method: 'squash'})
    });
    return response.ok ? {ok: true} : {ok: false, reason: `${response.status} ${(await response.text()).slice(0, 200)}`};
  }
}});
```

The keys of `merge`:

- `base`: the only base branch merged into.
- `classes`: the classes whose pull requests may be merged. Each maps to `true`, or to a mark the pull request body must match: a RegExp, or its source, read as `amendmentHeading` is. A class of `labels.humanOnlyClasses` is refused.
- `checks`: the check runs that must be on the head and successful, or, with `workflow`, the jobs of its run. Never empty, so a check not created yet is never read as green.
- `claimedBy` (optional): the logins whose assignment is a run's claim, such as the account your executor assigns an issue to before it starts. An issue whose every assignee is among them, compared without case, reads as unassigned. Without it, any assignee refuses the issue.
- `workflow` (optional): the name of a workflow. With it, the checks are read through the Actions API instead of check runs: the runs of the head named `workflow`, whatever their event, and among them the latest (by creation, then id), passing over one concluded `cancelled` (a concurrency group) or `skipped` (an event whose jobs did not apply) while another remains; then that run's jobs, each read as a check run of its name. A run that goes on reads as pending, unless a job already failed: a job that waits on another may be listed late, so only a completed run is green. It asks the token for actions read instead of checks read, and two reads a head instead of one.
- `label` (optional): a label the pull request must carry, checked before any read, so older pull requests of other work take no look-up and no read. Without it, no label is needed.
- `candidates` (optional): how many pull requests one tick reads whole at most, whole, positive and at most `MERGE_LOOKUPS` (20). Without it, `MERGE_CANDIDATES` (5).

`readConfig` refuses a malformed key by its path, and `createDispatcher` throws when `merge` is given without `hooks.merge`.

On each tick, the pass `mergeReady` lists the open pull requests into `base`, oldest first, one page of a hundred: `label` filters within that page, so a labelled pull request behind a hundred older open ones is not listed. It reads at most `candidates` of them, and passes over a head it already tried before any read, but one `hooks.merge` asked to retry. A pull request is merged when, in this order:

1. it is not a draft, carries `label` when there is one, carries neither `labels.human` nor a `labels.notReady` label, and its branch is of the repository and names an issue (`pullRequest.issueBranch`); its body declares it closes no other issue;
2. every check run of its head completed with `success`, `neutral` or `skipped`, and each name of `checks` is among them as `success`; with `workflow`, the same of the jobs of the run it picks;
3. its issue is an open issue, unassigned or assigned only to logins of `claimedBy`, with exactly one class, a class of `classes`, neither `labels.human` nor a `labels.notReady` label, no trusted stop mark among its comments, and no wait for a dependency;
4. the plan has a trusted `Gates:` line, and every such line of the plan and its amendments names no gate, as [Holds](#holds) reads them;
5. its body matches the mark of its class, if the class has one;
6. `hooks.mergeVeto`, if given, answers null. A reason leaves it to a person with no row, and the next tick reads it again. A veto that throws is logged and counts as a veto.

The first that passes is claimed as `merge:<pull>:<head sha>` and handed to `hooks.merge` as a `MergeCandidate` (`pull`, `thread`, `checks`, `issueClass`), and the pass ends: one merge per tick, since a merge puts every other pull request behind its base. What `hooks.merge` answers is logged as a `skip` with ref `pr#<pull>`: `auto-merged` and `merge failed` (with the reason) are alerted, `merge waiting` and `merge deferred` are not (see `next` below). A hook that throws is a `merge failed`. The row carries no `issue`, so it ends no wait for a dependency. What follows a merge (closing its issue, `closeDeclared`, your `onPullRequest`) comes from GitHub's own delivery, as for a merge by a person.

Each head is tried once. A refusal is alerted and not tried again on that head; a push makes a new head. A refusal can say what follows with `next`:

- `{ok: false, reason, next: 'wait'}`: the hook took a step short of a merge that is no failure, such as updating a branch behind its base, whose new head is a new attempt. It is logged `merge waiting` with the reason, not alerted, and the head is spent.
- `{ok: false, reason, next: 'retry'}`: a failure on the way, such as no answer or a 5xx. It is logged `merge deferred`, not alerted, and the same head is handed to the hook again on the next tick, claimed again through `EventStore.reclaim`. A store of your own without `reclaim` alerts it and logs it `merge failed`, as without `next`. There is no cap: a head that keeps answering `retry` is tried on every tick, one row each, and holds the pull requests behind it, so a hook that judges the failure lasting answers without `next`.

`next` on an `ok: true` answer is ignored. A base that asks for an up-to-date branch fails the merge of a pull request left behind by an earlier one: `hooks.merge` updates the branch itself and answers `next: 'wait'`, or a person does.

`then` is the deprecated alias of `next`, with the same values and the same reading. A key named `then` makes the answer a thenable, which `unicorn/no-thenable` refuses, so a consumer whose lint keeps that rule writes `next`. An answer that carries both reads `next`, even when they differ (`{next: 'retry', then: 'wait'}` is a retry), and even when `next` is not `wait` or `retry`: that refusal is alerted, and `then` is not consulted. `next: undefined` leaves `then` to be read. `mergeNext(result)` of `trellis-dispatcher/merge` is that one reading. `then` goes in a later major release.

```ts
async merge(candidate, ctx) {
  const api = (path: string, init: RequestInit = {}) => ctx.deps.fetch(`https://api.github.com/repos/owner/repo${path}`, {
    ...init,
    headers: {Authorization: `Bearer ${String(ctx.env.MERGE_TOKEN)}`, Accept: 'application/vnd.github+json', 'User-Agent': 'my-worker'}
  });
  const {number, headSha} = candidate.pull;
  const compared = await api(`/compare/main...${headSha}`);
  if(!compared.ok) return {ok: false, reason: `compare ${compared.status}`, next: compared.status >= 500 ? 'retry' : undefined};
  const {behind_by: behind} = await compared.json() as {behind_by: number;};
  const response = behind > 0
    ? await api(`/pulls/${number}/update-branch`, {method: 'PUT', body: JSON.stringify({expected_head_sha: headSha})})
    : await api(`/pulls/${number}/merge`, {method: 'PUT', body: JSON.stringify({sha: headSha, merge_method: 'merge'})});
  if(response.status >= 500) return {ok: false, reason: `${response.status}`, next: 'retry'};
  if(!response.ok) return {ok: false, reason: `${response.status} ${(await response.text()).slice(0, 200)}`};
  return behind > 0 ? {ok: false, reason: `branch updated, ${behind} behind`, next: 'wait'} : {ok: true};
}
```

Its limits:

- Old pull requests that stay ineligible, or that a veto stops, take the reads of every tick, and keep a newer one waiting while there are `candidates` of them; `label` keeps those of other work out. Heads already tried cost a query of the log each, `MERGE_LOOKUPS` (20) at most a tick: when they fill it and pull requests after them stay unread, tried or not, a person is alerted once a day to close them or push to them.
- A stop mark leaves the issue's pull requests to a person for good, a later run's included.
- Only check runs, or with `workflow` one workflow's jobs, are read. A project whose CI reports only commit statuses merges nothing: its checks read as `missing`. A commit status, or a check of another workflow or app, that the base requires is enforced by GitHub's branch protection when `hooks.merge` merges, not by the core.
- With `workflow`, the runs of a head are read one page of a hundred: past that, the run may be unread, and the checks read `missing` or `pending`, never `success`. A green run of another event of the same workflow on the same head counts. A reads client of your own (`deps.pulls`) without `workflowRuns` and `workflowJobs` reads them as `missing`, and logs it.
- With `workflow`, a run is green only once completed. A run that never completes (a job waiting on an environment's approval, a run queued for good) reads as `pending` on every tick, unalerted, and takes one of the `candidates` reads while it stays open: a workflow the merge reads keeps its gated jobs elsewhere, or `label` leaves its pull requests out.
- A required check counts by its name, whatever app created it, and the mark of a class is matched against the body the run wrote. A project that wants a check bound to its app, or a mark a person or a reviewer wrote, says so in `hooks.mergeVeto`.
- A token without checks read (with `workflow`, actions read) is refused, and alerted once a day as any refused token.
- A head claimed again for a retry is pending until the hook answers; a Worker that dies in between leaves it to `expireStalePending`, and that head is not tried again, as any claim.

## Dropping your own retry pass

A consumer that kept a retry pass of its own in 0.2.0, or answered `rejectedFires` with an empty list so the core's pass did nothing, moves to the core's pass:

1. Give `hooks.retryMandate` for the routines it fires from its own hooks. Answer undefined for the routines of `routines.executor`, so the core reads the run label for them, and for the rest answer null when the mandate stands or a reason when it is gone (for example, its own label taken off).

   ```ts
   async retryMandate(fire, ctx) {
     if(Object.values(ctx.config.routines.executor).includes(fire.routine)) return undefined;
     if(fire.issue === undefined || !ctx.github) return null;
     const read = await ctx.github.issue(fire.issue);
     if(!read.ok || !read.data) return null;
     return read.data.labels.includes('plan') ? null : 'plan taken off';
   }
   ```

2. Keep `onFireRefused` and `deferRefused`: the core now asks them on a retry too, and a deferred retry spends no attempt.
3. Drop its own check for an open fire: the core withdraws a retry while the same routine has a fire open on the same subject.
4. Stop overriding `rejectedFires`, and remove its own pass from `hooks.passes`.

A fire its hooks log as `rejected`, with a delivery id and a `fireText`, is retried like the core's own.

## The log

One D1 table, `events` (`migrations/0001_events.sql`), holds one row per fire, skip or finish, and per delivery claimed. A delivery is claimed before it is decided, so a redelivery never fires twice. The outcomes the core writes, as `src/index.ts` exports them:

<!-- outcomes -->
| Constant | Value |
|---|---|
| `OUTCOME_PENDING` | `pending` |
| `OUTCOME_FIRED` | `fired` |
| `OUTCOME_REJECTED` | `rejected` |
| `OUTCOME_RETRIED` | `retried` |
| `OUTCOME_DEFERRED` | `deferred` |
| `OUTCOME_EXPIRED` | `expired` |
| `OUTCOME_CLOSE_FAILED` | `close failed` |
| `OUTCOME_RELEASING` | `releasing` |
| `OUTCOME_RELEASE_FAILED` | `release failed` |
| `OUTCOME_UNTRUSTED` | `untrusted plan` |
| `OUTCOME_NO_TOKEN` | `no github token` |
| `OUTCOME_NO_TARGET` | `no target` |
| `OUTCOME_MERGED` | `merged` |
| `OUTCOME_AUTO_MERGED` | `auto-merged` |
| `OUTCOME_MERGE_FAILED` | `merge failed` |
| `OUTCOME_MERGE_WAITING` | `merge waiting` |
| `OUTCOME_MERGE_DEFERRED` | `merge deferred` |
| `OUTCOME_UNBLOCKED` | `unblocked` |
| `OUTCOME_UNBLOCK_FAILED` | `unblock failed` |
| `OUTCOME_WITHDRAWN` | `withdrawn` |
| `OUTCOME_WAIT_WITHDRAWN` | `wait withdrawn` |
| `OUTCOME_WAIT_ENDED` | `wait ended` |
| `OUTCOME_ALERTED` | `alerted` |
| `HOLD_WAITING` | `waiting for ` |
| `HOLD_GATE` | `hard gate: ` |
| `HOLD_PLAN` | `plan incomplete: ` |
| `HOLD_NO_GATES_LINE` | `, no Gates line` |
| `HOLD_NO_GATES` | `plan incomplete: 1 item, no Gates line` |
| `HOLD_QUOTA` | `quota: ` |
| `OUTCOME_QUOTA_UNREADABLE` | `quota unreadable` |
| `OUTCOME_CHAINED` | `chained` |
| `OUTCOME_CHAIN_FAILED` | `chain failed` |
| `OUTCOME_CHAIN_TAKEN` | `chain taken` |
<!-- /outcomes -->

`HOLD_WAITING`, `HOLD_GATE`, `HOLD_PLAN` and `HOLD_QUOTA` are prefixes: the rest of the outcome names the dependencies, the gates, what the plan lacks, or the quota. `HOLD_NO_GATES_LINE` only ever ends an outcome, and `HOLD_NO_GATES` is a whole one. A skip for another reason, such as a class with no routine, logs that reason as its outcome. A finish logs the outcome its routine reported.

## Testing

`trellis-dispatcher/testing` exports what a consumer's suite needs: `MemoryEventStore`, `FakeGithub` (a `GithubClient` that records each call), `githubIssue`, `recordingFetch` (a `fetch` that answers from fixtures and records each request), and `signedWebhook` (a delivery signed with a secret). Pass them as `deps` to `fetch` and `scheduled`:

```ts
const dispatcher = createDispatcher(config);
const request = await signedWebhook({secret: 'webhook-secret', event: 'issues', delivery: 'd-1', payload});
const response = await dispatcher.fetch(request, {GITHUB_WEBHOOK_SECRET: 'webhook-secret'}, {
  store: new MemoryEventStore(),
  fetch: recordingFetch(),
  now: () => new Date(),
  github: new FakeGithub({issues: {12: {body: plan, authorAssociation: 'OWNER', labels: ['autonomy-run', 'M']}}})
});
```

## What the core never does

The core never merges by itself. It holds no merge token. Its GitHub clients have no call that merges, updates a branch, writes a variable, or talks GraphQL, so it cannot do any of those by construction. A suite drives every delivery, route and pass through the real clients and asserts that no request reached `/merge` or `/graphql`. With `merge` in the configuration, the core picks a pull request and your `hooks.merge` merges it, with your own token.

It never starts an issue nobody labelled. It puts the run label itself only on an issue it held for a dependency, when `start` is `label`, and, with `chain`, on an issue queued with `chain.label` by a person, by a routine of yours or by your `hooks.chainQueue`. Neither puts it on an issue of a class in `labels.humanOnlyClasses`, nor on one that carries the human label. With `chain.startBy: 'fire'` it fires, at the chain's moment, an issue a person or your brake left with the run label on, and puts no run label. The only assignees it takes off an issue are the logins your `hooks.chainQueue` names in `release`.

It writes no comment about the state of a run beyond its holds and, with `sessionComment`, the session's link.

## Releases

Install a release by its tag. No release adds a migration unless its notes name one.

### 0.8.0

No new migration.

- `chain.startBy: 'fire'`: the chain fires a queued issue that already carries the run label, through the run label's path, with no label put. Its queue is `chain.label` plus the run label; a quota hold keeps the run label and puts `chain.label` on.
- `hooks.chainQueue`: the chain's queue from your own store, as `ChainEntry[]` (`{issue, release?}`); `release` names the logins a `'fire'` start takes off a cut run's issue.
- `hooks.chainBrake`: asked before each start of the chain; a reason starts nothing.
- `GithubApi.removeAssignees`; `GithubClient` takes it as optional.
- The `chainStartFailed` message, in `en` and `es`.
- `holdRun` takes `{keepRun}`.

What a 0.7.0 consumer changes: nothing; without `chain.startBy` and the two hooks the chain does what 0.7.0 did. A fake `GithubClient` of its own still compiles; a queue that releases logins needs `removeAssignees` on its client.

### 0.7.0

No new migration.

- `merge.claimedBy`: the logins whose assignment is a run's claim; an issue assigned only to them can be merged.
- `merge.workflow`: the checks read as the jobs of one workflow's run on the head, through the Actions API, a run cancelled by concurrency or skipped by another event passed over. The token needs actions read for it.
- `merge.label`: a label the pull request must carry, checked before any read.
- `merge.candidates`: how many pull requests one tick reads, up to `MERGE_LOOKUPS`.
- `hooks.merge` may answer `next: 'wait'` (`merge waiting`, unalerted, the head spent) or `next: 'retry'` (`merge deferred`, unalerted, the head tried again on the next tick), with `OUTCOME_MERGE_WAITING` and `OUTCOME_MERGE_DEFERRED`.
- `EventStore.reclaim`, optional, claims a `merge deferred` head again.
- `GithubPulls.workflowRuns` and `workflowJobs`, two reads; `PullsClient` takes them as optional.
- `hooks.passes` may name `'advanceChain'` and `'mergeReady'` to place them among your own passes (`MovablePass`).

What a 0.6.1 consumer changes: nothing; every new key and answer is optional, and without them the core does what 0.6.1 did. A store of its own adds `reclaim` to retry a head; without it a `retry` is alerted as a failure. Code that reads the elements of `hooks.passes` back narrows them, since they may now be names.

### 0.6.1

No new migration.

- With `deps.waitUntil`, the alerts of a GitHub delivery are sent after the answer, in order, so a hung notifier cannot keep the delivery past GitHub's 10 s (see [Alerts to Telegram](#alerts-to-telegram)). The row of a decision whose alert goes after the answer no longer keeps `alert failed: …` in its detail: the failure is logged. The alerts listed there as awaited keep it.

What a 0.6.0 consumer changes: the template passes `waitUntil` already. A Worker of its own adds `waitUntil: ctx.waitUntil.bind(ctx)` to the deps of its `fetch` handler, or keeps awaiting its alerts without it.

### 0.6.0

No new migration.

- `telegramNotifier` and `telegramFromEnv`, in `trellis-dispatcher/telegram`, send the alerts to a Telegram chat (see [Alerts to Telegram](#alerts-to-telegram)). The template passes `telegramFromEnv` as its notifier.

What a 0.5.0 consumer changes: nothing. A Worker built from the template alerts to its log until it sets both Telegram secrets.

### 0.5.0

No new migration.

- `quota` caps the executor fires per window, and `chain` starts the next queued issue when a run ends (see [The continuous mode and the quota](#the-continuous-mode-and-the-quota)). The pass `advanceChain` runs with `chain`, after `labelUnblocked`.
- `EventStore.countFires`, optional, counts the started fires of some routines since a moment. `D1EventStore` and `MemoryEventStore` implement it.
- `holdRun` writes a hold (the run label off, labels on, an optional comment), exported from `trellis-dispatcher/holds`.
- `FakeGithub` answers a search from its issues with `searchByQuery`.
- `HOLD_QUOTA` (`quota: `), `OUTCOME_QUOTA_UNREADABLE` (`quota unreadable`), `OUTCOME_CHAINED` (`chained`) and `OUTCOME_CHAIN_FAILED` (`chain failed`).

What a 0.4.0 consumer changes:

- Nothing, without `quota` or `chain` in its configuration: no search is made and no new row is written.
- An `EventStore` of its own still compiles; to use `quota` it adds `countFires`, or every run label under the quota is skipped.
- A `Messages` or `Words` object built by hand, rather than by `messages(config)`, adds `quotaHold`, `quotaUnreadable` and `chainFailed`.

### 0.4.0

No new migration.

- `merge` in the configuration, with `hooks.merge` and `hooks.mergeVeto`, lets the core pick a ready pull request and your hook merge it (see [Merging a ready pull request](#merging-a-ready-pull-request)).
- `GithubPulls` reads the open pull requests of a base and the check runs of a head; `Deps.pulls` replaces it in a suite. `FakeGithub` answers both.
- `namedGates` answers the gates a trusted plan names, as the holds read them.
- `OUTCOME_AUTO_MERGED` (`auto-merged`) and `OUTCOME_MERGE_FAILED` (`merge failed`).

What a 0.3.0 consumer changes:

- Nothing, without `merge` in its configuration: no pull request is read and no new row is written.
- A `Messages` or `Words` object built by hand, rather than by `messages(config)`, adds `autoMerged`, `mergeFailed` and `mergeLookupsFull`, and the words `autoMerged`, `mergeFailed`, `mergeLookupsFull`, `delivers` and `mergeByHand`.

### 0.3.0

No new migration.

- `hooks.retryMandate` decides whether the mandate of a refused fire still stands before the core reads the issue against the run label (see [Dropping your own retry pass](#dropping-your-own-retry-pass)).
- `hooks.onLabelClose` is called when a pull request labelled `closeOn.label` closes a fire, and its text ends the finish alert.
- `hooks.onNotReady` is called when a run label is skipped for a not-ready label.
- `amendmentHeading` sets which trusted comments amend a plan, and `noGates` which words of a `Gates:` line name no gate.
- `OUTCOME_DEFERRED` (`deferred`) is the outcome of a retry `deferRefused` holds.

What changes for a 0.2.0 consumer that gives none of the new hooks and options:

- A retry is withdrawn while the same routine has a fire open on the same issue or ref, started within `timings.unclosedAfterHours`, where 0.2.0 fired it again.
- A consumer that gives `onFireRefused` or `deferRefused` has them asked on a retry too: a detail ends the retry as `retried`, and a deferred retry spends no attempt.
- A plan whose `Gates:` line gives a reason or a sentence after the none word (`none (no migration)`, `none. No migration.`) fires where 0.2.0 held it, as `trellis issue check` reads it.
- An `EventStore` of its own still compiles. To get the deferral bound it answers `deferred` and `createdAt` in `rejectedFires` (`rejectedOf(row, retries, deferred)` reads both) and lists a fire with a deferred retry back to `deferredCutoff`, its second argument, and to get the age bound of the open-fire check it reads `startedSince` in `fireStatus`.

### 0.2.0

No new migration.

- `hooks.issueEvent` sees the `issues` and `issue_comment` deliveries the core does not claim (see [Your own GitHub events](#your-own-github-events)).
- `hooks.onPullRequest` receives the delivery, with its payload and id, as a third argument.
- The ordering of the log is exported: `laterThanSql`, `byEventOrder`, `eventOrderOf` and `EventOrderKey`.
- The reading of a refused token is exported: `refusesToken`.

What a consumer may have to change:

- Nothing, unless it gives `issueEvent`: an `onPullRequest` of two arguments keeps working.
- A hook that claims a pull request delivery claims `HOOK_DELIVERY_PREFIX` and the delivery's id, never the id itself.
- A copy of the ordering of the log, or of the reading of a 403, can be replaced by the exports.

### 0.1.2

No new migration.

- A person cancels a wait for a dependency, with a stop mark or by taking off a run label the hold could not (see [Holds](#holds)).

What a consumer may have to change:

- An `EventStore` of your own adds `releaseTookLabel`.
- `Words` and `Messages` carry `waitWithdrawn` and `waitNotWithdrawn`.

### 0.1.1

No new migration.

- The first fire reads the issue again, and fires nothing when it is no longer open, unassigned and labelled to run.
- A declared close skips pull requests.
- A hold that could not take the run label off is released once its dependencies close.
- A pull request from a fork closes no fire.
- `hooks.brake` is asked again when the read before a fire shows another class than the delivery.
- The finish secret is compared by its digest, so its length does not leak.

What a consumer may have to change:

- An `EventStore` of your own adds `holdKeptLabel`.
- `LabeledPullRequest` and `PullRequestState` carry `sameRepository`.
- A `brake` can be asked twice for one delivery, and its null answer is no run, so one that limits runs counts the fires of the log, not its own answers.
- In your suite, a fake issue that should fire carries the run label, and a `pull_request` payload that should close a fire names `head.repo.full_name` and `base.repo.full_name`.

## License

MIT. See [LICENSE](LICENSE).
