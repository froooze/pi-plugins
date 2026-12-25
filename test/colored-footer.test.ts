/**
 * Tests for extensions/colored-footer.ts.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/colored-footer.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import coloredFooter, { collectUsageStats } from "../extensions/colored-footer.ts";

test("collectUsageStats sums usage and tracks the latest assistant cache-hit rate", () => {
	const stats = collectUsageStats([
		{ type: "message", message: { role: "user", content: "hi" } },
		{
			type: "message",
			message: {
				role: "assistant",
				usage: {
					input: 100,
					output: 10,
					cacheRead: 300,
					cacheWrite: 600,
					cost: { total: 0.01 },
				},
			},
		},
		{
			type: "message",
			message: {
				role: "assistant",
				usage: {
					input: 50,
					output: 20,
					cacheRead: 50,
					cacheWrite: 0,
					cost: { total: 0.02 },
				},
			},
		},
	]);
	assert.equal(stats.input, 150);
	assert.equal(stats.output, 30);
	assert.equal(stats.cacheRead, 350);
	assert.equal(stats.cacheWrite, 600);
	assert.equal(stats.cost, 0.03);
	assert.equal(stats.latestCacheHitRate, 50);
});

test("footer reuses cached branch totals until the branch leaf changes", () => {
	let leaf = "leaf-1";
	let branchCalls = 0;
	const branch = [
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.1 } },
			},
		},
	];
	let sessionStart: ((event: unknown, ctx: any) => void) | undefined;
	let setFooter: any;
	const pi = {
		on(event: string, handler: (event: unknown, ctx: any) => void) {
			if (event === "session_start") sessionStart = handler;
		},
	};
	coloredFooter(pi as any);
	const ctx = {
		mode: "tui",
		thinkingLevel: "off",
		cwd: "/tmp",
		model: { id: "m", provider: "p", reasoning: false },
		getContextUsage: () => ({ contextWindow: 1000, percent: 10 }),
		sessionManager: {
			getLeafId: () => leaf,
			getBranch: () => {
				branchCalls++;
				return branch;
			},
			getSessionName: () => undefined,
		},
		ui: {
			setFooter(factory: any) {
				setFooter = factory;
			},
		},
	};
	sessionStart?.({}, ctx);
	const footer = setFooter(
		{ requestRender() {} },
		{ fg: (_color: string, text: string) => text },
		{
			onBranchChange: () => () => {},
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			getGitBranch: () => undefined,
		},
	);
	try {
		footer.render(120);
		footer.render(120);
		assert.equal(branchCalls, 1, "same leaf should not rescan the branch per render");

		leaf = "leaf-2";
		branch.push({
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, cost: { total: 0.2 } },
			},
		});
		footer.render(120);
		assert.equal(branchCalls, 2, "new leaf should recompute once");
	} finally {
		footer.dispose?.();
	}
});
