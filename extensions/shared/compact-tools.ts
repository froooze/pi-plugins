/**
 * Human-readable one-line summaries for tool calls.
 *
 * Used by `compact-tools.ts` so a collapsed transcript shows what each tool is
 * doing (`Shell cargo test …`, `Read src/main.rs`, `Edit foo.ts`) instead of a
 * framed command/output panel. Expanded view still delegates to Pi's original
 * tool renderers.
 */
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

export interface ToolSummary {
	/** Short action label, e.g. "Shell", "Read", "Edit". */
	label: string;
	/** One-line detail: command, path, pattern, etc. */
	detail: string;
}

const LABELS: Record<string, string> = {
	bash: "Shell",
	powershell: "Shell",
	read: "Read",
	edit: "Edit",
	write: "Write",
	grep: "Search",
	find: "Find",
	ls: "List",
	todo: "Todo",
	codemode: "Script",
};

const DETAIL_KEYS = [
	"command",
	"file_path",
	"path",
	"pattern",
	"url",
	"query",
	"description",
	"input",
	"code",
	"prompt",
] as const;

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function prop(args: unknown, key: string): unknown {
	return args !== null && typeof args === "object" ? (args as Record<string, unknown>)[key] : undefined;
}

/** Collapse whitespace and cap length so detail stays a single line. */
export function flattenDetail(value: string, maxChars = 200): string {
	const flat = value.replace(/\s+/g, " ").trim();
	if (flat.length <= maxChars) return flat;
	return `${flat.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Display a path relative to cwd when inside it, or ~-shortened otherwise. */
export function displayToolPath(raw: string, cwd?: string): string {
	const home = process.env.HOME || homedir();
	const base = cwd || process.cwd();
	const abs = isAbsolute(raw) ? raw : resolve(base, raw);
	const rel = relative(base, abs);
	if (rel === "") return ".";
	if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
	if (home && (abs === home || abs.startsWith(`${home}/`))) return `~${abs.slice(home.length)}`;
	return raw;
}

function firstStringArg(args: unknown): string | undefined {
	if (typeof args === "string") return args;
	for (const key of DETAIL_KEYS) {
		const value = str(prop(args, key));
		if (value) return value;
	}
	if (args !== null && typeof args === "object") {
		for (const value of Object.values(args as Record<string, unknown>)) {
			const found = str(value);
			if (found) return found;
		}
	}
	return undefined;
}

/** Derive the collapsed one-line label/detail for a tool call. */
export function summarizeToolCall(toolName: string, args: unknown, cwd?: string): ToolSummary {
	const label = LABELS[toolName] ?? toolName;
	const pathArg = str(prop(args, "file_path")) ?? str(prop(args, "path"));

	switch (toolName) {
		case "bash":
		case "powershell": {
			const command = str(prop(args, "command"));
			return { label, detail: command ? flattenDetail(command) : "…" };
		}
		case "read": {
			if (!pathArg) return { label, detail: "…" };
			const offset = prop(args, "offset");
			const limit = prop(args, "limit");
			let range = "";
			if (offset != null || limit != null) {
				const start = typeof offset === "number" ? offset : 1;
				range = typeof limit === "number" ? `:${start}-${start + limit - 1}` : `:${start}`;
			}
			return { label, detail: `${displayToolPath(pathArg, cwd)}${range}` };
		}
		case "edit":
		case "write": {
			if (!pathArg) return { label, detail: "…" };
			const edits = prop(args, "edits");
			const suffix = toolName === "edit" && Array.isArray(edits) && edits.length > 1 ? ` (+${edits.length} edits)` : "";
			return { label, detail: `${displayToolPath(pathArg, cwd)}${suffix}` };
		}
		case "grep": {
			const pattern = str(prop(args, "pattern")) ?? "";
			const where = pathArg ? displayToolPath(pathArg, cwd) : ".";
			return { label, detail: `${flattenDetail(pattern, 80)} in ${where}` };
		}
		case "find": {
			const pattern = str(prop(args, "pattern")) ?? "";
			const where = pathArg ? displayToolPath(pathArg, cwd) : ".";
			return { label, detail: `${flattenDetail(pattern, 80)} in ${where}` };
		}
		case "ls":
			return { label, detail: pathArg ? displayToolPath(pathArg, cwd) : "." };
		case "codemode": {
			const code = str(prop(args, "code")) ?? str(prop(args, "input"));
			return { label, detail: code ? flattenDetail(code.split("\n")[0] ?? code) : "…" };
		}
		default: {
			const first = firstStringArg(args);
			if (first) return { label, detail: flattenDetail(first) };
			if (args && typeof args === "object") {
				const json = JSON.stringify(args);
				if (json && json !== "{}") return { label, detail: flattenDetail(json) };
			}
			return { label, detail: "" };
		}
	}
}

/** One-line result status: running, ok (with duration), or failed. */
export function formatToolStatus(options: {
	isPartial?: boolean;
	isError?: boolean;
	durationMs?: number;
}): { symbol: string; text: string } {
	if (options.isPartial) return { symbol: "…", text: "running" };
	if (options.isError) return { symbol: "✗", text: "failed" };
	if (typeof options.durationMs === "number" && options.durationMs >= 0) {
		const seconds = options.durationMs / 1000;
		const duration =
			seconds < 60
				? `${seconds.toFixed(1)}s`
				: `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
		return { symbol: "✓", text: duration };
	}
	return { symbol: "✓", text: "" };
}
