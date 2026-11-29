import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		// Benchmarks are slow and memory-heavy; they run explicitly with
		// vitest.bench.config.ts so `npm test` stays fast.
		exclude: ["test/**/*.bench.test.ts"],
	},
	resolve: {
		alias: {
			obsidian: path.resolve(import.meta.dirname, "test/obsidian-mock.ts"),
		},
	},
});
