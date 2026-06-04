import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Run test files serially. Several integration tests bind ephemeral ports and
    // share the one TEST_DATABASE_URL (running migrations against it); parallel
    // files would race on port reuse and on CREATE DATABASE / schema_migrations.
    fileParallelism: false,
    // Integration tests that need PostGIS gate themselves on TEST_DATABASE_URL
    // and skip when it is absent, so the pure-unit suite always runs.
  },
});
