/**
 * Tests for the lightweight `/goal` loop's pure helpers.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/goal-loop.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import goalLoop from "../extensions/goal-loop.ts";
import {
	GOAL_CONFIG_DEFAULTS,
	GOAL_STATE_ENTRY,
	buildContinuation,
	buildKickoff,
	buildQuestionContinuation,
	buildRecoveryContinuation,
	formatCheckLine,
	classifyQuestion,
	createGoalState,
	extractAwaitReason,
	hasLiveGoal,
	hasProgressSince,
	isGoalActive,
	latestGoalState,
	latestOpenTodoTasks,
	normalizeGoalState,
	parseGoalConfig,
	parseGoalInput,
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

	const checked = normalizeGoalState({ ...state, check: "  npm test  " });
	assert.equal(checked?.check, "npm test");
	// Legacy shape from the brief acceptance object is still readable.
	assert.equal(normalizeGoalState({ ...state, acceptance: { command: "legacy check" } })?.check, "legacy check");
	assert.equal(normalizeGoalState({ ...state, check: "   " })?.check, undefined);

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
	assert.deepEqual(
		parseGoalConfig({
			enabled: false,
			intervalMs: 0,
			answerQuestions: false,
			maxStalledSpins: 5,
			checkTimeoutMs: 5000,
		}),
		{
			enabled: false,
			intervalMs: 0,
			answerQuestions: false,
			maxStalledSpins: 5,
			checkTimeoutMs: 5000,
		},
	);
	assert.deepEqual(parseGoalConfig({ intervalMs: -1, maxStalledSpins: 0, answerQuestions: "yes", checkTimeoutMs: 0 }), {
		enabled: true,
		intervalMs: GOAL_CONFIG_DEFAULTS.intervalMs,
		answerQuestions: true,
		maxStalledSpins: GOAL_CONFIG_DEFAULTS.maxStalledSpins,
		checkTimeoutMs: GOAL_CONFIG_DEFAULTS.checkTimeoutMs,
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
	assert.match(kickoff, /Do not pause or wait for user input/);
	assert.doesNotMatch(kickoff, /^Awaiting input:/m);

	const continuation = buildContinuation(objective, { stalledSpins: 2 });
	assert.match(continuation, /Refactor the parser/);
	assert.match(continuation, /No tool progress.*2 continuations/);

	const question = buildQuestionContinuation(objective);
	assert.match(question, /Refactor the parser/);
	assert.match(question, /Answer it yourself/);
	assert.match(question, /Do not wait for user input/);

	assert.match(formatCheckLine("npm test").join("\n"), /npm test/);
	assert.match(buildKickoff(objective, { check: "npm test" }), /npm test/);
	assert.match(buildContinuation(objective, { check: "npm test" }), /npm test/);
	assert.match(buildQuestionContinuation(objective, "npm test"), /npm test/);
	assert.match(buildRecoveryContinuation(objective, "run aborted", "npm test"), /npm test/);
});

function todoEntry(tasks: unknown[]) {
	return {
		type: "message",
		message: { role: "toolResult", toolName: "todo", details: { tasks, nextId: 99 } },
	};
}

function setupGoalExtension(config: Record<string, unknown> = { intervalMs: 0, maxStalledSpins: 2 }) {
	const dir = mkdtempSync(join(tmpdir(), "goal-loop-test-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(dir, "goal-loop.json"), JSON.stringify(config), "utf8");
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function>();
	const entries: any[] = [];
	const sent: Array<{ message: string; opts?: unknown }> = [];
	const notices: string[] = [];
	const pi = {
		on(event: string, handler: Function) {
			handlers.set(event, handler);
		},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) });
		},
		sendUserMessage(message: string, opts?: unknown) {
			sent.push({ message, opts });
		},
	};
	goalLoop(pi as any);
	const ctx = {
		mode: "tui",
		hasUI: false,
		cwd: dir,
		isIdle: () => true,
		sessionManager: {
			getSessionId: () => "goal-test-session",
			getBranch: () => entries,
		},
		ui: {
			notify(message: string) {
				notices.push(message);
			},
			setStatus() {},
		},
	};
	return {
		dir,
		entries,
		sent,
		tools,
		commands,
		handlers,
		notices,
		ctx,
		async cleanup() {
			await handlers.get("session_shutdown")?.({}, ctx);
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("latestOpenTodoTasks treats non-completed/deleted statuses as open and uses the latest snapshot", () => {
	const branch = [
		todoEntry([
			{ id: 1, subject: "done", status: "completed" },
			{ id: 2, subject: "pending", status: "pending" },
			{ id: 3, subject: "removed", status: "deleted" },
			{ id: 4, subject: "active", status: "in_progress" },
			{ id: 5, subject: "future", status: "blocked" },
		]),
		{ type: "message", message: { role: "toolResult", toolName: "other", details: { tasks: [] } } },
		todoEntry([{ id: 6, subject: "latest", status: "pending" }]),
	];
	assert.deepEqual(latestOpenTodoTasks(branch), [{ id: 6, subject: "latest", status: "pending" }]);
	assert.deepEqual(latestOpenTodoTasks([]), []);
});

test("parseGoalInput requires one complete objective + check spec and strips outer check quotes", () => {
	assert.deepEqual(parseGoalInput("Ship the parser --check npm test"), {
		objective: "Ship the parser",
		check: "npm test",
	});
	assert.deepEqual(parseGoalInput('Ship it --check "npm test -- --runInBand"'), {
		objective: "Ship it",
		check: "npm test -- --runInBand",
	});
	assert.match(parseGoalInput("Ship it")?.error ?? "", /Usage: \/goal <objective> --check <command>/);
	assert.match(parseGoalInput("Ship it --check")?.error ?? "", /check command is empty/);
	assert.match(parseGoalInput("--check true")?.error ?? "", /objective is empty/);
});

test("buildRecoveryContinuation keeps the objective and reports the failure", () => {
	const message = buildRecoveryContinuation("Ship the parser", "run aborted");
	assert.match(message, /Ship the parser/);
	assert.match(message, /run aborted/);
	assert.match(message, /still active/i);
});

test("complete_goal enforces todos, missing check, failing check, then passes", async () => {
	const h = setupGoalExtension();
	try {
		const passCheck = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
		const failCheck = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`;
		h.entries.push(stateEntry(createGoalState("ship it")));
		h.entries.push(todoEntry([{ id: 1, subject: "write code", status: "in_progress" }]));
		const tool = h.tools.get("complete_goal");
		const refused = await tool.execute("call-1", { summary: "done" }, undefined, undefined, h.ctx);
		assert.match(refused.content[0].text, /not marked complete/i);
		assert.match(refused.content[0].text, /todo task\(s\) are still open/i);
		assert.match(refused.content[0].text, /no check is stored/i);
		assert.equal(latestGoalState(h.entries)?.status, "active");

		h.entries.push(todoEntry([{ id: 1, subject: "write code", status: "completed" }]));
		const noCheck = await tool.execute("call-2", { summary: "done" }, undefined, undefined, h.ctx);
		assert.match(noCheck.content[0].text, /no check is stored/i);
		assert.equal(latestGoalState(h.entries)?.status, "active");

		h.entries.push(stateEntry({ ...createGoalState("ship it"), check: failCheck }));
		const failed = await tool.execute("call-3", { summary: "done" }, undefined, undefined, h.ctx);
		assert.match(failed.content[0].text, /check exited with code 1/i);
		assert.equal(latestGoalState(h.entries)?.status, "active");

		h.entries.push(stateEntry({ ...createGoalState("ship it"), check: passCheck }));
		const done = await tool.execute("call-4", { summary: "done" }, undefined, undefined, h.ctx);
		assert.match(done.content[0].text, /Goal marked complete.*check passed/i);
		assert.equal(done.details.result.ok, true);
		assert.equal(latestGoalState(h.entries)?.status, "complete");
	} finally {
		await h.cleanup();
	}
});

test("/goal starts with objective + check in one command and rejects incomplete specs", async () => {
	const h = setupGoalExtension();
	try {
		const command = h.commands.get("goal");
		await command.handler("ship the parser", h.ctx);
		assert.equal(latestGoalState(h.entries), undefined);
		assert.match(h.notices.at(-1) ?? "", /Usage: \/goal <objective> --check <command>/);

		await command.handler('ship the parser --check "npm test"', h.ctx);
		assert.equal(latestGoalState(h.entries)?.objective, "ship the parser");
		assert.equal(latestGoalState(h.entries)?.check, "npm test");
		assert.match(h.sent.at(-1)?.message ?? "", /npm test/);

		// A malformed replacement must not disturb the active goal.
		await command.handler("replace without check", h.ctx);
		assert.equal(latestGoalState(h.entries)?.objective, "ship the parser");
		assert.equal(latestGoalState(h.entries)?.check, "npm test");
	} finally {
		await h.cleanup();
	}
});

test("/goal check updates and shows the check on an existing goal", async () => {
	const h = setupGoalExtension();
	try {
		h.entries.push(stateEntry(createGoalState("ship it")));
		const command = h.commands.get("goal");
		await command.handler("check echo ok", h.ctx);
		assert.equal(latestGoalState(h.entries)?.check, "echo ok");

		await command.handler("status", h.ctx);
		assert.match(h.notices.at(-1) ?? "", /check: echo ok/);

		await command.handler("check", h.ctx);
		assert.match(h.notices.at(-1) ?? "", /^check: echo ok$/);

		await command.handler("check clear", h.ctx);
		assert.equal(latestGoalState(h.entries)?.check, "echo ok");
		assert.match(h.notices.at(-1) ?? "", /must have a check/i);
	} finally {
		await h.cleanup();
	}
});

test("/goal interval takes minutes and stores milliseconds", async () => {
	const h = setupGoalExtension();
	try {
		const command = h.commands.get("goal");
		await command.handler("interval 5", h.ctx);
		assert.equal(JSON.parse(readFileSync(join(h.dir, "goal-loop.json"), "utf8")).intervalMs, 300_000);
		assert.match(h.notices.at(-1) ?? "", /interval=5min/);

		await command.handler("interval", h.ctx);
		assert.match(h.notices.at(-1) ?? "", /interval=5min/);

		await command.handler("interval 0.5", h.ctx);
		assert.equal(JSON.parse(readFileSync(join(h.dir, "goal-loop.json"), "utf8")).intervalMs, 30_000);

		await command.handler("interval -1", h.ctx);
		assert.match(h.notices.at(-1) ?? "", /Usage: \/goal interval <minutes>/);
	} finally {
		await h.cleanup();
	}
});

test("aborted/error settle keeps goal active and schedules a recovery continuation", async () => {
	const h = setupGoalExtension();
	try {
		h.entries.push(stateEntry(createGoalState("finish the task")));
		h.entries.push(assistantEntry("interrupted", "aborted"));
		await h.handlers.get("agent_settled")?.({ aborted: true }, h.ctx);
		await waitFor(() => h.sent.length > 0);
		assert.equal(latestGoalState(h.entries)?.status, "active");
		assert.match(h.sent[0]?.message ?? "", /recover and continue/i);
		assert.match(h.sent[0]?.message ?? "", /run aborted/);
	} finally {
		await h.cleanup();
	}
});

test("awaiting-input marker never pauses; it continues as a self-answered question", async () => {
	const h = setupGoalExtension();
	try {
		h.entries.push(stateEntry(createGoalState("finish the task")));
		h.entries.push(assistantEntry("Awaiting input: need more compute", "stop"));
		await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
		await waitFor(() => h.sent.length > 0);
		assert.equal(latestGoalState(h.entries)?.status, "active");
		assert.equal(latestGoalState(h.entries)?.awaitingInput, undefined);
		assert.match(h.sent[0]?.message ?? "", /Answer it yourself/);
		assert.match(h.sent[0]?.message ?? "", /Do not wait for user input/);
	} finally {
		await h.cleanup();
	}
});

test("stalled continuations back off but never pause or kill an active goal", async () => {
	const h = setupGoalExtension({ intervalMs: 60_000, maxStalledSpins: 2 });
	try {
		h.entries.push(stateEntry(createGoalState("keep going")));
		h.entries.push(assistantEntry("stopped without tools", "stop"));
		for (let i = 0; i < 5; i++) {
			await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
			assert.equal(latestGoalState(h.entries)?.status, "active");
		}
	} finally {
		await h.cleanup();
	}
});

test("session_start re-arms an active goal; human input revives legacy non-user pauses", async () => {
	const h = setupGoalExtension();
	try {
		h.entries.push(stateEntry(createGoalState("resume after reload")));
		await h.handlers.get("session_start")?.({ reason: "resume" }, h.ctx);
		await waitFor(() => h.sent.length > 0);
		assert.match(h.sent[0]?.message ?? "", /resume after reload/);

		h.entries.push(stateEntry({ ...createGoalState("legacy"), status: "paused", pauseReason: "run aborted" }));
		await h.handlers.get("input")?.({ source: "interactive" }, h.ctx);
		assert.equal(latestGoalState(h.entries)?.status, "active");

		h.entries.push(stateEntry({ ...createGoalState("explicitly paused"), status: "paused", pauseReason: "paused by user" }));
		await h.handlers.get("input")?.({ source: "interactive" }, h.ctx);
		assert.equal(latestGoalState(h.entries)?.status, "paused");
	} finally {
		await h.cleanup();
	}
});
