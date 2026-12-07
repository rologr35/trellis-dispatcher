import {cloudflareTest, readD1Migrations} from '@cloudflare/vitest-pool-workers';
import {defineConfig} from 'vitest/config';

/** The suite that needs a real D1: it runs in the Workers pool, against the migrations of the core. */
const WORKERS_SUITES = ['src/events.test.ts'];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: WORKERS_SUITES
        }
      },
      {
        plugins: [
          cloudflareTest(async () => ({
            miniflare: {
              compatibilityDate: '2026-07-01',
              d1Databases: ['DB'],
              bindings: {TEST_MIGRATIONS: await readD1Migrations('migrations')}
            }
          }))
        ],
        test: {
          name: 'workers',
          include: WORKERS_SUITES
        }
      }
    ]
  }
});
