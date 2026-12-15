import {afterEach, describe, expect, it, vi} from 'vitest';
import {afterAnswer, alertFailure, consoleNotifier, withNotifyFailure} from './notifier';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('consoleNotifier', () => {
  it('logs the message and answers ok', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await consoleNotifier.send('#7 run-m: fired')).toEqual({ok: true});
    expect(log).toHaveBeenCalledWith('#7 run-m: fired');
  });
});

describe('withNotifyFailure', () => {
  it('leaves the detail alone after a success', () => {
    expect(withNotifyFailure('PR #9', {ok: true})).toBe('PR #9');
    expect(withNotifyFailure(undefined, {ok: true})).toBeUndefined();
  });

  it('appends the failure to a detail', () => {
    expect(withNotifyFailure('PR #9', {ok: false, error: 'telegram 500'})).toBe('PR #9 | alert failed: telegram 500');
  });

  it('is the failure alone without a detail, and says unknown without an error', () => {
    expect(withNotifyFailure(undefined, {ok: false, error: 'down'})).toBe('alert failed: down');
    expect(withNotifyFailure('', {ok: false})).toBe('alert failed: unknown');
  });
});

describe('alertFailure', () => {
  it('is the one text of a failed alert', () => {
    expect(alertFailure({ok: false, error: 'down'})).toBe('alert failed: down');
    expect(alertFailure({ok: false})).toBe('alert failed: unknown');
  });
});

describe('afterAnswer', () => {
  it('answers at once, sends in order, and logs a failure instead of throwing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sent: string[] = [];
    const background: Promise<unknown>[] = [];
    const notifier = afterAnswer({send: async message => {
      sent.push(message);
      if(message === 'two') throw new Error('boom');
      return message === 'one' ? {ok: false, error: 'down'} : {ok: true};
    }}, promise => void background.push(promise));
    expect(await Promise.all(['one', 'two', 'three'].map(message => notifier.send(message)))).toEqual([{ok: true}, {ok: true}, {ok: true}]);
    await Promise.all(background);
    expect(sent).toEqual(['one', 'two', 'three']);
    expect(errors.mock.calls).toEqual([['alert failed: down'], ['alert failed: Error: boom']]);
    errors.mockRestore();
  });
});
