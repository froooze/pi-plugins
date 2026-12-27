/**
 * Tests for extensions/shared/pi-goal.ts — read-only detection of a focused
 * pi-goal-x goal from the session branch and its active goal file.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/pi-goal.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	hasFocusedPiGoal,
	isPiGoalActiveOnBranch,
	latestPiGoalFocus,
	parsePiGoalFileMeta,
} from "../extensions/shared/pi-goal.ts";

function focusEntry(goalId: string | null, extra: Record<string, unknown> = {}) {
	return {
		type: "custom",
		customType: "pi-goal-focus",
		data: { version: 1, focusedGoalId: goalId, reason: goalId ? "created" : "completed", ...extra },
	};
}

function legacyStateEntry(goal: Record<string, unknown>) {
	return { type: "custom", customType: "pi-goal-state", data: { version: 3, goal } };
}

function goalFile(meta: Record<string, unknown>) {
	return `${JSON.stringify({ version: 3, ...meta }, null, 2)}\n\n# Goal Prompt\n\nDo the thing.\n`;
}

test("latestPiGoalFocus picks the newest focus entry, including explicit unfocus", () => {
	assert.equal(latestPiGoalFocus([]), undefined);
	const entries = [focusEntry("g1"), { type: "message" }, focusEntry("g2")];
	assert.deepEqual(latestPiGoalFocus(entries), { goalId: "g2", storageRoot: undefined });
	assert.equal(hasFocusedPiGoal(entries), true);

	const cleared = [...entries, focusEntry(null)];
	const focus = latestPiGoalFocus(cleared);
	assert.equal(focus?.goalId, null);
	assert.equal(hasFocusedPiGoal(cleared), false);
});

test("latestPiGoalFocus records an external storageRoot", () => {
	const focus = latestPiGoalFocus([focusEntry("g1", { storageRoot: "/tmp/goals" })]);
	assert.deepEqual(focus, { goalId: "g1", storageRoot: "/tmp/goals" });
});

test("legacy pi-goal-state is a fallback only when no focus entry exists", () => {
	const legacy = [legacyStateEntry({ id: "old", status: "active", autoContinue: true })];
	assert.deepEqual(latestPiGoalFocus(legacy), { goalId: "old", status: "active", autoContinue: true });
	assert.equal(hasFocusedPiGoal(legacy), true);

	const completed = [legacyStateEntry({ id: "old", status: "complete" })];
	assert.equal(latestPiGoalFocus(completed)?.goalId, null);
	assert.equal(hasFocusedPiGoal(completed), false);

	// A real focus entry (even an explicit null) supersedes legacy state.
	assert.equal(hasFocusedPiGoal([legacyStateEntry({ id: "old", status: "active" }), focusEntry(null)]), false);
	assert.equal(hasFocusedPiGoal([legacyStateEntry({ id: "old", status: "complete" }), focusEntry("new")]), true);
});

test("parsePiGoalFileMeta reads the leading JSON header and normalizes status", () => {
	const parsed = parsePiGoalFileMeta(goalFile({ id: "g1", status: "active", autoContinue: true }));
	assert.deepEqual(parsed, { id: "g1", status: "active", autoContinue: true });
	assert.equal(parsePiGoalFileMeta(goalFile({ id: "g1", status: "paused" }))?.status, "paused");
	assert.equal(parsePiGoalFileMeta(goalFile({ id: "g1", status: "blocked" }))?.status, "blocked");
	assert.equal(parsePiGoalFileMeta(goalFile({ id: "g1", status: "budget_limited" }))?.status, "budget_limited");
	assert.equal(parsePiGoalFileMeta(goalFile({ id: "g1", status: "complete" }))?.status, "complete");
	assert.equal(parsePiGoalFileMeta(goalFile({ id: "g1", status: "weird" }))?.status, "active");
	assert.equal(parsePiGoalFileMeta("not json"), undefined);
	assert.equal(parsePiGoalFileMeta("{bad json}"), undefined);
});

test("isPiGoalActiveOnBranch reads the active goal file from the default root", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-goal-test-"));
	try {
		const goals = join(cwd, ".pi", "goals");
		mkdirSync(goals, { recursive: true });
		writeFileSync(join(goals, "active_goal_1_g1.md"), goalFile({ id: "g1", status: "active", autoContinue: true }));
		const branch = [focusEntry("g1")];
		assert.equal(isPiGoalActiveOnBranch(branch, cwd), true);

		writeFileSync(join(goals, "active_goal_1_g1.md"), goalFile({ id: "g1", status: "paused", autoContinue: false }));
		assert.equal(isPiGoalActiveOnBranch(branch, cwd), false);

		assert.equal(isPiGoalActiveOnBranch([focusEntry("missing")], cwd), false);
		assert.equal(isPiGoalActiveOnBranch([focusEntry(null)], cwd), false);
		assert.equal(isPiGoalActiveOnBranch([], cwd), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("isPiGoalActiveOnBranch honors an external storageRoot and legacy status", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-goal-root-"));
	try {
		writeFileSync(join(root, "active_goal_1_g2.md"), goalFile({ id: "g2", status: "active", autoContinue: true }));
		assert.equal(isPiGoalActiveOnBranch([focusEntry("g2", { storageRoot: root })], "/nonexistent-cwd"), true);

		const legacy = [legacyStateEntry({ id: "g3", status: "active", autoContinue: true })];
		assert.equal(isPiGoalActiveOnBranch(legacy, "/nonexistent-cwd"), true);
		const pausedLegacy = [legacyStateEntry({ id: "g3", status: "paused", autoContinue: false })];
		assert.equal(isPiGoalActiveOnBranch(pausedLegacy, "/nonexistent-cwd"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
