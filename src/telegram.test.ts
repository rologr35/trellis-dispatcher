import {describe, expect, it} from 'vitest';
import {consoleNotifier} from './notifier';
import {TELEGRAM_TEXT_LIMIT, TELEGRAM_TIMEOUT_MS, telegramFromEnv, telegramNotifier} from './telegram';
import {recordingFetch} from './testing';

const TOKEN = '123456:secret-token';
const PATH = `/bot${TOKEN}/sendMessage`;

describe('telegramNotifier', () => {
  it('posts the text to the chat as plain text with link previews off, and answers ok on a 2xx', async () => {
    const fetch = recordingFetch([{method: 'POST', path: PATH, body: {ok: true, result: {}}}]);
    expect(await telegramNotifier({token: TOKEN, chatId: '-100', fetch}).send('#7 run-m: stopped')).toEqual({ok: true});
    expect(fetch.requests).toEqual([{
      url: `https://api.telegram.org${PATH}`,
      method: 'POST',
      body: JSON.stringify({chat_id: '-100', text: '#7 run-m: stopped', link_preview_options: {is_disabled: true}})
    }]);
  });

  it('calls fetch with no this, as a Worker global fetch needs', async () => {
    const fetch = recordingFetch([{path: PATH, body: {ok: true}}]);
    const strict = function(this: unknown, ...args: Parameters<typeof fetch>) {
      if(this !== undefined) throw new TypeError('Illegal invocation');
      return fetch(...args);
    } as typeof fetch;
    expect(await telegramNotifier({token: TOKEN, chatId: '1', fetch: strict}).send('x')).toEqual({ok: true});
  });

  it('cuts a text over the limit to one of the limit, ending with an ellipsis', async () => {
    const fetch = recordingFetch([{path: PATH, body: {ok: true}}]);
    await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send('a'.repeat(TELEGRAM_TEXT_LIMIT + 10));
    const {text} = JSON.parse(fetch.requests[0].body ?? '{}') as {text: string;};
    expect(TELEGRAM_TEXT_LIMIT).toBe(4096);
    expect(text).toHaveLength(TELEGRAM_TEXT_LIMIT);
    expect(text.endsWith('a…')).toBe(true);
  });

  it('keeps a text of the limit whole', async () => {
    const fetch = recordingFetch([{path: PATH, body: {ok: true}}]);
    await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send('a'.repeat(TELEGRAM_TEXT_LIMIT));
    expect((JSON.parse(fetch.requests[0].body ?? '{}') as {text: string;}).text).toBe('a'.repeat(TELEGRAM_TEXT_LIMIT));
  });

  it('drops the high half of a surrogate pair the cut would split', async () => {
    const fetch = recordingFetch([{path: PATH, body: {ok: true}}]);
    await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send(`${'a'.repeat(TELEGRAM_TEXT_LIMIT - 2)}😀😀`);
    const {text} = JSON.parse(fetch.requests[0].body ?? '{}') as {text: string;};
    expect(text).toBe(`${'a'.repeat(TELEGRAM_TEXT_LIMIT - 2)}…`);
  });

  it('answers a refusal with its status and description, cut', async () => {
    const fetch = recordingFetch([{path: PATH, status: 400, body: {ok: false, error_code: 400, description: `Bad Request: chat not found ${'x'.repeat(300)}`}}]);
    const result = await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send('x');
    expect(result.ok).toBe(false);
    expect(result.error?.startsWith('telegram 400 Bad Request: chat not found')).toBe(true);
    expect(result.error).toHaveLength('telegram 400 '.length + 200);
  });

  it('answers a refusal whose body is no JSON object with the body, and one with none with the status alone', async () => {
    const answering = (body: string, status: number) => (async () => new Response(body || null, {status})) as typeof globalThis.fetch;
    expect(await telegramNotifier({token: TOKEN, chatId: '1', fetch: answering('bad gateway', 502)}).send('x')).toEqual({ok: false, error: 'telegram 502 bad gateway'});
    expect(await telegramNotifier({token: TOKEN, chatId: '1', fetch: answering('', 503)}).send('x')).toEqual({ok: false, error: 'telegram 503'});
  });

  it('answers a network failure, never throwing, with no token in the error', async () => {
    const fetch = (async (input: RequestInfo | URL) => {
      throw new TypeError(`fetch failed for ${String(input)}`);
    }) as typeof globalThis.fetch;
    const result = await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send('x');
    expect(result).toEqual({ok: false, error: 'telegram TypeError: fetch failed for https://api.telegram.org/bot***/sendMessage'});
  });

  it('removes the token from a refusal that echoes it', async () => {
    const fetch = recordingFetch([{path: PATH, status: 401, body: {ok: false, description: `Unauthorized ${TOKEN}`}}]);
    expect(await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send('x')).toEqual({ok: false, error: 'telegram 401 Unauthorized ***'});
  });

  it('gives up on a Telegram that hangs, after its timeout, never hanging the alert', async () => {
    const hanging = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
    })) as typeof globalThis.fetch;
    const result = await telegramNotifier({token: TOKEN, chatId: '1', fetch: hanging, timeoutMs: 20}).send('x');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^telegram TimeoutError/);
    expect(TELEGRAM_TIMEOUT_MS).toBe(5000);
  });

  it('removes the token before it cuts the description, so a token across the cut leaves no part', async () => {
    const fetch = recordingFetch([{path: PATH, status: 400, body: {ok: false, description: `${'x'.repeat(190)}${TOKEN}`}}]);
    const result = await telegramNotifier({token: TOKEN, chatId: '1', fetch}).send('x');
    expect(result.error).toBe(`telegram 400 ${'x'.repeat(190)}***`);
  });

  it('trims the token and the chat id it is given, so the URL and the redaction use what is sent', async () => {
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if(String(input) !== `https://api.telegram.org${PATH}` || !String(init?.body).includes('"chat_id":"-100"')) return new Response('{}', {status: 404});
      throw new TypeError(`fetch failed for ${String(input)}`);
    }) as typeof globalThis.fetch;
    expect(await telegramNotifier({token: ` ${TOKEN}\n`, chatId: ' -100 ', fetch}).send('x')).toEqual({ok: false, error: 'telegram TypeError: fetch failed for https://api.telegram.org/bot***/sendMessage'});
  });

  it.each([['token', {token: ' ', chatId: '1'}], ['chat id', {token: TOKEN, chatId: ''}]])('answers not configured with a blank %s, with no request', async (_name, options) => {
    const fetch = recordingFetch();
    expect(await telegramNotifier({...options, fetch}).send('x')).toEqual({ok: false, error: 'telegram not configured'});
    expect(fetch.requests).toEqual([]);
  });
});

describe('telegramFromEnv', () => {
  it('answers consoleNotifier with neither secret', () => {
    expect(telegramFromEnv({}, recordingFetch())).toBe(consoleNotifier);
  });

  it('counts a secret that is not a string as absent', () => {
    expect(telegramFromEnv({TELEGRAM_BOT_TOKEN: 5, TELEGRAM_CHAT_ID: {id: 1}}, recordingFetch())).toBe(consoleNotifier);
  });

  it('answers the Telegram notifier with both', async () => {
    const fetch = recordingFetch([{path: PATH, body: {ok: true}}]);
    expect(await telegramFromEnv({TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '-100'}, fetch).send('x')).toEqual({ok: true});
    expect(fetch.requests).toHaveLength(1);
  });

  it('answers one that is not configured with only one of them', async () => {
    const fetch = recordingFetch();
    for(const env of [{TELEGRAM_BOT_TOKEN: TOKEN}, {TELEGRAM_CHAT_ID: '-100'}, {TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: 7}]) {
      const notifier = telegramFromEnv(env, fetch);
      expect(notifier).not.toBe(consoleNotifier);
      expect(await notifier.send('x')).toEqual({ok: false, error: 'telegram not configured'});
    }
    expect(fetch.requests).toEqual([]);
  });
});
