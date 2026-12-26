/**
 * Tests for the display-only thinking compression helper.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/compact-thinking.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
	DEFAULT_THINKING_PREVIEW_CHARS,
	compactThinking,
	resolveThinkingPreviewChars,
} from "../extensions/shared/compact-thinking.ts";

test("short thinking is flattened but kept intact", () => {
	assert.equal(compactThinking("  first line\n\nsecond line  "), "first line second line");
});

test("empty thinking stays empty", () => {
	assert.equal(compactThinking(" \n\t "), "");
});

test("long thinking is truncated at a word boundary with a hidden-char marker", () => {
	const input = `${"word ".repeat(100)}end`;
	const output = compactThinking(input, 60);

	assert.ok(output.endsWith(" chars)"));
	assert.ok(output.includes("… (+"));
	assert.ok(output.length < input.length);
	assert.ok(!output.includes("  "));
	// The last visible word is complete, not sliced mid-word.
	const prefix = output.split("…")[0]!;
	assert.ok(input.startsWith(prefix));
	assert.ok(prefix.endsWith("word"));
});

test("truncation is idempotent for streaming prefixes", () => {
	const input = "The user asks about compaction behavior. ".repeat(20);
	const first = compactThinking(input, 100);
	const second = compactThinking(input, 100);
	assert.equal(first, second);
});

test("preview budget resolution honors off and clamps values", () => {
	assert.equal(resolveThinkingPreviewChars({}), DEFAULT_THINKING_PREVIEW_CHARS);
	assert.equal(resolveThinkingPreviewChars({ PI_COMPACT_THINKING: "off" }), null);
	assert.equal(resolveThinkingPreviewChars({ PI_THINKING_PREVIEW_CHARS: "10" }), 40);
	assert.equal(resolveThinkingPreviewChars({ PI_THINKING_PREVIEW_CHARS: "99999" }), 4000);
	assert.equal(resolveThinkingPreviewChars({ PI_THINKING_PREVIEW_CHARS: "120" }), 120);
	assert.equal(resolveThinkingPreviewChars({ PI_THINKING_PREVIEW_CHARS: "nope" }), DEFAULT_THINKING_PREVIEW_CHARS);
});
