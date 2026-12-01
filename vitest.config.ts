import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Two projects: runtime-agnostic code (Garmin client, tools, MCP server) runs in Node;
// the Worker with OAuth runs in workerd with local KV (test/worker/).
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          include: ['test/**/*.test.ts'],
          exclude: ['test/worker/**'],
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            // Test values override anything in .dev.vars: tests never use real secrets.
            miniflare: {
              bindings: {
                GARMIN_API_KEY: 'test-api-key-not-real',
                GITHUB_CLIENT_ID: 'test-github-client-id',
                GITHUB_CLIENT_SECRET: 'test-github-client-secret',
                ALLOWED_GITHUB_USER_ID: '1001',
              },
            },
          }),
        ],
        test: {
          name: 'worker',
          include: ['test/worker/**/*.test.ts'],
        },
      },
    ],
  },
});
