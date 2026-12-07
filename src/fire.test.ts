import {describe, expect, it, vi} from 'vitest';
import {fireRoutine} from './fire';

const target = {url: 'https://routines.example/fire/executor', token: 'token-1'};

describe('fireRoutine', () => {
  it('posts the text with the bearer token and answers the session URL', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({claude_code_session_url: 'https://claude.ai/code/session-1'}), {status: 200}));
    const result = await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ok: true, status: 200, sessionUrl: 'https://claude.ai/code/session-1'});
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(target.url);
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer token-1',
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json'
    });
    expect(JSON.parse(init.body as string)).toEqual({text: '#12'});
  });

  it('answers ok without a session URL when the routine gives none', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', {status: 200}));
    expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: true, status: 200, sessionUrl: undefined});
  });

  it('answers a refusal with its status and the first 500 characters of its body', async () => {
    const fetchImpl = vi.fn(async () => new Response('a'.repeat(500) + 'b'.repeat(100), {status: 429}));
    expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: false, status: 429, error: 'a'.repeat(500)});
  });

  it('answers status 0 when the request throws', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: false, status: 0, error: 'Error: network down'});
  });

  it('answers ok when an accepted body is empty or not JSON: the run started', async () => {
    for(const body of ['', 'not json', 'null']) {
      const fetchImpl = vi.fn(async () => new Response(body, {status: 200}));
      expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: true, status: 200, sessionUrl: undefined});
    }
  });

  it('leaves out a session URL that is not a cloud session', async () => {
    for(const url of ['https://evil.example/x', 'https://claude.ai/other/x', 'https://claude.ai/code/a b']) {
      const fetchImpl = vi.fn(async () => new Response(JSON.stringify({claude_code_session_url: url}), {status: 200}));
      expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: true, status: 200, sessionUrl: undefined});
    }
  });

  it('leaves out a session URL that is not a string', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({claude_code_session_url: 42}), {status: 200}));
    expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: true, status: 200, sessionUrl: undefined});
  });
  it('answers ok when the body of an accepted fire fails to read', async () => {
    const response = new Response('{}', {status: 200});
    response.text = async () => {
      throw new Error('connection reset');
    };
    const fetchImpl = vi.fn(async () => response);
    expect(await fireRoutine(target, '#12', fetchImpl as unknown as typeof fetch)).toEqual({ok: true, status: 200, sessionUrl: undefined});
  });

  it('keeps the status of a refusal whose body fails to read, or is empty', async () => {
    const response = new Response('', {status: 503});
    response.text = async () => {
      throw new Error('connection reset');
    };
    expect(await fireRoutine(target, '#12', (async () => response) as unknown as typeof fetch)).toEqual({ok: false, status: 503, error: 'HTTP 503'});
    expect(await fireRoutine(target, '#12', (async () => new Response('', {status: 401})) as unknown as typeof fetch)).toEqual({ok: false, status: 401, error: 'HTTP 401'});
  });
});
