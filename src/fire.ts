/** The link of a cloud session, the one host a fire, a finish or a wait may name; any other is dropped. */
const SESSION_URL = /^https:\/\/claude\.ai\/code\/[\w-]{1,100}$/;

/**
 * A session URL as given, when it is a cloud session's.
 * @param value - What a response or a body carried
 * @returns The URL, or undefined for anything else
 */
export function cloudSession(value: unknown): string | undefined {
  return typeof value === 'string' && SESSION_URL.test(value) ? value : undefined;
}

export interface RoutineTarget {
  url: string;
  token: string;
}

export interface FireResult {
  ok: boolean;
  status: number;
  /**
   * The session URL an accepted fire answers, only when it is a cloud session's
   * (`https://claude.ai/code/<id>`): a URL on any other host is dropped, never returned.
   */
  sessionUrl?: string;
  error?: string;
}

/**
 * Starts one run of a routine through its `/fire` endpoint. The text reaches the run inside a
 * `<routine-fire-payload>` block, which the routine's prompt tells it to read.
 * @param target - The routine's fire URL and its bearer token
 * @param text - The run's context: `#<issue>` for the executor, the event in one line for a routine that plans
 * @param fetchImpl - The fetch to use
 * @returns Whether the run started, and its session URL
 */
export async function fireRoutine(target: RoutineTarget, text: string, fetchImpl: typeof fetch): Promise<FireResult> {
  let response: Response;
  try {
    response = await fetchImpl(target.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({text})
    });
  } catch(err) {
    return {
      ok: false,
      status: 0,
      error: String(err)
    };
  }
  // The status decides: a body that fails to read never turns an answer into status 0.
  const body = await response.text().catch(() => '');
  if(!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: body.slice(0, 500) || `HTTP ${response.status}`
    };
  }
  return {
    ok: true,
    status: response.status,
    sessionUrl: sessionUrlOf(body)
  };
}

/**
 * The session URL an accepted fire answers. The run started whatever the body says, so a body that
 * is empty, not JSON or without a string URL leaves the URL out and is never read as a refusal.
 * @param body - The body of the accepted response
 * @returns The URL, or undefined
 */
function sessionUrlOf(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as {claude_code_session_url?: unknown;} | null;
    return cloudSession(parsed?.claude_code_session_url);
  } catch {
    return undefined;
  }
}
