import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["dist/**", "node_modules/**"],
    // The integration suite talks to a remote Neon Postgres (eu-central-1). Round-trip
    // latency makes the vitest defaults (5s test / 10s hook) flake — a heavy beforeAll
    // that seeds a fixture, or a test that chains many API calls, routinely exceeds 5s
    // over the wire even though nothing is wrong. Raise both ceilings so a slow network
    // is never mistaken for a failure.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Each test file opens its own pg Pool. Running files in parallel multiplies the
    // open connections and contends on the (latency-bound) DB, which is the other half
    // of the flake. Serialize file execution: slower wall-clock, but deterministic.
    fileParallelism: false,
  },
});
