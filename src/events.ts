import {MIN_PENDING_AGE_MINUTES} from './time';

/**
 * The log of the dispatcher: every fire, skip and finish it decides, and every delivery it claims,
 * one row each in the D1 table `events` (`migrations/0001_events.sql`). The strings below are the
 * ones a consumer's rows already hold, so they keep their exact spelling.
 */

/** A delivery claimed and not yet decided. */
export const OUTCOME_PENDING = 'pending';

/** A routine that accepted its fire. */
export const OUTCOME_FIRED = 'fired';

/** A routine that refused its fire; the retry pass reads these. */
export const OUTCOME_REJECTED = 'rejected';

/** A refused fire whose retry went through. */
export const OUTCOME_RETRIED = 'retried';

/** A retry refused that `deferRefused` holds for a later tick: it spends no attempt. Only a retry's own row carries it. */
export const OUTCOME_DEFERRED = 'deferred';

/** A claim never completed, its Worker gone: what `expireStalePending` leaves. */
export const OUTCOME_EXPIRED = 'expired';

/** An issue a merged pull request declares and that could not be closed; the close retry pass reads these. */
export const OUTCOME_CLOSE_FAILED = 'close failed';

/** The delivery of a retry, as `retry:<id of the refused fire>:<attempt>`. */
export const RETRY_DELIVERY_PREFIX = 'retry:';

/** The delivery of a retry of a declared close, as `close:<id of the failed close>:<attempt>`. */
export const CLOSE_DELIVERY_PREFIX = 'close:';

/** The ref of a row about a pull request, as `pr#<n>`. */
export const PULL_REF_PREFIX = 'pr#';

/**
 * The key a hook claims a pull request delivery under, as `hook:<delivery id>`: the core claims the
 * delivery's own id whenever it closes something, and never a key with this prefix.
 */
export const HOOK_DELIVERY_PREFIX = 'hook:';

/**
 * The prefix of the claim of a merge, `merge:<pull>:<head sha>`: one attempt per head, but for one
 * `hooks.merge` asked to retry, which the next tick claims again.
 */
export const MERGE_DELIVERY_PREFIX = 'merge:';

/** The daily alert that heads already tried fill the lookups of the merge, `merge-full:<day>`. */
export const MERGE_FULL_DELIVERY_PREFIX = 'merge-full:';

/** The delivery of a run label put back once a dependency closed. */
export const UNBLOCK_DELIVERY_PREFIX = 'unblock:';

/** A release about to take off the run label a dependency hold left on. */
export const OUTCOME_RELEASING = 'releasing';

/** A release that could not take that label off. */
export const OUTCOME_RELEASE_FAILED = 'release failed';

/**
 * The `ref` of the rows an issue's unblocking writes about itself, with no `issue`, so that none of
 * them ends the wait.
 * @param issue - The issue
 * @returns The ref
 */
export function releaseRef(issue: number): string {
  return `${UNBLOCK_DELIVERY_PREFIX}#${issue}`;
}

/** The prefix of the claim of a chained issue, `chain:<issue>:<moment>`, and of its daily alert, `chain:alert:<issue>:<day>`. */
export const CHAIN_DELIVERY_PREFIX = 'chain:';

/** An issue the chain put the run label on. */
export const OUTCOME_CHAINED = 'chained';

/** An issue the chain could not put the run label on, or could not start by firing it, which stays as it was. */
export const OUTCOME_CHAIN_FAILED = 'chain failed';

/** An issue a start by firing found already taken: the chain label it read was gone, so another start took it. */
export const OUTCOME_CHAIN_TAKEN = 'chain taken';

/**
 * The `ref` of the rows the chain writes about an issue, with no `issue`, so that none of them ends
 * its wait for a dependency, as `releaseRef` keeps a release's rows from ending it.
 * @param issue - The issue
 * @returns The ref
 */
export function chainRef(issue: number): string {
  return `chain#${issue}`;
}

/** The delivery of the alert of a token GitHub refused. */
export const INVALID_TOKEN_DELIVERY_PREFIX = 'invalid-token:';

/** The outcome of a skip that waits for a dependency: `waiting for #<n>`. */
export const HOLD_WAITING = 'waiting for ';

/** The call that takes a label off, which opens the detail of a hold that could not take the run label off. */
export const REMOVE_LABEL_CALL = 'removeLabel';

/**
 * Whether a hold's detail records that taking the run label off failed: the one reading of it.
 * @param detail - The detail of the hold's row
 * @returns Whether it does
 */
export function recordsKeptLabel(detail: string | null | undefined): boolean {
  return detail?.startsWith(`${REMOVE_LABEL_CALL} `) ?? false;
}

/** The outcome of a run held at the quota: `quota: <n> fires in <h> h`. */
export const HOLD_QUOTA = 'quota: ';

/** The outcome of a run skipped under a quota the store cannot count. */
export const OUTCOME_QUOTA_UNREADABLE = 'quota unreadable';

/** The outcome of a skip whose plan names a gate. */
export const HOLD_GATE = 'hard gate: ';

/** The outcome of a skip whose plan is not complete. */
export const HOLD_PLAN = 'plan incomplete: ';

/** What follows `HOLD_PLAN` for a plan with no `Gates:` line. */
export const HOLD_NO_GATES_LINE = ', no Gates line';

/**
 * The outcome of a skip whose plan has no `Gates:` line, the one thing the core reads a plan to
 * owe: the row a consumer's log already holds for it, the count of what is owed before the suffix.
 */
export const HOLD_NO_GATES = `${HOLD_PLAN}1 item${HOLD_NO_GATES_LINE}`;

/** What a row records. */
export type EventKind = 'fire' | 'skip' | 'finish';

/** One row of the log, as the dispatcher writes it. */
export interface DispatchEvent {
  kind: EventKind;
  issue?: number;
  /** What the event is about when it is not an issue: a pull request, a branch. */
  ref?: string;
  issueClass?: string;
  routine?: string;
  sessionUrl?: string;
  outcome: string;
  detail?: string;
  /** The text a fire sent, which a retry sends again. */
  fireText?: string;
  /** The login whose routine fired, or, on a `wait withdrawn` row, who withdrew the wait. */
  actor?: string;
}

/** A started fire that no finish closed. */
export interface UnclosedFire {
  id: number;
  issue?: number;
  ref?: string;
  routine: string;
  sessionUrl?: string;
  /** ISO 8601. */
  createdAt: string;
}

/** The fires of some routines on one issue or some refs; at least one of `issue` and `refs`. */
export interface FireQuery {
  routines: readonly string[];
  issue?: number;
  refs?: readonly string[];
  /** Counts only the fires started strictly after this moment; every fire when absent. */
  startedSince?: Date;
}

/** Where the fires of a query stand. */
export interface FireStatus {
  /** The oldest started fire that no finish closed. */
  open?: UnclosedFire;
  /** With none open, whether one was closed. */
  closed: boolean;
}

/** A fire its routine refused, which the retry pass may send again. */
export interface RejectedFire {
  id: number;
  issue?: number;
  ref?: string;
  issueClass?: string;
  routine: string;
  fireText: string;
  /** How many retries of it were logged. */
  retries: number;
  /** How many of `retries` were deferred, and so spent no attempt; 0 when absent. */
  deferred?: number;
  /** When it was refused, ISO 8601; without it, the retry pass sets no bound on a deferred fire. */
  createdAt?: string;
  actor?: string;
}

/** An issue a merged pull request declares and that could not be closed, which the close retry pass tries again. */
export interface FailedClose {
  id: number;
  issue: number;
  /** The pull request that declares it. */
  pull: number;
  /** How many retries of it were logged. */
  retries: number;
}

/** What became of a delivery. */
export interface DeliveryOutcome {
  outcome: string;
  /** ISO 8601. */
  createdAt: string;
}

/** The log the dispatcher reads and writes. */
export interface EventStore {
  /**
   * Claims a delivery, so a redelivery is not decided twice. Any row of the delivery refuses it,
   * a rejected one included, and is left as it is: a refused fire is retried by the retry pass,
   * under deliveries of its own, and after that by a person with a new event.
   * @param deliveryId - The delivery
   * @returns Whether this call claimed it
   */
  claim(deliveryId: string): Promise<boolean>;
  /**
   * Writes the event a claimed delivery decided over its row.
   * @param deliveryId - The delivery
   * @param event - The event
   */
  complete(deliveryId: string, event: DispatchEvent): Promise<void>;
  /**
   * Writes an event of no delivery.
   * @param event - The event
   */
  append(event: DispatchEvent): Promise<void>;
  /**
   * The started fires no finish closed, created at or before `cutoff` and never alerted, oldest first.
   * @param cutoff - The latest moment a fire may have started
   * @returns The fires
   */
  unclosedFires(cutoff: Date): Promise<UnclosedFire[]>;
  /**
   * Marks a row as alerted, so no pass lists it again.
   * @param id - The row
   */
  markAlerted(id: number): Promise<void>;
  /**
   * Where the started fires of some routines on an issue or refs stand.
   * @param query - The routines and the issue or refs
   * @returns The oldest open fire, or whether one was closed
   */
  fireStatus(query: FireQuery): Promise<FireStatus>;
  /**
   * The refused fires since `cutoff` that the retry pass may send again, oldest first, and those
   * before it, back to `deferredCutoff`, with a deferred retry, which the pass gives up: a deferral
   * spends no attempt, so only the window ends them. A later fire of the same routine and subject
   * hides one, unless that fire is a retry still refused; a retry of it still pending hides it too,
   * so two sweeps never retry it at once.
   * @param cutoff - The earliest moment a fire may have been refused
   * @param deferredCutoff - The earliest moment a fire with a deferred retry may have been refused; `cutoff` when absent
   * @returns The fires, each with its count of retries
   */
  rejectedFires(cutoff: Date, deferredCutoff?: Date): Promise<RejectedFire[]>;
  /**
   * Marks a refused fire, or a failed close, as retried. Any other row is left as it is.
   * @param id - The row
   */
  markRetried(id: number): Promise<void>;
  /**
   * The declared closes that failed since `cutoff` and were never alerted nor retried, oldest
   * first: the rows of outcome `close failed` with an issue and no delivery, which a retry's own
   * row always carries.
   * @param cutoff - The earliest moment a close may have failed
   * @returns The failed closes, each with its count of retries
   */
  failedCloses(cutoff: Date): Promise<FailedClose[]>;
  /**
   * Expires the claims never completed, still pending from before `cutoff` and at least
   * `MIN_PENDING_AGE_MINUTES` old, whatever the cutoff: their Worker is gone. They take the
   * outcome `expired`, which no pass lists and which ends no hold. Only `claim` writes a pending
   * row. Run by the sweep, in any order among its passes. The floor is counted on the database's
   * clock, which stamps `created_at`.
   * @param cutoff - The moment before which a pending claim is stale
   * @returns How many claims it expired
   */
  expireStalePending(cutoff: Date): Promise<number>;
  /**
   * What became of a delivery.
   * @param deliveryId - The delivery
   * @returns Its outcome and moment, or undefined for a delivery never claimed
   */
  outcomeOf(deliveryId: string): Promise<DeliveryOutcome | undefined>;
  /**
   * The issues held for a dependency that nothing has decided since: no fire, and no skip but
   * another wait or a claim pending or expired. Whether each is still open is the caller's to check.
   * @returns The issue numbers, ascending
   */
  heldForDependency(): Promise<number[]>;
  /**
   * Whether the latest dependency hold of an issue could not take its run label off, so the label
   * still on it is the hold's to release and not one somebody put since.
   * @param issue - The issue
   * @returns Whether it could not; false for an issue never held for a dependency
   */
  holdKeptLabel(issue: number): Promise<boolean>;
  /**
   * Whether a release since the latest dependency hold of an issue took its run label off, or is
   * taking it off: the latest of its `releasing` and `release failed` rows is `releasing`.
   * @param issue - The issue
   * @returns Whether it did; false for an issue never held for a dependency
   */
  releaseTookLabel(issue: number): Promise<boolean>;
  /**
   * How many fires of some routines started strictly after a moment: the rows of kind `fire` and
   * outcome `fired`, a retry's own row included (its refused fire is `retried` by then, so it counts
   * once). Optional, so a store of a consumer's own still compiles; without it, a quota holds every run.
   * @param routines - The routines
   * @param since - The moment
   * @returns The count
   */
  countFires?(routines: readonly string[], since: Date): Promise<number>;
  /**
   * Claims again a delivery whose row carries exactly `outcome`, atomically, as a new pending claim:
   * its `created_at` restarts, so `expireStalePending` counts the new claim's age. Optional, so a
   * store of a consumer's own still compiles; without it, a merge `hooks.merge` asks to retry is
   * alerted as a failure.
   * @param deliveryId - The delivery
   * @param outcome - The outcome its row must carry
   * @returns Whether this call claimed it
   */
  reclaim?(deliveryId: string, outcome: string): Promise<boolean>;
}

/** A row of `events` as D1 answers it. */
export interface EventRow {
  id: number;
  created_at: string;
  kind: EventKind;
  delivery_id: string | null;
  issue: number | null;
  ref: string | null;
  class: string | null;
  routine: string | null;
  session_url: string | null;
  outcome: string | null;
  detail: string | null;
  fire_text: string | null;
  alerted_at: string | null;
  actor: string | null;
}

/** The columns an event writes. */
const EVENT_COLUMNS = ['kind', 'issue', 'ref', 'class', 'routine', 'session_url', 'outcome', 'detail', 'fire_text', 'actor'] as const;

/** The columns of a row an event writes. */
export type EventColumns = Pick<EventRow, typeof EVENT_COLUMNS[number]>;

/**
 * The columns an event writes, an absent field as NULL: the one mapping of an event to a row.
 * @param event - The event
 * @returns The columns
 */
export function columnsOf(event: DispatchEvent): EventColumns {
  return {
    kind: event.kind,
    issue: event.issue ?? null,
    ref: event.ref ?? null,
    class: event.issueClass ?? null,
    routine: event.routine ?? null,
    session_url: event.sessionUrl ?? null,
    outcome: event.outcome,
    detail: event.detail ?? null,
    fire_text: event.fireText ?? null,
    actor: event.actor ?? null
  };
}

/** The moment SQLite writes, in the form of `Date.toISOString`, so the two compare as strings. */
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/** An SQL identifier, as an alias of `events` in a query. */
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The ordering of the log, in SQL: the row aliased `later` was written after the row aliased
 * `earlier`, by moment, then by id within the same millisecond. `byEventOrder` is the same rule in
 * TypeScript. For a consumer's own reads of `events`, as the core's.
 * @param later - The alias of one row
 * @param earlier - The alias of the other
 * @returns The condition
 * @throws Error when an alias is not an SQL identifier: the aliases are the query's, never input
 */
export function laterThanSql(later: string, earlier: string): string {
  for(const alias of [later, earlier]) {
    if(!SQL_IDENTIFIER.test(alias)) throw new Error(`alias ${JSON.stringify(alias)} is not an SQL identifier`);
  }
  return `(${later}.created_at > ${earlier}.created_at OR (${later}.created_at = ${earlier}.created_at AND ${later}.id > ${earlier}.id))`;
}

/** What orders a row of the log: its id, and the moment it was written (ISO 8601). */
export interface EventOrderKey {
  id: number;
  createdAt: string;
}

/**
 * The ordering of the log, in TypeScript: oldest first, by moment, then by id within the same
 * millisecond, as `laterThanSql` orders rows in SQL.
 * @param a - One row
 * @param b - The other
 * @returns Above 0 when `a` was written after `b`, below 0 when before, 0 for the same row
 */
export function byEventOrder(a: EventOrderKey, b: EventOrderKey): number {
  if(a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? 1 : -1;
  return a.id - b.id;
}

/**
 * What orders a row as D1 answers it.
 * @param row - The row
 * @returns Its id and moment
 */
export function eventOrderOf(row: Pick<EventRow, 'id' | 'created_at'>): EventOrderKey {
  return {id: row.id, createdAt: row.created_at};
}

/** `l` is about what `r` is about: the same issue or the same ref. */
const SAME_SUBJECT = '((r.issue IS NOT NULL AND l.issue = r.issue) OR (r.ref IS NOT NULL AND l.ref = r.ref))';

/** A started fire, as `r`. */
const STARTED = `r.kind = 'fire' AND r.outcome = '${OUTCOME_FIRED}' AND r.routine IS NOT NULL`;

/** No finish closes the started fire `r`. */
const NOT_CLOSED = `NOT EXISTS (SELECT 1 FROM events l WHERE l.kind = 'finish' AND l.routine = r.routine AND ${SAME_SUBJECT} AND ${laterThanSql('l', 'r')})`;

/** `column` opens with the text bound at `?`. */
const opensWith = (column: string) => `substr(${column}, 1, length(?)) = ?`;

/** `columns` of the latest dependency hold of an issue: bound the issue, then `HOLD_WAITING` twice. */
const latestWait = (columns: string) => `SELECT ${columns} FROM events WHERE kind = 'skip' AND issue = ? AND ${opensWith('outcome')}
  ORDER BY created_at DESC, id DESC LIMIT 1`;

/**
 * The values of an event, in the order of `EVENT_COLUMNS`.
 * @param event - The event
 * @returns The values
 */
function eventValues(event: DispatchEvent): (string | number | null)[] {
  const columns = columnsOf(event);
  return EVENT_COLUMNS.map(column => columns[column]);
}

/**
 * A nullable column as an optional field: NULL becomes undefined.
 * @param value - The column's value
 * @returns The field's value
 */
function optional<T>(value: T | null): T | undefined {
  return value ?? undefined;
}

/**
 * Drops the fields that are undefined, so a NULL column is an absent field and not a present one.
 * @param value - The object
 * @returns The same object without its undefined fields
 */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

/**
 * A started fire's row as the passes read it.
 * @param row - The row
 * @returns The fire
 */
export function unclosedOf(row: EventRow): UnclosedFire {
  return compact({id: row.id, issue: optional(row.issue), ref: optional(row.ref), routine: row.routine ?? '', sessionUrl: optional(row.session_url), createdAt: row.created_at});
}

/**
 * A refused fire's row as the retry pass reads it.
 * @param row - The row
 * @param retries - How many retries of it were logged
 * @param deferred - How many of them were deferred
 * @returns The fire
 */
export function rejectedOf(row: EventRow, retries: number, deferred = 0): RejectedFire {
  return compact({id: row.id, issue: optional(row.issue), ref: optional(row.ref), issueClass: optional(row.class), routine: row.routine ?? '', fireText: row.fire_text ?? '', retries, deferred, createdAt: row.created_at, actor: optional(row.actor)});
}

/**
 * A failed close's row as the close retry pass reads it.
 * @param row - The row
 * @param retries - How many retries of it were logged
 * @returns The failed close
 */
export function failedCloseOf(row: EventRow, retries: number): FailedClose {
  const ref = row.ref ?? '';
  return {id: row.id, issue: row.issue ?? 0, pull: ref.startsWith(PULL_REF_PREFIX) ? Number(ref.slice(PULL_REF_PREFIX.length)) : 0, retries};
}

/** The rows whose delivery opens with `?1` followed by the id of `r` and a colon, by a range on the unique `delivery_id`. */
const ATTEMPTS_OF = (alias: string) => `${alias}.delivery_id >= ?1 || r.id || ':' AND ${alias}.delivery_id < ?1 || r.id || ';'`;

/** The store over the D1 table `events`. */
export class D1EventStore implements EventStore {

  readonly #db: D1Database;

  /**
   * The store of one database.
   * @param db - The D1 binding that holds `events`
   */
  constructor(db: D1Database) {
    this.#db = db;
  }

  async claim(deliveryId: string): Promise<boolean> {
    const result = await this.#db.prepare(`INSERT INTO events (kind, delivery_id, outcome) VALUES ('skip', ?, '${OUTCOME_PENDING}')
      ON CONFLICT (delivery_id) DO NOTHING`).bind(deliveryId).run();
    return result.meta.changes > 0;
  }

  async complete(deliveryId: string, event: DispatchEvent): Promise<void> {
    const assignments = EVENT_COLUMNS.map(column => `${column} = excluded.${column}`).join(', ');
    await this.#db.prepare(`INSERT INTO events (delivery_id, ${EVENT_COLUMNS.join(', ')}) VALUES (?, ${EVENT_COLUMNS.map(() => '?').join(', ')})
      ON CONFLICT (delivery_id) DO UPDATE SET ${assignments}`).bind(deliveryId, ...eventValues(event)).run();
  }

  async append(event: DispatchEvent): Promise<void> {
    await this.#db.prepare(`INSERT INTO events (${EVENT_COLUMNS.join(', ')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(', ')})`).bind(...eventValues(event)).run();
  }

  async unclosedFires(cutoff: Date): Promise<UnclosedFire[]> {
    const {results} = await this.#db.prepare(`SELECT * FROM events r WHERE ${STARTED} AND r.created_at <= ? AND r.alerted_at IS NULL AND ${NOT_CLOSED}
      ORDER BY r.created_at, r.id`).bind(cutoff.toISOString()).all<EventRow>();
    return results.map(row => unclosedOf(row));
  }

  async markAlerted(id: number): Promise<void> {
    await this.#db.prepare(`UPDATE events SET alerted_at = ${NOW} WHERE id = ?`).bind(id).run();
  }

  async fireStatus(query: FireQuery): Promise<FireStatus> {
    const refs = query.refs ?? [];
    const subjects: string[] = [];
    const values: (string | number)[] = [...query.routines];
    if(query.issue !== undefined) {
      subjects.push('r.issue = ?');
      values.push(query.issue);
    }
    if(refs.length > 0) {
      subjects.push(`r.ref IN (${refs.map(() => '?').join(', ')})`);
      values.push(...refs);
    }
    if(query.routines.length === 0 || subjects.length === 0) return {closed: false};
    const since = query.startedSince === undefined ? '' : ' AND r.created_at > ?';
    if(query.startedSince !== undefined) values.push(query.startedSince.toISOString());
    const {results} = await this.#db.prepare(`SELECT r.*, ${NOT_CLOSED} AS open FROM events r
      WHERE ${STARTED} AND r.routine IN (${query.routines.map(() => '?').join(', ')}) AND (${subjects.join(' OR ')})${since}
      ORDER BY r.created_at, r.id`).bind(...values).all<EventRow & {open: number;}>();
    const open = results.find(row => row.open === 1);
    return open ? {open: unclosedOf(open), closed: false} : {closed: results.length > 0};
  }

  async rejectedFires(cutoff: Date, deferredCutoff?: Date): Promise<RejectedFire[]> {
    const {results} = await this.#db.prepare(`SELECT r.*,
        (SELECT count(*) FROM events t WHERE ${ATTEMPTS_OF('t')}) AS retries,
        (SELECT count(*) FROM events t WHERE ${ATTEMPTS_OF('t')} AND t.outcome = '${OUTCOME_DEFERRED}') AS deferred
      FROM events r
      WHERE r.kind = 'fire' AND r.outcome = '${OUTCOME_REJECTED}' AND r.routine IS NOT NULL AND r.fire_text IS NOT NULL
        AND r.created_at >= ?3 AND (r.created_at >= ?2 OR EXISTS (SELECT 1 FROM events d WHERE ${ATTEMPTS_OF('d')} AND d.outcome = '${OUTCOME_DEFERRED}'))
        AND r.alerted_at IS NULL
        AND r.delivery_id IS NOT NULL AND substr(r.delivery_id, 1, length(?1)) <> ?1
        AND NOT EXISTS (SELECT 1 FROM events p WHERE ${ATTEMPTS_OF('p')} AND p.outcome = '${OUTCOME_PENDING}')
        AND NOT EXISTS (SELECT 1 FROM events l WHERE l.kind = 'fire' AND l.routine = r.routine AND ${SAME_SUBJECT} AND ${laterThanSql('l', 'r')}
          AND (l.outcome = '${OUTCOME_FIRED}' OR l.delivery_id IS NULL OR substr(l.delivery_id, 1, length(?1)) <> ?1))
      ORDER BY r.created_at, r.id`).bind(RETRY_DELIVERY_PREFIX, cutoff.toISOString(), (deferredCutoff ?? cutoff).toISOString()).all<EventRow & {retries: number; deferred: number;}>();
    return results.map(row => rejectedOf(row, row.retries, row.deferred));
  }

  async markRetried(id: number): Promise<void> {
    await this.#db.prepare(`UPDATE events SET outcome = '${OUTCOME_RETRIED}' WHERE id = ? AND outcome IN ('${OUTCOME_REJECTED}', '${OUTCOME_CLOSE_FAILED}')`).bind(id).run();
  }

  async failedCloses(cutoff: Date): Promise<FailedClose[]> {
    const {results} = await this.#db.prepare(`SELECT r.*, (SELECT count(*) FROM events t WHERE ${ATTEMPTS_OF('t')}) AS retries
      FROM events r
      WHERE r.kind = 'skip' AND r.outcome = '${OUTCOME_CLOSE_FAILED}' AND r.issue IS NOT NULL AND r.delivery_id IS NULL
        AND r.created_at >= ?2 AND r.alerted_at IS NULL
      ORDER BY r.created_at, r.id`).bind(CLOSE_DELIVERY_PREFIX, cutoff.toISOString()).all<EventRow & {retries: number;}>();
    return results.map(row => failedCloseOf(row, row.retries));
  }

  async expireStalePending(cutoff: Date): Promise<number> {
    const floor = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${MIN_PENDING_AGE_MINUTES} minutes')`;
    const result = await this.#db.prepare(`UPDATE events SET outcome = '${OUTCOME_EXPIRED}'
      WHERE kind = 'skip' AND outcome = '${OUTCOME_PENDING}' AND created_at < min(?, ${floor})`).bind(cutoff.toISOString()).run();
    return result.meta.changes;
  }

  async outcomeOf(deliveryId: string): Promise<DeliveryOutcome | undefined> {
    const row = await this.#db.prepare('SELECT outcome, created_at FROM events WHERE delivery_id = ?').bind(deliveryId).first<Pick<EventRow, 'outcome' | 'created_at'>>();
    return row ? {outcome: row.outcome ?? '', createdAt: row.created_at} : undefined;
  }

  async heldForDependency(): Promise<number[]> {
    const {results} = await this.#db.prepare(`SELECT DISTINCT r.issue FROM events r
      WHERE r.kind = 'skip' AND r.issue IS NOT NULL AND ${opensWith('r.outcome')}
        AND NOT EXISTS (SELECT 1 FROM events l WHERE l.issue = r.issue AND ${laterThanSql('l', 'r')}
          AND (l.kind = 'fire' OR (l.kind = 'skip' AND NOT ${opensWith("coalesce(l.outcome, '')")} AND coalesce(l.outcome, '') NOT IN ('${OUTCOME_PENDING}', '${OUTCOME_EXPIRED}'))))
      ORDER BY r.issue`).bind(HOLD_WAITING, HOLD_WAITING, HOLD_WAITING, HOLD_WAITING).all<{issue: number;}>();
    return results.map(row => row.issue);
  }

  async holdKeptLabel(issue: number): Promise<boolean> {
    const row = await this.#db.prepare(latestWait('detail')).bind(issue, HOLD_WAITING, HOLD_WAITING).first<Pick<EventRow, 'detail'>>();
    return recordsKeptLabel(row?.detail);
  }

  async releaseTookLabel(issue: number): Promise<boolean> {
    const row = await this.#db.prepare(`SELECT l.outcome FROM events l
      JOIN (${latestWait('created_at, id')}) r ON ${laterThanSql('l', 'r')}
      WHERE l.kind = 'skip' AND l.ref = ? AND l.outcome IN ('${OUTCOME_RELEASING}', '${OUTCOME_RELEASE_FAILED}')
      ORDER BY l.created_at DESC, l.id DESC LIMIT 1`).bind(issue, HOLD_WAITING, HOLD_WAITING, releaseRef(issue)).first<Pick<EventRow, 'outcome'>>();
    return row?.outcome === OUTCOME_RELEASING;
  }

  async countFires(routines: readonly string[], since: Date): Promise<number> {
    if(routines.length === 0) return 0;
    const row = await this.#db.prepare(`SELECT count(*) AS fires FROM events
      WHERE kind = 'fire' AND outcome = '${OUTCOME_FIRED}' AND routine IN (${routines.map(() => '?').join(', ')}) AND created_at > ?`)
      .bind(...routines, since.toISOString()).first<{fires: number;}>();
    return row?.fires ?? 0;
  }

  async reclaim(deliveryId: string, outcome: string): Promise<boolean> {
    const result = await this.#db.prepare(`UPDATE events SET outcome = '${OUTCOME_PENDING}', created_at = ${NOW} WHERE delivery_id = ? AND outcome = ?`).bind(deliveryId, outcome).run();
    return result.meta.changes > 0;
  }
}
