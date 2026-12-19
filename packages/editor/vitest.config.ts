import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Bundled into the tests so that a test can control the clock awareness timeouts read.
    server: { deps: { inline: ['y-protocols'] } },
  },
});
