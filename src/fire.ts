export interface RoutineTarget {
  url: string;
  token: string;
}

export interface FireResult {
  ok: boolean;
  status: number;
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
  try {
    const response = await fetchImpl(target.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${target.token}`,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({text})
    });
    const body = await response.text();
    if(!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: body.slice(0, 500)
      };
    }
    const parsed = JSON.parse(body) as {claude_code_session_url?: string;};
    return {
      ok: true,
      status: response.status,
      sessionUrl: parsed.claude_code_session_url
    };
  } catch(err) {
    return {
      ok: false,
      status: 0,
      error: String(err)
    };
  }
}
