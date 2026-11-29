import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Benchmark-only vitest config. vitest.config.ts excludes *.bench.test.ts so
 * the default `npm test` run stays fast; run the benchmarks explicitly with:
 *
 *   NODE_OPTIONS="--expose-gc" npx vitest run --config vitest.bench.config.ts
 */
export default defineConfig({
	test: {
		include: ["test/**/*.bench.test.ts"],
		testTimeout: 120_000,
	},
	resolve: {
		alias: {
			obsidian: path.resolve(import.meta.dirname, "test/obsidian-mock.ts"),
		},
	},
});
