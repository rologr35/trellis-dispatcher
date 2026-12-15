import {createDispatcher, D1EventStore, type Deps, type Dispatcher, type DispatcherEnv, envTargets, readConfig, telegramFromEnv} from 'trellis-dispatcher';

/**
 * The smallest Worker that wires the dispatcher: the webhook and the routes on `fetch`, the passes
 * on the cron. Its configuration is the `vars` of `wrangler.jsonc` plus the routines below; its
 * secrets are the Worker's (README, "Secrets"). It adds no hook and alerts to the Worker's log, or to
 * Telegram with its two secrets.
 */

/** The bindings of `wrangler.jsonc`, and the secrets the core reads. */
type Env = DispatcherEnv & {
  DB: D1Database;
  REPOSITORY_OWNER: string;
  REPOSITORY_NAME: string;
  RUN_LABEL: string;
  NOT_READY_LABEL: string;
  LOCALE: string;
  TIME_ZONE: string;
};

/** The routine each class fires. Rename them to your routines; a class with none is skipped. */
const EXECUTOR_ROUTINES = {S: 'executor-s', M: 'executor-m'};

/**
 * The dispatcher of the Worker's configuration.
 * @param env - The bindings
 * @param fetch - The deps' fetch, which the alerts to Telegram go through
 * @returns The dispatcher, or the keys `readConfig` refused
 */
function dispatcherOf(env: Env, fetch: Deps['fetch']): {dispatcher: Dispatcher;} | {invalid: string[];} {
  const result = readConfig({
    repository: {owner: env.REPOSITORY_OWNER, name: env.REPOSITORY_NAME},
    locale: env.LOCALE,
    timeZone: env.TIME_ZONE,
    labels: {run: env.RUN_LABEL, notReady: [env.NOT_READY_LABEL]},
    routines: {executor: EXECUTOR_ROUTINES},
    targets: envTargets
  });
  return 'invalid' in result ? result : {dispatcher: createDispatcher(result.config, {notifier: telegramFromEnv(env, fetch)})};
}

/**
 * What the dispatcher works with: the log in D1, the network, and the clock.
 * @param env - The bindings
 * @returns The deps
 */
function depsOf(env: Env, waitUntil?: (promise: Promise<unknown>) => void): Deps {
  return {store: new D1EventStore(env.DB), fetch: fetch.bind(globalThis), now: () => new Date(), ...waitUntil ? {waitUntil} : {}};
}

export default {
  async fetch(request, env, ctx) {
    const deps = depsOf(env, ctx.waitUntil.bind(ctx));
    const built = dispatcherOf(env, deps.fetch);
    if('invalid' in built) {
      // The keys go to the log only: the answer reaches whoever calls, signed or not.
      console.error(`invalid configuration: ${built.invalid.join(', ')}`);
      return new Response('invalid configuration', {status: 500});
    }
    return built.dispatcher.fetch(request, env, deps);
  },

  async scheduled(controller, env, ctx) {
    const deps = depsOf(env);
    const built = dispatcherOf(env, deps.fetch);
    if('invalid' in built) {
      console.error(`invalid configuration: ${built.invalid.join(', ')}`);
      return;
    }
    ctx.waitUntil(built.dispatcher.scheduled(env, deps, new Date(controller.scheduledTime)));
  }
} satisfies ExportedHandler<Env>;
