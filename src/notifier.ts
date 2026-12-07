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
 * The detail a row keeps, with the alert's failure appended when there was one.
 * @param detail - The row's own detail
 * @param result - How the alert went
 * @returns The detail to store
 */
export function withNotifyFailure(detail: string | undefined, result: NotifyResult): string | undefined {
  if(result.ok) return detail;
  const failure = `alert failed: ${result.error ?? 'unknown'}`;
  return detail ? `${detail} | ${failure}` : failure;
}
