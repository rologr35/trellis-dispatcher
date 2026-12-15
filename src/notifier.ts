/**
 * Where the dispatcher's alerts go. The core sends plain text and never needs to know the
 * transport: a consumer passes its own (a chat, a mail), and the default writes to the Worker's log.
 */

/** Whether a message went out, and why not. */
export interface NotifyResult {
  ok: boolean;
  error?: string;
}

/** Sends one alert. Never throws: a failure comes back as the result. */
export interface Notifier {
  send(message: string): Promise<NotifyResult>;
}

/** The notifier of a Worker with no transport: the message goes to its log. */
export const consoleNotifier: Notifier = {
  async send(message: string): Promise<NotifyResult> {
    console.log(message);
    return {ok: true};
  }
};

/**
 * The detail a row keeps, with the alert's failure appended when there was one. An alert sent after
 * the answer (`afterAnswer`) never has one: its failure is only logged.
 * @param detail - The row's own detail
 * @param result - How the alert went
 * @returns The detail to store
 */
export function withNotifyFailure(detail: string | undefined, result: NotifyResult): string | undefined {
  if(result.ok) return detail;
  const failure = alertFailure(result);
  return detail ? `${detail} | ${failure}` : failure;
}

/**
 * The one text of an alert that did not go out, for a row and for the log.
 * @param result - How the alert went
 * @returns `alert failed: <why>`
 */
export function alertFailure(result: NotifyResult): string {
  return `alert failed: ${result.error ?? 'unknown'}`;
}

/**
 * Logs an alert that did not go out, in the one line the log keeps for it.
 * @param result - How the alert went
 */
export function logFailedAlert(result: NotifyResult): void {
  if(!result.ok) console.error(alertFailure(result));
}

/**
 * A notifier that answers at once and sends after the answer: each alert goes on one chain, so
 * they reach `notifier` in the order they were sent, and each is handed to `waitUntil` so the
 * runtime keeps the request's background work alive for it. What the send answers, or throws,
 * is only logged: the caller has long gone on, and the result is `{ok: true}`.
 * @param notifier - Where the alerts go
 * @param waitUntil - The runtime's `ctx.waitUntil`
 * @returns The notifier a request that must not wait for its alerts uses
 */
export function afterAnswer(notifier: Notifier, waitUntil: (promise: Promise<unknown>) => void): Notifier {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    async send(message) {
      chain = chain.then(async () => {
        try {
          logFailedAlert(await notifier.send(message));
        } catch(err) {
          logFailedAlert({ok: false, error: String(err)});
        }
      });
      waitUntil(chain);
      return {ok: true};
    }
  };
}
