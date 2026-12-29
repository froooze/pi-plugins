/**
 * Tests for the session-scoped timer/watcher automation helpers and extension.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/automations.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import automations from "../extensions/automations.ts";
import {
	AUTOMATION_STATE_ENTRY,
	computeNextRun,
	describeAutomation,
	latestAutomationsState,
	normalizeAutomation,
	parseAtMs,
	parseCron,
	parseDurationMs,
	parseExpiresMs,
	parseTriggerMeta,
	nextCronTime,
	formatDuration,
} from "../extensions/shared/automations.ts";

test("parseDurationMs handles compound and bare durations", () => {
	assert.equal(parseDurationMs("500ms"), 500);
	assert.equal(parseDurationMs("30s"), 30_000);
	assert.equal(parseDurationMs("5 minutes"), 300_000);
	assert.equal(parseDurationMs("1h30m"), 5_400_000);
	assert.equal(parseDurationMs("2 days"), 2 * 86_400_000);
	assert.equal(parseDurationMs("1 week"), 7 * 86_400_000);
	assert.equal(parseDurationMs("250"), 250);
	assert.equal(parseDurationMs("0"), undefined);
	assert.equal(parseDurationMs("5 parsecs"), undefined);
	assert.equal(formatDuration(5_400_000), "1h30m");
});

test("parseAtMs handles relative, ISO, and wall-clock times", () => {
	const now = Date.UTC(2026, 0, 5, 10, 0, 0);
	assert.equal(parseAtMs("in 20 minutes", now), now + 20 * 60_000);
	assert.equal(parseAtMs("2026-01-05T10:30:00Z", now), Date.UTC(2026, 0, 5, 10, 30, 0));
	assert.equal(parseAtMs("2026-01-05T11:15:00+01:00", now), Date.UTC(2026, 0, 5, 10, 15, 0));
	assert.equal(parseAtMs("2026-01-05T12:00", now, "UTC"), Date.UTC(2026, 0, 5, 12, 0, 0));
	assert.equal(parseAtMs("not a time", now), undefined);
	assert.equal(parseAtMs("not a time", now, "UTC"), undefined);
	// Impossible calendar dates are rejected rather than rolled over.
	assert.equal(parseAtMs("2026-02-31T09:00", now, "UTC"), undefined);
	assert.equal(parseAtMs("2026-04-31T09:00", now, "UTC"), undefined);
});

test("parseTriggerMeta validates and normalizes triggers", () => {
	const now = 1_000_000;
	const at = parseTriggerMeta({ type: "at", at: "in 1 minute" }, now);
	assert.equal(at.type, "at");
	if (at.type === "at") assert.equal(at.at, now + 60_000);

	const every = parseTriggerMeta({ type: "every", every: "15m" }, now);
	assert.equal(every.type, "every");
	if (every.type === "every") {
		assert.equal(every.everyMs, 900_000);
		assert.equal(every.anchor, now);
	}

	const cron = parseTriggerMeta({ type: "cron", cron: "0 9 * * 1-5", tz: "UTC" }, now);
	assert.deepEqual(cron, { type: "cron", cron: "0 9 * * 1-5", tz: "UTC" });

	const watch = parseTriggerMeta({ type: "watch", path: "src/app.ts" }, now, { cwd: "/work" });
	assert.equal(watch.type, "watch");
	if (watch.type === "watch") assert.equal(watch.path, "/work/src/app.ts");

	assert.throws(() => parseTriggerMeta({ type: "cron", cron: "0 9 * *" }, now), /5 fields/);
	assert.throws(() => parseTriggerMeta({ type: "at", at: "tomorrow-ish" }, now), /Invalid time/);
	assert.throws(() => parseTriggerMeta({ type: "cron", cron: "* * * * *", tz: "Mars/Olympus" }, now), /timezone/);
});

test("every trigger advances strictly past the requested instant", () => {
	const trigger = parseTriggerMeta({ type: "every", every: "1 hour" }, 10_000);
	assert.equal(computeNextRun(trigger, 10_000), 10_000 + 3_600_000);
	assert.equal(computeNextRun(trigger, 10_000 + 3_600_000), 10_000 + 7_200_000);
	assert.equal(computeNextRun(trigger, 10_000 + 3_600_001), 10_000 + 7_200_000);
});

test("cron parsing and nextCronTime", () => {
	const fields = parseCron("0 9 * * 1-5");
	assert.equal(nextCronTime(fields, new Date(2026, 0, 5, 10, 0, 0).getTime()), new Date(2026, 0, 6, 9, 0, 0).getTime());
	// 2026-01-05 is a Monday; Saturday/Sunday are skipped.
	const nextMonday = nextCronTime(fields, new Date(2026, 0, 9, 10, 0, 0).getTime());
	assert.equal(nextMonday, new Date(2026, 0, 12, 9, 0, 0).getTime());

	const utcFields = parseCron("30 8 * * *");
	assert.equal(
		nextCronTime(utcFields, Date.UTC(2026, 0, 5, 8, 30, 0), "UTC"),
		Date.UTC(2026, 0, 6, 8, 30, 0),
	);

	// Both DOM and DOW restricted means OR, standard cron behavior.
	const either = parseCron("0 0 1 * 1");
	const after = Date.UTC(2026, 0, 2, 0, 0, 0); // Friday Jan 2
	const next = nextCronTime(either, after, "UTC");
	assert.equal(next, Date.UTC(2026, 0, 5, 0, 0, 0)); // Monday Jan 5

	assert.throws(() => parseCron("60 * * * *"), /Invalid cron minute/);
	assert.throws(() => parseCron("* * * * * *"), /5 fields/);
});

test("parseExpiresMs handles relative and false/empty values", () => {
	const now = 1_000_000;
	assert.equal(parseExpiresMs("in 8 hours", now), now + 8 * 3_600_000);
	assert.equal(parseExpiresMs(undefined, now), undefined);
	assert.equal(parseExpiresMs("", now), undefined);
	assert.throws(() => parseExpiresMs("whenever", now), /Invalid expires/);
});

test("normalizeAutomation and latestAutomationsState round-trip", () => {
	const auto = normalizeAutomation({
		id: "aut_abc",
		name: "check CI",
		trigger: { type: "every", everyMs: 60_000, anchor: 1000 },
		action: { type: "prompt", prompt: "check CI" },
		status: "active",
		createdAt: 1000,
		updatedAt: 1000,
		runCount: 2,
		nextRunAt: 121_000,
	});
	assert.ok(auto);
	assert.equal(auto?.runCount, 2);
	assert.equal(auto?.trigger.type, "every");

	const branch = [
		{ type: "custom", customType: AUTOMATION_STATE_ENTRY, data: { version: 1, automations: [auto] } },
		{ type: "custom", customType: "unrelated", data: {} },
	];
	const state = latestAutomationsState(branch);
	assert.equal(state.automations.length, 1);
	assert.equal(state.automations[0]?.id, "aut_abc");
	assert.match(describeAutomation(state.automations[0]!), /aut_abc "check CI": every 1m/);

	assert.equal(normalizeAutomation({ id: "x", name: "bad", status: "active" }), undefined);
	assert.equal(latestAutomationsState([]).automations.length, 0);
});

test("extension registers automation tools and command, and creates a timer", async () => {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function>();
	const entries: unknown[] = [];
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
			entries.push({ type: "custom", customType, data });
		},
		sendUserMessage() {},
	};
	automations(pi as any);
	assert.ok(tools.has("automation_create"));
	assert.ok(tools.has("automation_list"));
	assert.ok(tools.has("automation_pause"));
	assert.ok(tools.has("automation_resume"));
	assert.ok(tools.has("automation_delete"));
	assert.ok(tools.has("automation_run"));
	assert.equal(commands.get("automation")?.hideSourceTag, true);

	const ctx = {
		mode: "tui",
		hasUI: false,
		cwd: "/work",
		isIdle: () => true,
		sessionManager: {
			getSessionId: () => "session-1",
			getBranch: () => entries,
		},
	};
	const result = await tools.get("automation_create").execute(
		"call-1",
		{
			name: "reminder",
			trigger: { type: "at", at: "in 5 minutes" },
			action: { type: "prompt", prompt: "check the build" },
		},
		undefined,
		undefined,
		ctx,
	);
	assert.match(result.content[0].text, /Created automation: aut_/);
	const state = latestAutomationsState(entries);
	assert.equal(state.automations.length, 1);
	assert.equal(state.automations[0]?.name, "reminder");
	assert.ok(state.automations[0]?.nextRunAt && state.automations[0].nextRunAt > Date.now());

	const listed = await tools.get("automation_list").execute("call-2", {}, undefined, undefined, ctx);
	assert.match(listed.content[0].text, /reminder/);

	// Pause, resume, and delete keep the session state consistent.
	await tools.get("automation_pause").execute("call-3", { id: state.automations[0]!.id }, undefined, undefined, ctx);
	assert.equal(latestAutomationsState(entries).automations[0]?.status, "paused");
	await tools.get("automation_resume").execute("call-4", { id: state.automations[0]!.id }, undefined, undefined, ctx);
	assert.equal(latestAutomationsState(entries).automations[0]?.status, "active");
	await tools.get("automation_delete").execute("call-5", { id: state.automations[0]!.id }, undefined, undefined, ctx);
	assert.equal(latestAutomationsState(entries).automations.length, 0);

	await handlers.get("session_shutdown")?.({}, ctx);
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out after ${timeoutMs}ms`);
}

function makeHarness(session = "session-1") {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function>();
	const entries: unknown[] = [];
	const messages: Array<{ text: string; options?: unknown }> = [];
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
			entries.push({ type: "custom", customType, data });
		},
		sendUserMessage(text: string, options?: unknown) {
			messages.push({ text, options });
		},
	};
	automations(pi as any);
	const ctx = {
		mode: "tui",
		hasUI: false,
		cwd: process.cwd(),
		isIdle: () => true,
		sessionManager: {
			getSessionId: () => session,
			getBranch: () => entries,
		},
	};
	const state = () => latestAutomationsState(entries);
	const run = (name: string, params: unknown) =>
		tools.get(name).execute("call", params, undefined, undefined, ctx);
	const shutdown = async () => {
		await handlers.get("session_shutdown")?.({}, ctx);
	};
	return { tools, commands, handlers, entries, messages, ctx, state, run, shutdown };
}

test("a timer fires its shell action and records the output", async () => {
	const harness = makeHarness("timer-shell");
	try {
		await harness.run("automation_create", {
			name: "shell-timer",
			trigger: { type: "at", at: "in 40ms" },
			action: { type: "shell", command: `node -e "console.log('automation-ok')"` },
		});
		await waitFor(() => harness.state().automations[0]?.lastRunAt !== undefined);
		const auto = harness.state().automations[0]!;
		assert.equal(auto.lastOutcome, "completed");
		assert.match(auto.lastOutput ?? "", /automation-ok/);
		assert.equal(auto.runCount, 1);
		assert.equal(auto.status, "done");
	} finally {
		await harness.shutdown();
	}
});

test("a timer fires its prompt action into the session", async () => {
	const harness = makeHarness("timer-prompt");
	try {
		await harness.run("automation_create", {
			name: "ping",
			trigger: { type: "at", at: "in 40ms" },
			action: { type: "prompt", prompt: "check the build" },
		});
		await waitFor(() => harness.messages.length > 0);
		assert.match(harness.messages[0]!.text, /\[automation: ping\]/);
		assert.match(harness.messages[0]!.text, /check the build/);
		await waitFor(() => harness.state().automations[0]?.lastOutcome === "completed");
	} finally {
		await harness.shutdown();
	}
});

test("manual run leaves a future `at` automation scheduled", async () => {
	const harness = makeHarness("manual-run");
	try {
		const created = await harness.run("automation_create", {
			name: "later",
			trigger: { type: "at", at: "in 1 hour" },
			action: { type: "prompt", prompt: "later prompt" },
		});
		const id = created.details.automation.id;
		const scheduledFor = harness.state().automations[0]!.nextRunAt;
		await harness.run("automation_run", { id });
		const after = harness.state().automations.find((auto) => auto.id === id)!;
		assert.equal(after.status, "active");
		assert.equal(after.runCount, 1);
		assert.equal(after.nextRunAt, scheduledFor);
		assert.equal(harness.messages.length, 1);
	} finally {
		await harness.shutdown();
	}
});

test("a file watch fires when the watched file changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-automations-watch-"));
	const file = join(dir, "watched.txt");
	writeFileSync(file, "one");
	const harness = makeHarness("watch-change");
	try {
		await harness.run("automation_create", {
			name: "watcher",
			trigger: { type: "watch", path: file },
			action: { type: "prompt", prompt: "file changed" },
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		writeFileSync(file, "two-different");
		await waitFor(() => (harness.state().automations[0]?.runCount ?? 0) >= 1, 4000);
		const auto = harness.state().automations[0]!;
		assert.equal(auto.lastOutcome, "completed");
		assert.equal(auto.status, "active");
		assert.match(harness.messages[0]!.text, /file changed/);
	} finally {
		await harness.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a file watch expires on its own even when the file never changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-automations-expire-"));
	const file = join(dir, "quiet.txt");
	writeFileSync(file, "quiet");
	const harness = makeHarness("watch-expire");
	try {
		await harness.run("automation_create", {
			name: "quiet-watch",
			trigger: { type: "watch", path: file },
			action: { type: "prompt", prompt: "never" },
			expires: "in 150ms",
		});
		assert.equal(harness.state().automations[0]!.status, "active");
		await waitFor(() => harness.state().automations[0]?.status === "done", 2000);
		assert.equal(harness.messages.length, 0);
	} finally {
		await harness.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});
