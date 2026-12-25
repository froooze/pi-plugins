/**
 * Tests for extensions/oppi-tools.ts.
 *
 * Run: node --experimental-strip-types --no-warnings --test test/oppi-tools.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	collapseCarriageReturns,
	countLines,
	formatEditText,
	formatSeconds,
	formatWriteText,
	isDisabled,
	labelImageNotice,
	loadConfig,
	makeBashTool,
	makeEditTool,
	makeWriteTool,
	pruneOutputDir,
	truncateMiddle,
	type OppiToolsConfig,
} from "../extensions/oppi-tools.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "oppi-tools-test-"));
}

function testConfig(dir: string, overrides: Partial<OppiToolsConfig> = {}): OppiToolsConfig {
	return {
		timeoutS: 5,
		maxOutputChars: 2_000,
		outputDir: join(dir, "out"),
		editSnippetChars: 3_000,
		killGraceMs: 300,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("countLines matches wc -l semantics and handles empty content", () => {
	assert.equal(countLines(""), 0);
	assert.equal(countLines("a"), 1);
	assert.equal(countLines("a\n"), 1);
	assert.equal(countLines("a\nb"), 2);
	assert.equal(countLines("a\nb\n"), 2);
});

test("collapseCarriageReturns keeps only the last progress frame per line", () => {
	assert.equal(collapseCarriageReturns("10%\r20%\r100%\nnext\r\n"), "100%\nnext\n");
	assert.equal(collapseCarriageReturns("a\r\rb"), "b");
	assert.equal(collapseCarriageReturns("plain\nlines"), "plain\nlines");
});

test("truncateMiddle keeps head and tail on line boundaries with an actionable marker", () => {
	const lines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`);
	const text = `${lines.join("\n")}\n`;
	const result = truncateMiddle(text, 80, "/tmp/full.log");
	assert.equal(result.truncated, true);
	assert.match(result.text, /line-1\n/);
	assert.match(result.text, /line-30\n$/);
	assert.match(result.text, /\[\.\.\. \d+ chars omitted \(lines \d+-\d+ of 30\)\./);
	assert.match(result.text, /Full output \(30 lines\): \/tmp\/full\.log/);
	assert.match(result.text, /grep -n PATTERN \/tmp\/full\.log/);
	assert.match(result.text, /sed -n 'START,ENDp' \/tmp\/full\.log/);
});

test("truncateMiddle is a no-op below the limit", () => {
	const text = "short output";
	assert.deepEqual(truncateMiddle(text, 100), { text, truncated: false });
});

test("formatSeconds: sub-minute seconds, minute rounding and minutes", () => {
	assert.equal(formatSeconds(1.25), "1.3s");
	assert.equal(formatSeconds(59.96), "1m00s");
	assert.equal(formatSeconds(65), "1m05s");
});

test("formatEditText includes replacement count, diff and cut notice", () => {
	const text = formatEditText("a.txt", 2, "-old\n+new", 100);
	assert.match(text, /^Edited a\.txt \(2 replacements\)\. Changed lines \(- old, \+ new\):\n-old\n\+new$/);
	const cut = formatEditText("a.txt", 1, "x".repeat(20), 5);
	assert.match(cut, /diff cut; read the file to see the rest/);
});

test("formatWriteText reports lines and bytes", () => {
	assert.equal(formatWriteText("new.txt", "a\nb\n"), "Wrote new.txt (2 lines, 4 bytes).");
	assert.equal(formatWriteText("one.txt", "one"), "Wrote one.txt (1 line, 3 bytes).");
	assert.equal(formatWriteText("empty.txt", ""), "Wrote empty.txt (0 lines, 0 bytes).");
});

test("labelImageNotice labels only read-image notices with the path", () => {
	assert.equal(labelImageNotice("Read image file [image/png]", "/app/chart.png"), "Image /app/chart.png [image/png]");
	assert.equal(
		labelImageNotice("Read image file [image/png]\nresized", "chart.png"),
		"Image chart.png [image/png]\nresized",
	);
	assert.equal(labelImageNotice("plain text", "a.txt"), "plain text");
});

test("loadConfig reads env overrides with fallbacks and clamp", () => {
	const defaults = loadConfig({});
	assert.equal(defaults.timeoutS, 300);
	assert.equal(defaults.maxOutputChars, 12_000);
	assert.match(defaults.outputDir, /pi-bash-output$/);

	const custom = loadConfig({
		PI_BASH_TIMEOUT: "42",
		PI_MAX_OUTPUT_CHARS: "500",
		PI_BASH_OUTPUT_DIR: "/x/out",
	});
	assert.equal(custom.timeoutS, 42);
	assert.equal(custom.maxOutputChars, 500);
	assert.equal(custom.outputDir, "/x/out");

	const bad = loadConfig({ PI_BASH_TIMEOUT: "-2", PI_MAX_OUTPUT_CHARS: "nope" });
	assert.equal(bad.timeoutS, 300);
	assert.equal(bad.maxOutputChars, 12_000);
});

test("isDisabled honors off/0/false/none", () => {
	for (const value of ["off", "0", "false", "none", " OFF "]) assert.equal(isDisabled({ PI_OPPI_TOOLS: value }), true);
	for (const value of [undefined, "", "on", "1", "true"]) assert.equal(isDisabled({ PI_OPPI_TOOLS: value }), false);
});

// ---------------------------------------------------------------------------
// Tool wrappers
// ---------------------------------------------------------------------------

test("edit override returns the changed lines and preserves details.diff", async () => {
	const dir = tempDir();
	try {
		writeFileSync(join(dir, "a.txt"), "alpha\nbeta\ngamma\n");
		const tool = makeEditTool(dir, testConfig(dir));
		const result = await tool.execute(
			"e1",
			{ path: "a.txt", edits: [{ oldText: "beta", newText: "BETA" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.match(result.content[0].text, /^Edited a\.txt \(1 replacement\)\. Changed lines/);
		assert.match(result.content[0].text, /BETA/);
		assert.ok(typeof result.details?.diff === "string" && result.details.diff.length > 0);
		assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "alpha\nBETA\ngamma\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("write override reports lines and bytes after writing", async () => {
	const dir = tempDir();
	try {
		const tool = makeWriteTool(dir);
		const result = await tool.execute(
			"w1",
			{ path: "new.txt", content: "a\nb\n" },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(result.content[0].text, "Wrote new.txt (2 lines, 4 bytes).");
		assert.equal(readFileSync(join(dir, "new.txt"), "utf8"), "a\nb\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bash override runs commands, collapses CR progress and reports exit status", async () => {
	const dir = tempDir();
	try {
		const tool = makeBashTool(dir, testConfig(dir));
		const ok = await tool.execute(
			"b1",
			{ command: "echo out; echo err >&2; printf '10%%\\r20%%\\r100%%\\n'" },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(ok.isError, false);
		assert.equal(ok.content[0].text, "out\nerr\n100%");

		const fail = await tool.execute("b2", { command: "exit 3" }, undefined, undefined, { cwd: dir });
		assert.equal(fail.isError, true);
		assert.match(fail.content[0].text, /\[exit code 3\]/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bash override saves full output when truncating", async () => {
	const dir = tempDir();
	try {
		const config = testConfig(dir, { maxOutputChars: 90 });
		const tool = makeBashTool(dir, config);
		const result = await tool.execute(
			"b3",
			{ command: 'i=1; while [ "$i" -le 100 ]; do echo "line-$i"; i=$((i+1)); done' },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(result.isError, false);
		const text = result.content[0].text as string;
		assert.match(text, /line-1\n/);
		assert.match(text, /line-100/);
		assert.match(text, /chars omitted/);
		const fullPath = result.details?.fullOutputPath as string;
		assert.ok(fullPath, "full output path stored");
		const full = readFileSync(fullPath, "utf8");
		assert.match(full, /line-1\n/);
		assert.match(full, /line-100\n/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bash timeout stops the foreground but leaves background jobs running", async () => {
	const dir = tempDir();
	let pid = 0;
	try {
		const pidFile = join(dir, "bg.pid");
		const tool = makeBashTool(dir, testConfig(dir));
		const result = await tool.execute(
			"b4",
			{ command: `sleep 5 & echo $! > '${pidFile}'; sleep 10`, timeout: 0.4 },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(result.isError, true);
		assert.equal(result.details?.timedOut, true);
		assert.match(result.content[0].text, /background jobs it started are still running/);
		pid = Number(readFileSync(pidFile, "utf8").trim());
		assert.ok(pid > 0, "background pid recorded");
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		assert.equal(alive, true, "background job should survive the timeout");
	} finally {
		if (pid > 0) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bash override bounds huge output reads and saves the full log", async () => {
	const dir = tempDir();
	try {
		const config = testConfig(dir, { maxOutputChars: 200 });
		const tool = makeBashTool(dir, config);
		const result = await tool.execute(
			"b5",
			{ command: "node -e 'for (let i = 1; i <= 20000; i++) console.log(`line-${i}`)'" },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(result.isError, false);
		const text = result.content[0].text as string;
		assert.match(text, /line-1\n/);
		assert.match(text, /line-20000/);
		assert.match(text, /output truncated \(\d+ bytes total\)/);
		assert.ok(text.length < 1_000, `displayed output should stay bounded, got ${text.length}`);
		const fullPath = result.details?.fullOutputPath as string;
		assert.ok(fullPath, "full output path stored for bounded output");
		const full = readFileSync(fullPath, "utf8");
		assert.match(full, /line-1\n/);
		assert.match(full, /line-20000\n/);
		assert.ok(full.length > 100_000, "full log should hold all output");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pruneOutputDir removes old logs, ignores unrelated files and enforces the size cap", () => {
	const dir = tempDir();
	try {
		const out = join(dir, "out");
		mkdirSync(out, { recursive: true });
		const now = 1_000_000_000_000;
		const old = join(out, "run-1-old.log");
		const oldFull = join(out, "run-2-old.full.log");
		const mid = join(out, "run-3-mid.log");
		const fresh = join(out, "run-4-fresh.log");
		const unrelated = join(out, "notes.txt");
		writeFileSync(old, "a".repeat(100));
		writeFileSync(oldFull, "b".repeat(100));
		writeFileSync(mid, "c".repeat(100));
		writeFileSync(fresh, "d".repeat(100));
		writeFileSync(unrelated, "keep");
		const oldTime = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
		const midTime = (now - 60 * 60 * 1000) / 1000;
		const freshTime = now / 1000;
		utimesSync(old, oldTime, oldTime);
		utimesSync(oldFull, oldTime, oldTime);
		utimesSync(mid, midTime, midTime);
		utimesSync(fresh, freshTime, freshTime);
		utimesSync(unrelated, oldTime, oldTime);

		const byAge = pruneOutputDir(out, { now });
		assert.equal(byAge.removed, 2, "two >7-day logs removed");
		assert.equal(byAge.bytesFreed, 200);
		assert.equal(readFileSync(unrelated, "utf8"), "keep");

		const bySize = pruneOutputDir(out, { now, maxBytes: 100, maxAgeMs: 30 * 24 * 60 * 60 * 1000, protectMs: 0 });
		assert.equal(bySize.removed, 1, "oldest remaining log removed to satisfy cap");
		assert.equal(bySize.bytesFreed, 100);
		assert.equal(readFileSync(fresh, "utf8"), "d".repeat(100), "newest log kept");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
