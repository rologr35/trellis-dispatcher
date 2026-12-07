import {afterEach, describe, expect, it, vi} from 'vitest';
import {consoleNotifier, withNotifyFailure} from './notifier';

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
