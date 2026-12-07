import type {D1Migration} from 'cloudflare:test';

/** The bindings the Workers pool gives `src/events.test.ts` (`vitest.config.ts`, project `workers`). */
declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
