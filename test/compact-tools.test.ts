/**
 * Tests for the one-line tool-call summary helpers.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/compact-tools.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
	displayToolPath,
	formatToolStatus,
	summarizeToolCall,
} from "../extensions/shared/compact-tools.ts";

test("bash summaries collapse the command onto one line", () => {
	const summary = summarizeToolCall("bash", { command: "cd /tmp && ls\nls -la" });
	assert.equal(summary.label, "Shell");
	assert.equal(summary.detail, "cd /tmp && ls ls -la");
});

test("read summaries relativize paths and include line ranges", () => {
	const summary = summarizeToolCall("read", { file_path: "/work/src/a.ts", offset: 10, limit: 5 }, "/work");
	assert.equal(summary.label, "Read");
	assert.equal(summary.detail, "src/a.ts:10-14");
});

test("edit/write summaries show the path and edit count", () => {
	assert.deepEqual(summarizeToolCall("edit", { path: "/work/a.ts", edits: [{}, {}] }, "/work"), {
		label: "Edit",
		detail: "a.ts (+2 edits)",
	});
	assert.deepEqual(summarizeToolCall("write", { path: "/work/a.ts" }, "/work"), {
		label: "Write",
		detail: "a.ts",
	});
});

test("search/find/list summaries name pattern and location", () => {
	assert.deepEqual(summarizeToolCall("grep", { pattern: "foo", path: "/work/src" }, "/work"), {
		label: "Search",
		detail: "foo in src",
	});
	assert.deepEqual(summarizeToolCall("find", { pattern: "*.ts", path: "/work" }, "/work"), {
		label: "Find",
		detail: "*.ts in .",
	});
	assert.deepEqual(summarizeToolCall("ls", { path: "/work/src" }, "/work"), {
		label: "List",
		detail: "src",
	});
});

test("unknown tools fall back to their first useful argument or JSON", () => {
	assert.deepEqual(summarizeToolCall("todo", { todos: [{ id: 1 }], action: "set" }), {
		label: "Todo",
		detail: "set",
	});
	assert.deepEqual(summarizeToolCall("custom", { x: 1 }), { label: "custom", detail: '{"x":1}' });
});

test("tool status formats running, ok duration, and failure", () => {
	assert.deepEqual(formatToolStatus({ isPartial: true }), { symbol: "…", text: "running" });
	assert.deepEqual(formatToolStatus({ isError: true, durationMs: 1200 }), { symbol: "✗", text: "failed" });
	assert.deepEqual(formatToolStatus({ durationMs: 42900 }), { symbol: "✓", text: "42.9s" });
	assert.deepEqual(formatToolStatus({}), { symbol: "✓", text: "" });
});

test("path display keeps outside-cwd paths readable", () => {
	assert.equal(displayToolPath("/etc/hosts", "/work"), "/etc/hosts");
});
