/**
 * Tests for the lightweight `/goal` loop's pure helpers.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/goal-loop.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import goalLoop from "../extensions/goal-loop.ts";
import {
	GOAL_CONFIG_DEFAULTS,
	GOAL_STATE_ENTRY,
	buildContinuation,
	buildKickoff,
	buildQuestionContinuation,
	classifyQuestion,
	createGoalState,
	extractAwaitReason,
	hasLiveGoal,
	hasProgressSince,
	isGoalActive,
	latestGoalState,
	parseGoalConfig,
} from "../extensions/shared/goal.ts";

function stateEntry(state: Record<string, unknown>) {
	return { type: "custom", customType: GOAL_STATE_ENTRY, data: state };
}

function assistantEntry(content: unknown, stopReason = "stop") {
	return { type: "message", message: { role: "assistant", content, stopReason } };
}

function toolResultEntry() {
	return { type: "message", message: { role: "toolResult", content: [] } };
}

test("createGoalState / latestGoalState round-trip and validate", () => {
	const state = createGoalState("  ship the feature  ", "2026-01-01T00:00:00.000Z");
	assert.equal(state.objective, "ship the feature");
	assert.equal(state.status, "active");

	const branch = [
		stateEntry({ ...state }),
		{ type: "custom", customType: "unrelated", data: {} },
		stateEntry({ ...state, status: "paused", pauseReason: "waiting", awaitingInput: true }),
	];
	const latest = latestGoalState(branch);
	assert.equal(latest?.status, "paused");
	assert.equal(latest?.pauseReason, "waiting");
	assert.equal(latest?.awaitingInput, true);
	assert.equal(isGoalActive(branch), false);
	assert.equal(hasLiveGoal(branch), true);
	assert.equal(latestGoalState([stateEntry({ objective: "   " })]), undefined);
	assert.equal(latestGoalState([stateEntry({ objective: "x", status: "weird" })]), undefined);
});

test("goal liveness: active is live, complete/cleared are not", () => {
	const active = [stateEntry(createGoalState("x"))];
	assert.equal(isGoalActive(active), true);
	assert.equal(hasLiveGoal(active), true);

	const complete = [stateEntry({ ...createGoalState("x"), status: "complete" })];
	assert.equal(isGoalActive(complete), false);
	assert.equal(hasLiveGoal(complete), false);

	const cleared = [stateEntry({ ...createGoalState("x"), status: "cleared" })];
	assert.equal(isGoalActive(cleared), false);
	assert.equal(hasLiveGoal(cleared), false);
});

test("parseGoalConfig defaults and validates fields", () => {
	assert.deepEqual(parseGoalConfig(null), GOAL_CONFIG_DEFAULTS);
	assert.deepEqual(parseGoalConfig({ enabled: false, intervalMs: 0, answerQuestions: false, maxStalledSpins: 5 }), {
		enabled: false,
		intervalMs: 0,
		answerQuestions: false,
		maxStalledSpins: 5,
	});
	assert.deepEqual(parseGoalConfig({ intervalMs: -1, maxStalledSpins: 0, answerQuestions: "yes" }), {
		enabled: true,
		intervalMs: GOAL_CONFIG_DEFAULTS.intervalMs,
		answerQuestions: true,
		maxStalledSpins: GOAL_CONFIG_DEFAULTS.maxStalledSpins,
	});
});

test("classifyQuestion: marker is awaiting, trailing question is answerable", () => {
	assert.equal(classifyQuestion(undefined), "none");
	assert.equal(classifyQuestion({ text: "Done.", hasToolCalls: false }), "none");
	assert.equal(classifyQuestion({ text: "Awaiting input: which branch?", hasToolCalls: false }), "awaiting");
	assert.equal(classifyQuestion({ text: "Should I use postgres or sqlite?", hasToolCalls: false }), "answerable");
	assert.equal(
		classifyQuestion({ text: "Which option?\n", hasToolCalls: true }),
		"none",
	);
	assert.equal(extractAwaitReason("blah\nAwaiting input: need API key\nmore"), "need API key");
	assert.equal(extractAwaitReason("Awaiting input:"), "awaiting user input");
});

test("hasProgressSince counts tool results and assistant tool calls, not plain text", () => {
	const entries = [
		assistantEntry([{ type: "text", text: "thinking" }]),
		assistantEntry([{ type: "toolCall", id: "1", name: "bash" }]),
		{ type: "message", message: { role: "user", content: "hi" } },
		assistantEntry("plain answer"),
	];
	assert.equal(hasProgressSince(entries, 0), true);
	assert.equal(hasProgressSince(entries, 2), false);
	assert.equal(hasProgressSince([...entries, toolResultEntry()], 2), true);
});

test("goal command hides the package source tag in autocomplete", () => {
	const commands: Array<{ name: string; options: Record<string, any> }> = [];
	goalLoop({
		on() {},
		registerTool() {},
		registerCommand(name: string, options: Record<string, any>) {
			commands.push({ name, options });
		},
		appendEntry() {},
		sendUserMessage() {},
	} as any);

	const goal = commands.find((cmd) => cmd.name === "goal");
	assert.ok(goal);
	assert.equal(goal.options.hideSourceTag, true);
});

test("continuation prompts include objective, tool guidance, completion, and question policy", () => {
	const objective = "Refactor the parser";
	const kickoff = buildKickoff(objective);
	assert.match(kickoff, /Refactor the parser/);
	assert.match(kickoff, /todo tool/);
	assert.match(kickoff, /complete_goal/);
	assert.match(kickoff, /Awaiting input:/);

	const continuation = buildContinuation(objective, { stalledSpins: 2 });
	assert.match(continuation, /Refactor the parser/);
	assert.match(continuation, /No tool progress.*2 continuations/);

	const question = buildQuestionContinuation(objective);
	assert.match(question, /Refactor the parser/);
	assert.match(question, /Answer it yourself/);
	assert.match(question, /Awaiting input:/);
});
