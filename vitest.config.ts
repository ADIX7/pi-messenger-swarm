import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Pin PI_CODING_AGENT_DIR to the committed tests/agent-dir so tests never
    // read live config (~/.pi/agent) — see vitest.setup.ts and
    // tests/agent-dir/README.md.
    setupFiles: ['./vitest.setup.ts'],
    env: {
      // The default state root is now central per-project
      // (~/.pi/agent/messenger/projects/<key>). Most tests are written
      // against the project-local layout (<cwd>/.pi/messenger), so pin them
      // to it. Dedicated central-mode tests unset this per-test.
      PI_MESSENGER_LOCAL: '1',
    },
    clearMocks: true,
    restoreMocks: true,
    // The extension graph transitively loads @earendil-works/pi-coding-agent
    // (~21 MB dist) on the first test of a file; under parallel CI load that
    // first load can exceed vitest's 5s default and cascade into later tests.
    testTimeout: 20_000,
  },
});
