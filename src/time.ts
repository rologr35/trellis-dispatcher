/**
 * The lengths of time the dispatcher counts in, one definition for every module.
 */
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * How long a claim stays pending before it may expire: past the longest a Worker that claimed it
 * can still be running. A scheduled run has at most 15 minutes of wall time; a webhook request
 * runs while GitHub waits for it and up to 30 seconds of `waitUntil` after it disconnects.
 * Source: https://developers.cloudflare.com/workers/platform/limits/#duration ("Cron Trigger |
 * 15 min", "waitUntil() can extend execution for up to 30 seconds after the response is sent or
 * the client disconnects").
 */
export const MIN_PENDING_AGE_MINUTES = 30;
