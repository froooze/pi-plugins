/**
 * oppi-tools — port the useful tool behaviors from `huggingface/oppi`
 * (https://github.com/huggingface/oppi, Apache-2.0) into this package.
 *
 * This does NOT adopt oppi's replacement system prompt or its four-tool-only
 * world. It keeps Pi's prompts, tools, extensions, and MCP/codemode setup, and
 * overrides only the execution details that paid off on the Harness Leaderboard
 * trajectories:
 *
 *   bash   - default timeout (PI_BASH_TIMEOUT, 300s), stated in the tool
 *            description and on timeout; background jobs (`cmd &`, nohup,
 *            setsid, daemons) survive a timeout because output goes to a file
 *            (never a pipe) and the timeout SIGINTs the group (background jobs
 *            ignore it) before SIGKILLing only foreground members; long output
 *            keeps 1/3 head + 2/3 tail on line boundaries with the full output
 *            saved to a file (PI_MAX_OUTPUT_CHARS, default 12000); CR progress
 *            bars are collapsed to their last frame.
 *   read   - image notices name the file (`Image /app/chart.png [image/png]`).
 *   edit   - returns the changed lines (Pi's own diff, capped) instead of a
 *            bare success message.
 *   write  - reports lines and bytes written.
 *
 * The bash implementation honours Pi's `shellPath` and `shellCommandPrefix`
 * settings and exposes the same PI_* session environment as the built-in tool.
 *
 * Env:
 *   PI_OPPI_TOOLS=off|0|false       disable all overrides
 *   PI_BASH_TIMEOUT=<seconds>       default bash timeout (300)
 *   PI_MAX_OUTPUT_CHARS=<chars>     bash output cap (12000)
 *   PI_BASH_OUTPUT_DIR=<dir>        full-output directory (<tmp>/pi-bash-output; old logs pruned)
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getAgentDir,
	getShellConfig,
	SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MAX_TIMEOUT_S = 24 * 3600;
const EDIT_SNIPPET_CHARS = 3_000;
const KILL_GRACE_MS = 2_000;
const WIN = process.platform === "win32";

export interface OppiToolsConfig {
	timeoutS: number;
	maxOutputChars: number;
	outputDir: string;
	editSnippetChars: number;
	killGraceMs: number;
}

function envPositiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): OppiToolsConfig {
	return {
		timeoutS: Math.min(envPositiveNumber(env, "PI_BASH_TIMEOUT", 300), MAX_TIMEOUT_S),
		maxOutputChars: envPositiveNumber(env, "PI_MAX_OUTPUT_CHARS", 12_000),
		outputDir: env.PI_BASH_OUTPUT_DIR?.trim() || join(tmpdir(), "pi-bash-output"),
		editSnippetChars: EDIT_SNIPPET_CHARS,
		killGraceMs: KILL_GRACE_MS,
	};
}

export function isDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.PI_OPPI_TOOLS?.trim().toLowerCase();
	return value === "off" || value === "0" || value === "false" || value === "none";
}

// ---------------------------------------------------------------------------
// Pure formatting helpers
// ---------------------------------------------------------------------------

/** Lines the way `wc -l` counts complete text lines; empty string is 0. */
export function countLines(text: string): number {
	if (text === "") return 0;
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Keep what a terminal would show: text after the last carriage return per line. */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

/**
 * Keep about `limit` chars: 1/3 head + 2/3 tail, cut on line boundaries when
 * possible, with a marker naming the omitted range and the full-output file.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;

	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;

	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
		tailStart = text.length - tailBudget;
	} else {
		tailStart += 1;
	}

	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const omittedChars = tailStart - headEnd;
	const totalLines = countLines(text);
	const firstOmitted = Math.min(totalLines, countLines(head) + 1);
	const lastOmitted = Math.max(firstOmitted, totalLines - countLines(tail));
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${lastOmitted} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

export function formatSeconds(seconds: number): string {
	if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
	const total = Math.round(seconds);
	return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

export function formatEditText(path: string, edits: number, diff: string, snippetChars: number): string {
	const snippet =
		diff.length > snippetChars ? `${diff.slice(0, snippetChars)}\n[... diff cut; read the file to see the rest]` : diff;
	return `Edited ${path} (${edits} replacement${edits === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet ? `\n${snippet}` : ""}`;
}

export function formatWriteText(path: string, content: string): string {
	const lines = countLines(content);
	return `Wrote ${path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).`;
}

export function labelImageNotice(text: string, path: string): string {
	if (!text.startsWith("Read image file [")) return text;
	return text.replace(/^Read image file \[/, `Image ${path} [`);
}

// ---------------------------------------------------------------------------
// Process control (Unix: process groups + /proc background detection)
// ---------------------------------------------------------------------------

function sendSignal(pid: number, sig: NodeJS.Signals): void {
	try {
		process.kill(pid, sig);
	} catch {
		// Process already gone.
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry));
			} catch {
				// Process exited while scanning.
			}
		}
		return pids;
	}
	try {
		const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
		return (ps.stdout || "")
			.split("\n")
			.map((line) => line.trim().split(/\s+/).map(Number))
			.filter(([pid, group]) => group === pgid && pid > 0)
			.map(([pid]) => pid);
	} catch {
		return [];
	}
}

const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask

/**
 * A process the shell started with `&`: a non-interactive shell runs
 * asynchronous commands with SIGINT ignored, and an ignored signal stays
 * ignored across exec. Linux only; elsewhere we cannot tell, so false.
 */
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

/** Stop the foreground shell: SIGINT the group (background jobs ignore it), then SIGKILL the rest. */
async function stopForeground(pgid: number, exited: () => boolean, graceMs: number): Promise<void> {
	sendSignal(-pgid, "SIGINT");
	const deadline = Date.now() + graceMs;
	while (!exited() && Date.now() < deadline) await sleep(50);
	for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) sendSignal(pid, "SIGKILL");
	sendSignal(-pgid, "SIGKILL"); // the shell itself
}

/** Windows has no process groups or SIGINT on background jobs: stop the whole tree. */
function killTree(pid: number): void {
	const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
	spawn(taskkill, ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).once("error", () => {});
}

interface ShellSettings {
	shellPath?: string;
	commandPrefix?: string;
}

function readShellSettings(cwd: string): ShellSettings {
	try {
		const settings = SettingsManager.create(cwd);
		return { shellPath: settings.getShellPath(), commandPrefix: settings.getShellCommandPrefix() };
	} catch {
		return {};
	}
}

function withAgentBin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	try {
		const binDir = join(getAgentDir(), "bin");
		const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
		const current = env[pathKey] ?? "";
		const entries = current.split(delimiter).filter(Boolean);
		if (!entries.includes(binDir)) env[pathKey] = [binDir, current].filter(Boolean).join(delimiter);
	} catch {
		// Keep the inherited environment if agent-dir resolution fails.
	}
	return env;
}

function buildShellEnv(ctx: any): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = withAgentBin({ ...process.env });
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (!ctx) return env;
	try {
		const sessionManager = ctx.sessionManager;
		const sessionId = sessionManager?.getSessionId?.();
		if (sessionId) env.PI_SESSION_ID = sessionId;
		const sessionFile = sessionManager?.getSessionFile?.();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (ctx.model?.provider) env.PI_PROVIDER = ctx.model.provider;
		if (ctx.model?.id) env.PI_MODEL = ctx.model.id;
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	} catch {
		// Context shape is best-effort.
	}
	return env;
}

// ---------------------------------------------------------------------------
// Bash execution
// ---------------------------------------------------------------------------

let runCounter = 0;

/** Never read more than this from a single command output file. */
const MAX_OUTPUT_READ_BYTES = 8 * 1024 * 1024;
/** Read the whole file for normal commands up to this floor / 4x the display cap. */
const MIN_PREVIEW_READ_BYTES = 64 * 1024;
/** Saved full-output logs older than this are pruned. */
export const OUTPUT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Total saved full-output bytes kept in one output directory. */
export const OUTPUT_DIR_MAX_BYTES = 200 * 1024 * 1024;
/** Never size-prune files touched this recently (a command may still be writing). */
const OUTPUT_PROTECT_MS = 5 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const lastPruneAt = new Map<string, number>();

function readFdRange(fd: number, position: number, length: number): string {
	if (length <= 0) return "";
	const chunks: Buffer[] = [];
	let remaining = length;
	let offset = position;
	while (remaining > 0) {
		const size = Math.min(remaining, 64 * 1024);
		const buf = Buffer.allocUnsafe(size);
		let n = 0;
		try {
			n = readSync(fd, buf, 0, size, offset);
		} catch {
			break;
		}
		if (n <= 0) break;
		chunks.push(n === size ? buf : buf.subarray(0, n));
		remaining -= n;
		offset += n;
	}
	return Buffer.concat(chunks).toString("utf8");
}

interface OutputPreview {
	head: string;
	tail: string;
	bounded: boolean;
	totalBytes: number;
}

/**
 * Read at most MAX_OUTPUT_READ_BYTES from a command log. Outputs that could
 * actually be displayed in full are read whole; oversized logs only get a
 * bounded head/tail preview (the full log stays on disk for the model to grep).
 */
function readOutputBounded(path: string, maxOutputChars: number): OutputPreview {
	let totalBytes = 0;
	try {
		totalBytes = statSync(path).size;
	} catch {
		return { head: "", tail: "", bounded: false, totalBytes: 0 };
	}
	const softLimit = Math.min(
		Math.max(maxOutputChars * 4 + 4096, MIN_PREVIEW_READ_BYTES),
		MAX_OUTPUT_READ_BYTES,
	);
	if (totalBytes <= softLimit) {
		try {
			return { head: readFileSync(path, "utf8"), tail: "", bounded: false, totalBytes };
		} catch {
			return { head: "", tail: "", bounded: false, totalBytes };
		}
	}

	const headChars = Math.ceil(maxOutputChars / 3);
	const tailChars = Math.max(0, maxOutputChars - headChars);
	const maxHeadBytes = Math.min(
		Math.max(headChars * 4 + 1024, 4096),
		Math.floor(MAX_OUTPUT_READ_BYTES / 2),
	);
	const maxTailBytes = Math.min(
		Math.max(tailChars * 4 + 1024, 4096),
		MAX_OUTPUT_READ_BYTES - maxHeadBytes,
	);
	const headBytes = Math.min(maxHeadBytes, Math.floor(totalBytes / 2));
	const tailBytes = Math.min(maxTailBytes, totalBytes - headBytes);

	let head = "";
	let tail = "";
	try {
		const fd = openSync(path, "r");
		try {
			head = readFdRange(fd, 0, headBytes);
			tail = readFdRange(fd, totalBytes - tailBytes, tailBytes);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Keep whatever was read; the full log is still on disk.
	}
	return { head, tail, bounded: true, totalBytes };
}

function formatBoundedOutput(preview: OutputPreview, limit: number, fullPath: string | undefined): string {
	const headText = collapseCarriageReturns(preview.head);
	const tailText = collapseCarriageReturns(preview.tail);
	const headBudget = Math.floor(limit / 3);
	const tailBudget = Math.max(0, limit - headBudget);
	let head = headText.slice(0, headBudget);
	const lastNewline = head.lastIndexOf("\n");
	if (lastNewline >= headBudget / 2) head = head.slice(0, lastNewline + 1);
	let tail = tailBudget > 0 ? tailText.slice(-tailBudget) : "";
	const firstNewline = tail.indexOf("\n");
	if (firstNewline !== -1 && firstNewline < tailBudget / 2) tail = tail.slice(firstNewline + 1);
	const where = fullPath
		? ` Full output (${preview.totalBytes} bytes): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `[... output truncated (${preview.totalBytes} bytes total).${where} ...]\n`;
	return head + (head === "" || head.endsWith("\n") ? "" : "\n") + marker + tail;
}

/** Move a large log to its durable `.full.log` path; returns the path still available. */
function saveFullOutput(outputFile: string): string {
	const snapshot = outputFile.replace(/\.log$/, ".full.log");
	try {
		copyFileSync(outputFile, snapshot); // snapshot: background jobs may still append to the original
		try {
			unlinkSync(outputFile);
		} catch {}
		return snapshot;
	} catch {
		return outputFile;
	}
}

export interface PruneOutputDirOptions {
	now?: number;
	maxAgeMs?: number;
	maxBytes?: number;
	protectMs?: number;
}

export interface PruneOutputDirResult {
	removed: number;
	bytesFreed: number;
}

/** Remove old `run-*.log` files and enforce a total-size cap in an output directory. */
export function pruneOutputDir(dir: string, options: PruneOutputDirOptions = {}): PruneOutputDirResult {
	const now = options.now ?? Date.now();
	const maxAgeMs = options.maxAgeMs ?? OUTPUT_RETENTION_MS;
	const maxBytes = options.maxBytes ?? OUTPUT_DIR_MAX_BYTES;
	const protectMs = options.protectMs ?? OUTPUT_PROTECT_MS;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return { removed: 0, bytesFreed: 0 };
	}
	const files: { path: string; size: number; mtimeMs: number }[] = [];
	for (const name of names) {
		if (!/^run-.*\.log$/.test(name)) continue;
		const path = join(dir, name);
		try {
			const stat = statSync(path);
			if (!stat.isFile()) continue;
			files.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
		} catch {
			// File vanished between readdir and stat.
		}
	}
	files.sort((a, b) => a.mtimeMs - b.mtimeMs);
	const remove = new Set<string>();
	let liveBytes = 0;
	for (const file of files) {
		if (now - file.mtimeMs > maxAgeMs) remove.add(file.path);
		else liveBytes += file.size;
	}
	for (const file of files) {
		if (liveBytes <= maxBytes) break;
		if (remove.has(file.path) || now - file.mtimeMs < protectMs) continue;
		remove.add(file.path);
		liveBytes -= file.size;
	}
	let removed = 0;
	let bytesFreed = 0;
	for (const file of files) {
		if (!remove.has(file.path)) continue;
		try {
			unlinkSync(file.path);
			removed++;
			bytesFreed += file.size;
		} catch {
			// Another process may have pruned it first.
		}
	}
	return { removed, bytesFreed };
}

function maybePruneOutputDir(dir: string): void {
	const now = Date.now();
	const last = lastPruneAt.get(dir) ?? 0;
	if (now - last < PRUNE_INTERVAL_MS) return;
	lastPruneAt.set(dir, now);
	pruneOutputDir(dir, { now });
}

export interface ShellRunOptions {
	timeoutS: number;
	outputDir: string;
	killGraceMs: number;
	/** Displayed output cap; bounds how much of the log is read into memory. */
	maxOutputChars?: number;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
	shellPath?: string;
}

export interface ShellRunResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	/** Full output when small; head+tail preview when oversized (`outputBounded`). */
	output: string;
	outputHead: string;
	outputTail: string;
	outputBounded: boolean;
	outputBytes: number;
	outputFile: string;
}

export async function runShell(command: string, cwd: string, options: ShellRunOptions): Promise<ShellRunResult> {
	if (options.signal?.aborted) throw new Error("Command aborted");
	mkdirSync(options.outputDir, { recursive: true });
	maybePruneOutputDir(options.outputDir);
	const outputFile = join(
		options.outputDir,
		`run-${process.pid}-${++runCounter}-${randomBytes(4).toString("hex")}.log`,
	);
	const fd = openSync(outputFile, "w");
	const started = Date.now();

	let shell: string;
	let args: string[];
	let commandTransport: string | undefined;
	try {
		const config = getShellConfig(options.shellPath);
		shell = config.shell;
		args = config.args;
		commandTransport = config.commandTransport;
	} catch (error) {
		closeSync(fd);
		try {
			unlinkSync(outputFile);
		} catch {}
		throw error;
	}

	// stdout and stderr go to a file, not a pipe: a background job that keeps
	// the descriptor can write to it forever without blocking this call or
	// getting SIGPIPE when the call returns.
	const viaStdin = commandTransport === "stdin"; // legacy WSL bash.exe mangles -c quoting
	const spawnArgs = viaStdin ? args : [...args, command];
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(shell, spawnArgs, {
			cwd,
			detached: !WIN,
			windowsHide: true,
			stdio: [viaStdin ? "pipe" : "ignore", fd, fd],
			env: options.env ?? process.env,
		});
	} catch (error) {
		try {
			unlinkSync(outputFile);
		} catch {}
		throw error;
	} finally {
		try {
			closeSync(fd);
		} catch {}
	}
	if (viaStdin) child.stdin?.on("error", () => {}).end(command);

	const pgid = child.pid as number;
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});

	const timer = setTimeout(() => {
		timedOut = true;
		if (WIN) killTree(pgid);
		else void stopForeground(pgid, () => exited, options.killGraceMs);
	}, Math.max(1, options.timeoutS * 1000));

	const onAbort = () => {
		aborted = true;
		if (WIN) killTree(pgid);
		else sendSignal(-pgid, "SIGKILL");
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const { code, sig } = await done;
		// Only what was written up to now: background jobs may keep appending.
		const preview = readOutputBounded(outputFile, options.maxOutputChars ?? 12_000);
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			output: preview.bounded ? `${preview.head}\n${preview.tail}` : preview.head,
			outputHead: preview.head,
			outputTail: preview.tail,
			outputBounded: preview.bounded,
			outputBytes: preview.totalBytes,
			outputFile,
		};
	} catch (error) {
		try {
			unlinkSync(outputFile);
		} catch {}
		throw error;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}

export function makeBashTool(cwd: string, config: OppiToolsConfig = loadConfig()) {
	const base = createBashToolDefinition(cwd);
	const parameters = Type.Object({
		command: Type.String({ description: "Bash command to run" }),
		timeout: Type.Optional(
			Type.Number({ description: `Seconds before the command is stopped (default ${config.timeoutS})` }),
		),
	});
	return {
		...base,
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${config.timeoutS}s unless timeout is set; background jobs (nohup CMD > /tmp/NAME.log 2>&1 &) keep running after the call returns and after you finish. Output over ${config.maxOutputChars} chars keeps the start and end, and the full output is saved to a file.`,
		parameters,
		async execute(
			_id: string,
			params: { command: string; timeout?: number },
			abort: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: any,
		) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(
					`Invalid timeout ${requested}: give a positive number of seconds (default ${config.timeoutS}, max ${MAX_TIMEOUT_S}).`,
				);
			}
			const timeoutS = Math.min(requested ?? config.timeoutS, MAX_TIMEOUT_S);
			const workdir = ctx?.cwd || cwd;
			if (!existsSync(workdir)) throw new Error(`Working directory does not exist: ${workdir}`);

			const settings = readShellSettings(workdir);
			const command = settings.commandPrefix ? `${settings.commandPrefix}\n${params.command}` : params.command;
			const run = await runShell(command, workdir, {
				timeoutS,
				outputDir: config.outputDir,
				killGraceMs: config.killGraceMs,
				maxOutputChars: config.maxOutputChars,
				signal: abort,
				env: buildShellEnv(ctx),
				shellPath: settings.shellPath,
			});

			let output: string;
			let fullPath: string | undefined;
			if (run.outputBounded) {
				fullPath = saveFullOutput(run.outputFile);
				output = formatBoundedOutput(
					{ head: run.outputHead, tail: run.outputTail, bounded: true, totalBytes: run.outputBytes },
					config.maxOutputChars,
					fullPath,
				);
			} else {
				output = collapseCarriageReturns(run.output);
				if (output.length > config.maxOutputChars) {
					fullPath = saveFullOutput(run.outputFile);
					output = truncateMiddle(output, config.maxOutputChars, fullPath).text;
				} else {
					try {
						unlinkSync(run.outputFile);
					} catch {}
				}
			}

			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut) {
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: the command was stopped; ${WIN ? "so were background jobs it started" : "background jobs it started are still running"}. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			} else if (run.exitCode !== 0) {
				notes.push(
					run.exitCode === null
						? run.signal
							? `[killed by ${run.signal}]`
							: "[command failed]"
						: `[exit code ${run.exitCode}]`,
				);
			}
			if (!run.timedOut && !run.aborted && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);

			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			const details: Record<string, unknown> = {
				exitCode: run.exitCode,
				timedOut: run.timedOut,
				aborted: run.aborted,
				seconds: run.seconds,
			};
			if (fullPath) details.fullOutputPath = fullPath;
			return {
				content: [{ type: "text" as const, text }],
				details,
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

// ---------------------------------------------------------------------------
// read / edit / write wrappers
// ---------------------------------------------------------------------------

export function makeReadTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result = await base.execute(id, params, abort, onUpdate, ctx);
			const rawPath = typeof params?.path === "string" ? params.path : "";
			if (!rawPath) return result;
			const content = result.content.map((block: any) =>
				block.type === "text" && typeof block.text === "string"
					? { ...block, text: labelImageNotice(block.text, rawPath) }
					: block,
			);
			return { ...result, content };
		},
	};
}

export function makeEditTool(cwd: string, config: OppiToolsConfig = loadConfig()) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const diff = typeof result.details?.diff === "string" ? result.details.diff : "";
			const distinct = Array.isArray(params?.edits) ? params.edits.length : 1;
			return {
				...result,
				content: [{ type: "text" as const, text: formatEditText(params?.path ?? "file", distinct, diff, config.editSnippetChars) }],
			};
		},
	};
}

export function makeWriteTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content = typeof params?.content === "string" ? params.content : "";
			return {
				...result,
				content: [{ type: "text" as const, text: formatWriteText(params?.path ?? "file", content) }],
			};
		},
	};
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function oppiTools(pi: ExtensionAPI): void {
	if (isDisabled()) return;
	const config = loadConfig();
	const cwd = process.cwd();
	pi.registerTool(makeBashTool(cwd, config) as any);
	pi.registerTool(makeReadTool(cwd) as any);
	pi.registerTool(makeEditTool(cwd, config) as any);
	pi.registerTool(makeWriteTool(cwd) as any);

	pi.registerCommand("oppi-tools", {
		description: "Show oppi-tools overrides and limits",
		handler: async (_args, ctx) => {
			ctx.ui.notify(
				[
					"oppi-tools",
					`bash: timeout ${config.timeoutS}s default (max ${MAX_TIMEOUT_S}s), output cap ${config.maxOutputChars} chars`,
					`output dir: ${config.outputDir}`,
					"overrides: bash, read (image path), edit (diff), write (summary)",
					"disable with PI_OPPI_TOOLS=off",
				].join("\n"),
				"info",
			);
		},
	});
}
