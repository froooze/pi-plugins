/**
 * Tests for the display-only fenced-code-block compaction helper.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/compact-code.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
	DEFAULT_CODE_PREVIEW_LINES,
	compactCodeBlocks,
	resolveCodePreviewLines,
} from "../extensions/shared/compact-code.ts";

test("short fenced blocks are untouched", () => {
	const input = "before\n```ts\nconst x = 1;\nconst y = 2;\n```\nafter";
	assert.equal(compactCodeBlocks(input, 8), input);
});

test("long fenced blocks keep the first N lines and add a notice", () => {
	const code = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
	const input = `before\n\`\`\`ts\n${code}\n\`\`\`\nafter`;
	const output = compactCodeBlocks(input, 4);

	assert.ok(output.includes("before\n```ts\nline 1\nline 2\nline 3\nline 4\n```"));
	assert.ok(output.includes("_… code block truncated: 8 more lines_"));
	assert.ok(output.includes("after"));
	assert.ok(!output.includes("line 12"));
});

test("compaction is idempotent", () => {
	const code = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
	const input = `\`\`\`ts\n${code}\n\`\`\``;
	const once = compactCodeBlocks(input, 5);
	assert.ok(once.includes("25 more lines"));
	assert.equal(compactCodeBlocks(once, 5), once);
});

test("plain-text, output, and untagged fences are never truncated", () => {
	const content = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
	for (const lang of ["", "text", "TEXT", "txt", "plaintext", "plain", "output", "log", "text title=status"]) {
		const input = `\`\`\`${lang}\n${content}\n\`\`\``;
		assert.equal(compactCodeBlocks(input, 4), input, lang);
	}
});

test("supports tilde fences and ignores unclosed fences", () => {
	const long = Array.from({ length: 6 }, (_, i) => `x${i}`).join("\n");
	assert.ok(compactCodeBlocks(`~~~ts\n${long}\n~~~`, 2).includes("4 more lines"));
	assert.equal(compactCodeBlocks("```ts\nno close", 2), "```ts\nno close");
});

test("preview budget resolution honors off and clamps values", () => {
	assert.equal(resolveCodePreviewLines({}), DEFAULT_CODE_PREVIEW_LINES);
	assert.equal(resolveCodePreviewLines({ PI_COMPACT_CODE: "off" }), null);
	assert.equal(resolveCodePreviewLines({ PI_CODE_PREVIEW_LINES: "1" }), 2);
	assert.equal(resolveCodePreviewLines({ PI_CODE_PREVIEW_LINES: "9999" }), 200);
	assert.equal(resolveCodePreviewLines({ PI_CODE_PREVIEW_LINES: "12" }), 12);
});
