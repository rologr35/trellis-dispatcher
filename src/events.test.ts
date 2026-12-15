import {applyD1Migrations} from 'cloudflare:test';
import {env} from 'cloudflare:workers';
import {beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {byEventOrder, CLOSE_DELIVERY_PREFIX, D1EventStore, eventOrderOf, type DispatchEvent, type EventRow, type EventStore, HOLD_GATE, HOLD_WAITING, laterThanSql, OUTCOME_CLOSE_FAILED, OUTCOME_DEFERRED, OUTCOME_EXPIRED, OUTCOME_FIRED, OUTCOME_PENDING, OUTCOME_REJECTED, OUTCOME_RELEASE_FAILED, OUTCOME_RELEASING, OUTCOME_RETRIED, releaseRef, RETRY_DELIVERY_PREFIX} from './events';
import {MemoryEventStore} from './testing';
import {HOUR_MS, MIN_PENDING_AGE_MINUTES, MINUTE_MS} from './time';

/** A store under test, with the rows it holds as the table would. */
interface Harness {
  store: EventStore;
  rows(): Promise<EventRow[]>;
  /** Moves every row written so far back in time. */
  backdate(ms: number): Promise<void>;
}

/** A moment past every row a case writes. */
const LATER = () => new Date(Date.now() + MINUTE_MS);

/** A moment before every row a case writes. */
const EARLIER = () => new Date(Date.now() - MINUTE_MS);

/**
 * A fire as the dispatcher logs one.
 * @param fields - What differs from a started fire of `run-m` on issue 7
 * @returns The event
 */
function fire(fields: Partial<DispatchEvent> = {}): DispatchEvent {
  return {kind: 'fire', issue: 7, routine: 'run-m', outcome: OUTCOME_FIRED, fireText: '#7', ...fields};
}

/**
 * A finish of `run-m` on issue 7.
 * @param fields - What differs
 * @returns The event
 */
function finish(fields: Partial<DispatchEvent> = {}): DispatchEvent {
  return {kind: 'finish', issue: 7, routine: 'run-m', outcome: 'finished', ...fields};
}

const STORES: [string, () => Promise<Harness>][] = [
  ['D1EventStore', async () => {
    await env.DB.exec('DELETE FROM events');
    return {
      store: new D1EventStore(env.DB),
      rows: async () => (await env.DB.prepare('SELECT * FROM events ORDER BY id').all<EventRow>()).results,
      backdate: async (ms) => {
        const {results} = await env.DB.prepare('SELECT id, created_at FROM events').all<Pick<EventRow, 'id' | 'created_at'>>();
        for(const row of results) await env.DB.prepare('UPDATE events SET created_at = ? WHERE id = ?').bind(new Date(Date.parse(row.created_at) - ms).toISOString(), row.id).run();
      }
    };
  }],
  ['MemoryEventStore', async () => {
    const store = new MemoryEventStore();
    return {
      store,
      rows: async () => store.rows.map(row => ({...row})),
      backdate: async (ms) => {
        for(const row of store.rows) row.created_at = new Date(Date.parse(row.created_at) - ms).toISOString();
      }
    };
  }]
];

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe.each(STORES)('%s', (_name, open) => {
  let store: EventStore;
  let rows: () => Promise<EventRow[]>;
  let backdate: (ms: number) => Promise<void>;

  beforeEach(async () => {
    ({store, rows, backdate} = await open());
  });

  /**
   * Logs a fire its routine refused, under a delivery of its own.
   * @param delivery - The delivery
   * @param fields - What differs from a fire of `run-m` on issue 7
   * @returns The row's id
   */
  async function refused(delivery: string, fields: Partial<DispatchEvent> = {}): Promise<number> {
    await store.claim(delivery);
    await store.complete(delivery, fire({outcome: OUTCOME_REJECTED, ...fields}));
    const row = (await rows()).find(each => each.delivery_id === delivery);
    if(!row) throw new Error(`no row of ${delivery}`);
    return row.id;
  }

  describe('claim', () => {
    it('claims a new delivery with a pending skip', async () => {
      expect(await store.claim('d-1')).toBe(true);
      expect(await rows()).toMatchObject([{kind: 'skip', delivery_id: 'd-1', outcome: OUTCOME_PENDING}]);
    });

    it('refuses a redelivery', async () => {
      await store.claim('d-1');
      expect(await store.claim('d-1')).toBe(false);
      await store.complete('d-1', fire());
      expect(await store.claim('d-1')).toBe(false);
      expect(await rows()).toHaveLength(1);
    });

    it('refuses a redelivery of a rejected delivery and leaves its row as it was', async () => {
      const id = await refused('d-1');
      await store.markAlerted(id);
      const [before] = await rows();
      expect(await store.claim('d-1')).toBe(false);
      expect(await rows()).toEqual([before]);
      expect(before).toMatchObject({outcome: OUTCOME_REJECTED});
      expect(before.alerted_at).not.toBeNull();
    });
  });

  describe('complete and append', () => {
    it('writes every field of an event over the claimed row', async () => {
      await store.claim('d-1');
      await store.complete('d-1', {
        kind: 'fire',
        issue: 7,
        ref: 'pull/8',
        issueClass: 'M',
        routine: 'run-m',
        sessionUrl: 'https://example.com/session/1',
        outcome: OUTCOME_FIRED,
        detail: '200',
        fireText: '#7',
        actor: 'alice'
      });
      expect(await rows()).toMatchObject([{
        kind: 'fire',
        delivery_id: 'd-1',
        issue: 7,
        ref: 'pull/8',
        class: 'M',
        routine: 'run-m',
        session_url: 'https://example.com/session/1',
        outcome: OUTCOME_FIRED,
        detail: '200',
        fire_text: '#7',
        actor: 'alice'
      }]);
    });

    it('appends a row with no delivery', async () => {
      await store.append(finish({detail: 'merged'}));
      expect(await rows()).toMatchObject([{kind: 'finish', delivery_id: null, issue: 7, routine: 'run-m', outcome: 'finished', detail: 'merged', actor: null}]);
    });

    it('keeps an absent actor as NULL and answers it as undefined', async () => {
      await refused('d-1');
      expect((await rows())[0].actor).toBeNull();
      const [listed] = await store.rejectedFires(EARLIER());
      expect(listed.actor).toBeUndefined();
      expect('actor' in listed && listed.actor !== undefined).toBe(false);
    });
  });

  describe('unclosedFires', () => {
    it('lists a started fire no finish closed, at or before the cutoff', async () => {
      await store.append(fire({sessionUrl: 'https://example.com/s'}));
      expect(await store.unclosedFires(LATER())).toMatchObject([{issue: 7, routine: 'run-m', sessionUrl: 'https://example.com/s'}]);
      expect(await store.unclosedFires(EARLIER())).toEqual([]);
    });

    it('leaves out a rejected fire, an alerted fire and one closed by a finish of its routine', async () => {
      await store.append(fire({issue: 1, outcome: OUTCOME_REJECTED}));
      await store.append(fire({issue: 2}));
      const [alerted] = await store.unclosedFires(LATER());
      await store.markAlerted(alerted.id);
      await store.append(fire({issue: 3}));
      await store.append(finish({issue: 3}));
      await store.append(fire({ref: 'pull/9', issue: undefined}));
      await store.append(finish({ref: 'pull/9', issue: undefined}));
      expect(await store.unclosedFires(LATER())).toEqual([]);
    });

    it('keeps a fire closed only by the finish of another routine, oldest first', async () => {
      await store.append(fire({issue: 4}));
      await store.append(fire({issue: 5}));
      await store.append(finish({issue: 4, routine: 'run-s'}));
      expect((await store.unclosedFires(LATER())).map(each => each.issue)).toEqual([4, 5]);
    });

    it('is not closed by a finish written before it', async () => {
      await store.append(finish());
      await store.append(fire());
      expect(await store.unclosedFires(LATER())).toHaveLength(1);
    });
  });

  describe('markAlerted', () => {
    it('sets alerted_at to now', async () => {
      await store.append(fire());
      const [listed] = await store.unclosedFires(LATER());
      await store.markAlerted(listed.id);
      const [row] = await rows();
      expect(row.alerted_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Math.abs(Date.parse(row.alerted_at ?? '') - Date.now())).toBeLessThan(10_000);
    });
  });

  describe('fireStatus', () => {
    it('answers the oldest of two open fires, then closed once both close', async () => {
      await store.append(fire());
      await store.append(fire({routine: 'run-s'}));
      await store.append(fire({issue: 8}));
      const query = {routines: ['run-m', 'run-s'], issue: 7};
      const first = await store.fireStatus(query);
      expect(first.open).toMatchObject({issue: 7, routine: 'run-m'});
      expect(first.closed).toBe(false);
      await store.append(finish());
      expect((await store.fireStatus(query)).open).toMatchObject({issue: 7, routine: 'run-s'});
      await store.append(finish({routine: 'run-s'}));
      expect(await store.fireStatus(query)).toEqual({closed: true});
    });

    it('reads fires by ref, and answers nothing for routines or refs it never fired', async () => {
      await store.append(fire({issue: undefined, ref: 'pull/9'}));
      expect((await store.fireStatus({routines: ['run-m'], refs: ['pull/1', 'pull/9']})).open).toMatchObject({ref: 'pull/9'});
      expect(await store.fireStatus({routines: ['run-x'], refs: ['pull/9']})).toEqual({closed: false});
      expect(await store.fireStatus({routines: ['run-m'], refs: ['pull/2']})).toEqual({closed: false});
      expect(await store.fireStatus({routines: [], refs: ['pull/9']})).toEqual({closed: false});
    });

    it('does not count a rejected fire as started', async () => {
      await store.append(fire({outcome: OUTCOME_REJECTED}));
      expect(await store.fireStatus({routines: ['run-m'], issue: 7})).toEqual({closed: false});
    });

    it('counts only the fires started after startedSince, so a younger open fire stands behind a stale one', async () => {
      await store.append(fire({sessionUrl: 'old'}));
      await backdate(2 * 60 * MINUTE_MS);
      const query = {routines: ['run-m'], issue: 7, startedSince: new Date(Date.now() - 60 * MINUTE_MS)};
      expect(await store.fireStatus(query)).toEqual({closed: false});
      await store.append(fire({sessionUrl: 'young'}));
      expect((await store.fireStatus(query)).open).toMatchObject({sessionUrl: 'young'});
      expect((await store.fireStatus({routines: ['run-m'], issue: 7})).open).toMatchObject({sessionUrl: 'old'});
    });

    it('leaves out a fire started exactly at startedSince', async () => {
      await store.append(fire());
      const [row] = await rows();
      expect(await store.fireStatus({routines: ['run-m'], issue: 7, startedSince: new Date(row.created_at)})).toEqual({closed: false});
    });
  });

  describe('rejectedFires', () => {
    it('lists a refused fire with its fields, its actor and its count of retries', async () => {
      const id = await refused('d-1', {issueClass: 'M', actor: 'alice'});
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}:1`);
      await store.complete(`${RETRY_DELIVERY_PREFIX}${id}:1`, fire({outcome: OUTCOME_REJECTED, actor: 'alice'}));
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}1:1`);
      const createdAt = (await rows()).find(row => row.id === id)?.created_at;
      expect(await store.rejectedFires(EARLIER())).toEqual([{id, issue: 7, issueClass: 'M', routine: 'run-m', fireText: '#7', retries: 1, deferred: 0, createdAt, actor: 'alice'}]);
    });

    it('keeps listing a fire with a deferred retry past the cutoff, back to deferredCutoff, so a missed last tick does not skip its give-up', async () => {
      const id = await refused('d-1');
      await refused('d-2', {issue: 8});
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}:1`);
      await store.complete(`${RETRY_DELIVERY_PREFIX}${id}:1`, fire({outcome: OUTCOME_DEFERRED}));
      expect((await store.rejectedFires(LATER(), EARLIER())).map(each => [each.id, each.deferred])).toEqual([[id, 1]]);
      expect(await store.rejectedFires(LATER(), LATER())).toEqual([]);
      expect(await store.rejectedFires(LATER())).toEqual([]);
    });

    it('counts the deferred retries among its retries, and a deferred retry hides nothing', async () => {
      const id = await refused('d-1');
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}:1`);
      await store.complete(`${RETRY_DELIVERY_PREFIX}${id}:1`, fire({outcome: OUTCOME_DEFERRED}));
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}:2`);
      await store.complete(`${RETRY_DELIVERY_PREFIX}${id}:2`, fire({outcome: OUTCOME_REJECTED}));
      expect((await store.rejectedFires(EARLIER())).map(each => [each.id, each.retries, each.deferred])).toEqual([[id, 2, 1]]);
    });

    it('leaves out an alerted one, a retry row, one with no delivery, one before the cutoff and one followed by a started fire', async () => {
      const alerted = await refused('d-1', {issue: 1});
      await store.markAlerted(alerted);
      await store.claim('retry:99:1');
      await store.complete('retry:99:1', fire({issue: 2, outcome: OUTCOME_REJECTED}));
      await store.append(fire({issue: 3, outcome: OUTCOME_REJECTED}));
      await refused('d-4', {issue: 4});
      await store.append(fire({issue: 4}));
      await refused('d-5', {issue: 5, fireText: undefined});
      expect(await store.rejectedFires(EARLIER())).toEqual([]);
      await refused('d-6', {issue: 6});
      expect(await store.rejectedFires(LATER())).toEqual([]);
    });

    it('keeps one followed only by a refused retry, and drops one followed by a fire that is not a retry', async () => {
      const id = await refused('d-1');
      await store.claim(`retry:${id}:1`);
      await store.complete(`retry:${id}:1`, fire({outcome: OUTCOME_REJECTED}));
      expect((await store.rejectedFires(EARLIER())).map(each => each.id)).toEqual([id]);
      await store.claim('d-2');
      await store.complete('d-2', fire({outcome: OUTCOME_REJECTED}));
      expect((await store.rejectedFires(EARLIER())).map(each => each.id)).not.toContain(id);
    });

    it('leaves out one whose retry is in flight, lists it again once that claim expires, and not once it fires', async () => {
      const id = await refused('d-1');
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}:1`);
      expect(await store.rejectedFires(EARLIER())).toEqual([]);
      await backdate((MIN_PENDING_AGE_MINUTES + 1) * MINUTE_MS);
      await store.expireStalePending(LATER());
      expect((await store.rejectedFires(new Date(0))).map(each => [each.id, each.retries])).toEqual([[id, 1]]);
      await store.claim(`${RETRY_DELIVERY_PREFIX}${id}:2`);
      await store.complete(`${RETRY_DELIVERY_PREFIX}${id}:2`, fire());
      expect(await store.rejectedFires(new Date(0))).toEqual([]);
    });
  });

  describe('failedCloses', () => {
    /**
     * Logs a declared close that failed, as the merged pull request's pass appends it.
     * @param issue - The issue it could not close
     * @param pull - The pull request that declares it
     * @returns The row's id
     */
    async function failedClose(issue: number, pull = 20): Promise<number> {
      await store.append({kind: 'skip', issue, ref: `pr#${pull}`, outcome: OUTCOME_CLOSE_FAILED, detail: 'close 500'});
      return (await rows()).at(-1)?.id ?? 0;
    }

    it('lists a failed close with its issue, its pull request and its retries, and not a retry of it', async () => {
      const id = await failedClose(3);
      await store.claim(`${CLOSE_DELIVERY_PREFIX}${id}:1`);
      await store.complete(`${CLOSE_DELIVERY_PREFIX}${id}:1`, {kind: 'skip', issue: 3, ref: 'pr#20', outcome: OUTCOME_CLOSE_FAILED});
      await store.claim(`${CLOSE_DELIVERY_PREFIX}${id}1:1`);
      expect(await store.failedCloses(EARLIER())).toEqual([{id, issue: 3, pull: 20, retries: 1}]);
    });

    it('leaves out an alerted one, a retried one and one before the cutoff, oldest first', async () => {
      await store.markAlerted(await failedClose(1));
      await store.markRetried(await failedClose(2));
      const kept = [await failedClose(4, 21), await failedClose(5, 22)];
      expect((await store.failedCloses(EARLIER())).map(each => each.id)).toEqual(kept);
      expect(await store.failedCloses(LATER())).toEqual([]);
    });
  });

  describe('markRetried', () => {
    it('sets the outcome retried and takes the row out of rejectedFires', async () => {
      const id = await refused('d-1');
      await store.markRetried(id);
      expect((await rows())[0].outcome).toBe(OUTCOME_RETRIED);
      expect(await store.rejectedFires(EARLIER())).toEqual([]);
    });

    it('takes a failed close out of failedCloses', async () => {
      await store.append({kind: 'skip', issue: 3, ref: 'pr#20', outcome: OUTCOME_CLOSE_FAILED});
      const [failed] = await rows();
      await store.markRetried(failed.id);
      expect((await rows())[0].outcome).toBe(OUTCOME_RETRIED);
      expect(await store.failedCloses(EARLIER())).toEqual([]);
    });

    it('leaves a row that is not rejected', async () => {
      await store.append(fire());
      const [started] = await rows();
      await store.markRetried(started.id);
      expect((await rows())[0].outcome).toBe(OUTCOME_FIRED);
    });
  });

  describe('expireStalePending', () => {
    it('expires a claim never completed past the floor, which rejectedFires never lists', async () => {
      await store.claim('d-1');
      await refused('d-2');
      await backdate((MIN_PENDING_AGE_MINUTES + 1) * MINUTE_MS);
      await store.claim('d-3');
      expect(await store.expireStalePending(LATER())).toBe(1);
      expect((await rows()).map(row => [row.delivery_id, row.outcome])).toEqual([['d-1', OUTCOME_EXPIRED], ['d-2', OUTCOME_REJECTED], ['d-3', OUTCOME_PENDING]]);
      expect((await store.rejectedFires(new Date(0))).map(each => each.fireText)).toEqual(['#7']);
      expect(await store.claim('d-1')).toBe(false);
    });

    it('keeps a recent claim even when the cutoff is later than it', async () => {
      await store.claim('d-1');
      await backdate((MIN_PENDING_AGE_MINUTES - 1) * MINUTE_MS);
      expect(await store.expireStalePending(LATER())).toBe(0);
      expect((await rows())[0].outcome).toBe(OUTCOME_PENDING);
    });
  });

  describe('outcomeOf', () => {
    it('answers the outcome and moment of a completed delivery, and undefined for an unknown one', async () => {
      await store.claim('d-1');
      await store.complete('d-1', fire());
      const [row] = await rows();
      expect(await store.outcomeOf('d-1')).toEqual({outcome: OUTCOME_FIRED, createdAt: row.created_at});
      expect(await store.outcomeOf('d-2')).toBeUndefined();
    });
  });

  describe('heldForDependency', () => {
    it('lists an issue held by a waiting skip', async () => {
      await store.append({kind: 'skip', issue: 7, outcome: `${HOLD_WAITING}#6`});
      await store.append({kind: 'skip', issue: 3, outcome: `${HOLD_WAITING}#2`});
      await store.append({kind: 'skip', issue: 9, outcome: `${HOLD_GATE}deploy`});
      expect(await store.heldForDependency()).toEqual([3, 7]);
    });

    it('drops it after a later fire or a later other skip, not after a pending row or another wait', async () => {
      await store.append({kind: 'skip', issue: 1, outcome: `${HOLD_WAITING}#6`});
      await store.append(fire({issue: 1}));
      await store.append({kind: 'skip', issue: 2, outcome: `${HOLD_WAITING}#6`});
      await store.append({kind: 'skip', issue: 2, outcome: 'no target'});
      await store.append({kind: 'skip', issue: 3, outcome: `${HOLD_WAITING}#6`});
      await store.append({kind: 'skip', issue: 3, outcome: OUTCOME_PENDING});
      await store.append({kind: 'skip', issue: 3, outcome: `${HOLD_WAITING}#5`});
      await store.append(finish({issue: 3}));
      expect(await store.heldForDependency()).toEqual([3]);
    });

    it('keeps it after a later claim that expired, which decided nothing', async () => {
      await store.append({kind: 'skip', issue: 5, outcome: `${HOLD_WAITING}#6`});
      await store.append({kind: 'skip', issue: 5, outcome: OUTCOME_EXPIRED});
      expect(await store.heldForDependency()).toEqual([5]);
    });

    it('lists it again after a later wait', async () => {
      await store.append(fire({issue: 4}));
      await store.append({kind: 'skip', issue: 4, outcome: `${HOLD_WAITING}#6`});
      expect(await store.heldForDependency()).toEqual([4]);
    });
  });

  describe('holdKeptLabel', () => {
    const wait = (issue: number, detail?: string) => store.append({kind: 'skip', issue, outcome: `${HOLD_WAITING}#6`, detail});

    it('answers whether the latest waiting row records that taking the label off failed', async () => {
      await wait(1, 'removeLabel 500 busy');
      await wait(2, 'comment 500 busy');
      await wait(3);
      await wait(4, 'removeLabel 500 busy');
      await wait(4);
      await wait(5);
      await wait(5, 'removeLabel 502 busy; comment 502 busy | alert failed: down');
      expect(await Promise.all([1, 2, 3, 4, 5].map(issue => store.holdKeptLabel(issue)))).toEqual([true, false, false, false, true]);
    });

    it('reads only waiting rows of the issue', async () => {
      await wait(1, 'removeLabel 500 busy');
      await store.append({kind: 'skip', issue: 1, outcome: OUTCOME_PENDING});
      await store.append({kind: 'skip', issue: 2, outcome: `${HOLD_GATE}deploy`, detail: 'removeLabel 500 busy'});
      expect(await store.holdKeptLabel(1)).toBe(true);
      expect(await store.holdKeptLabel(2)).toBe(false);
      expect(await store.holdKeptLabel(9)).toBe(false);
    });
  });

  describe('countFires', () => {
    it('counts the started fires of the routines given, strictly after the moment, a retry once', async () => {
      const count = store.countFires?.bind(store);
      if(!count) throw new Error('the store has no countFires');
      await store.append(fire());
      await store.append(fire({routine: 'run-s', issue: 8}));
      await store.append(fire({ref: 'pr#3', issue: undefined}));
      await store.append(fire({outcome: OUTCOME_REJECTED}));
      await store.append(fire({outcome: OUTCOME_RETRIED}));
      await store.append(fire({routine: 'other'}));
      await store.append({kind: 'skip', issue: 7, routine: 'run-m', outcome: OUTCOME_FIRED});
      await store.append(finish());
      expect(await count(['run-m', 'run-s'], EARLIER())).toBe(3);
      expect(await count(['run-s'], EARLIER())).toBe(1);
      expect(await count([], EARLIER())).toBe(0);
      expect(await count(['run-m', 'run-s'], LATER())).toBe(0);
      const at = (await rows()).find(row => row.routine === 'run-s')?.created_at ?? '';
      await backdate(MINUTE_MS);
      const moved = Date.parse(at) - MINUTE_MS;
      expect(await count(['run-s'], new Date(moved - 1))).toBe(1);
      expect(await count(['run-s'], new Date(moved))).toBe(0);
    });
  });

  describe('reclaim', () => {
    it('claims again, once, a delivery whose row carries the outcome, as a new pending claim', async () => {
      const reclaim = store.reclaim?.bind(store);
      if(!reclaim) throw new Error('the store has no reclaim');
      await store.claim('m-1');
      await store.complete('m-1', {kind: 'skip', ref: 'pr#20', outcome: 'merge deferred', detail: '#7: 502'});
      await backdate(HOUR_MS);
      const before = Date.now();
      expect(await reclaim('m-1', 'merge deferred')).toBe(true);
      expect(await reclaim('m-1', 'merge deferred')).toBe(false);
      const [row] = await rows();
      expect(row).toMatchObject({delivery_id: 'm-1', outcome: OUTCOME_PENDING});
      expect(Date.parse(row.created_at)).toBeGreaterThanOrEqual(before - MINUTE_MS);
      expect(await store.expireStalePending(new Date(Date.now() + HOUR_MS))).toBe(0);
    });

    it('refuses a row of another outcome, and a delivery never claimed', async () => {
      const reclaim = store.reclaim?.bind(store);
      if(!reclaim) throw new Error('the store has no reclaim');
      await store.claim('m-1');
      await store.complete('m-1', {kind: 'skip', ref: 'pr#20', outcome: 'merge failed'});
      expect(await reclaim('m-1', 'merge deferred')).toBe(false);
      expect(await reclaim('m-2', 'merge deferred')).toBe(false);
      expect(await rows()).toMatchObject([{delivery_id: 'm-1', outcome: 'merge failed'}]);
    });
  });

  describe('releaseTookLabel', () => {
    const wait = (issue: number) => store.append({kind: 'skip', issue, outcome: `${HOLD_WAITING}#6`, detail: 'removeLabel 500 busy'});
    const row = (issue: number, outcome: string) => store.append({kind: 'skip', ref: releaseRef(issue), outcome});

    it('answers whether the latest release since the hold took the label, not a failed one', async () => {
      await wait(1);
      expect(await store.releaseTookLabel(1)).toBe(false);
      await row(1, OUTCOME_RELEASING);
      await row(1, 'unblock failed');
      expect(await store.releaseTookLabel(1)).toBe(true);
      await row(1, OUTCOME_RELEASE_FAILED);
      expect(await store.releaseTookLabel(1)).toBe(false);
      await row(1, OUTCOME_RELEASING);
      expect(await store.releaseTookLabel(1)).toBe(true);
    });

    it('starts over at a newer hold, and reads only the releases of the issue', async () => {
      await row(1, OUTCOME_RELEASING);
      expect(await store.releaseTookLabel(1)).toBe(false);
      await wait(1);
      await row(2, OUTCOME_RELEASING);
      expect(await store.releaseTookLabel(1)).toBe(false);
      await row(1, OUTCOME_RELEASING);
      await wait(1);
      expect(await store.releaseTookLabel(1)).toBe(false);
      expect(await store.releaseTookLabel(9)).toBe(false);
    });
  });
});

describe('the ordering of events', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM events');
  });

  it('is the same in SQL and in TypeScript: by moment, then by id within the same moment', async () => {
    const at = '2026-12-08T10:00:00.000Z';
    for(const created of [at, at, '2026-12-08T09:59:59.999Z', '2026-12-08T10:00:00.001Z']) {
      await env.DB.prepare("INSERT INTO events (kind, outcome, created_at) VALUES ('skip', 'x', ?)").bind(created).run();
    }
    const rows = (await env.DB.prepare('SELECT * FROM events').all<EventRow>()).results;
    const {results} = await env.DB.prepare(`SELECT l.id AS later, r.id AS earlier FROM events l, events r WHERE ${laterThanSql('l', 'r')}`).all<{later: number; earlier: number;}>();
    const inSql = results.map(pair => `${pair.later}>${pair.earlier}`).sort();
    const inTs = rows.flatMap(l => rows.filter(r => byEventOrder(eventOrderOf(l), eventOrderOf(r)) > 0).map(r => `${l.id}>${r.id}`)).sort();
    expect(inSql).toHaveLength(6);
    expect(inTs).toEqual(inSql);
    const [first, second] = rows;
    expect(byEventOrder(eventOrderOf(second), eventOrderOf(first))).toBeGreaterThan(0);
    expect(byEventOrder(eventOrderOf(first), eventOrderOf(first))).toBe(0);
  });

  it('reads a row as its id and moment', () => {
    expect(eventOrderOf({id: 4, created_at: '2026-12-08T10:00:00.000Z'} as EventRow)).toEqual({id: 4, createdAt: '2026-12-08T10:00:00.000Z'});
  });

  it('refuses an alias that is not an SQL identifier', () => {
    expect(() => laterThanSql('l; DROP TABLE events', 'r')).toThrow(/not an SQL identifier/);
    expect(() => laterThanSql('l', '')).toThrow(/not an SQL identifier/);
  });
});
