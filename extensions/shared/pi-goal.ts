/**
 * Read-only helpers for detecting a focused `pi-goal-x` goal from the session
 * branch. Kept dependency-free (only node:fs/path) so both todo-reconcile and
 * task-notify can coordinate with the goal extension without importing its
 * implementation.
 *
 * pi-goal-x records its session focus as a custom entry (`pi-goal-focus`) with
 * `{ version: 1, focusedGoalId, reason, storageRoot? }`. Older sessions may
 * only have a legacy `pi-goal-state` entry carrying the goal record/summary.
 * The goal's lifecycle status lives in the active goal file under
 * `<root>/active_goal_*.md`: a leading JSON object followed by Markdown.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const FOCUS_ENTRY = "pi-goal-focus";
const LEGACY_STATE_ENTRY = "pi-goal-state";
const ACTIVE_GOAL_FILE = /^active_goal_.*\.md$/;

export interface PiGoalFocus {
	/** Focused goal id, or null when the session explicitly has no focused goal. */
	goalId: string | null;
	/** Known legacy status, if no focus entry was present. */
	status?: string;
	autoContinue?: boolean;
	/** External goals root recorded by pi-goal-x; default is `<cwd>/.pi/goals`. */
	storageRoot?: string;
}

export interface PiGoalFileMeta {
	id: string;
	status: "active" | "paused" | "blocked" | "budget_limited" | "complete";
	autoContinue: boolean;
}

type BranchEntry = { type?: unknown; customType?: unknown; data?: unknown };

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function safeIdPart(value: string): string {
	return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "goal";
}

/**
 * Latest pi-goal-x focus recorded in the branch. A later `pi-goal-focus` entry
 * always wins (including `focusedGoalId: null` = unfocused). Legacy
 * `pi-goal-state` entries are only consulted when no focus entry exists.
 */
export function latestPiGoalFocus(branch: Iterable<unknown>): PiGoalFocus | undefined {
	const entries = Array.from(branch) as BranchEntry[];
	let legacy: PiGoalFocus | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom") continue;
		if (entry.customType === FOCUS_ENTRY) {
			const data = asRecord(entry.data);
			if (!data) continue;
			const rawId = typeof data.focusedGoalId === "string" ? data.focusedGoalId.trim() : "";
			return {
				goalId: rawId ? safeIdPart(rawId) : null,
				storageRoot: typeof data.storageRoot === "string" && data.storageRoot ? data.storageRoot : undefined,
			};
		}
		if (!legacy && entry.customType === LEGACY_STATE_ENTRY) {
			const goal = asRecord(asRecord(entry.data)?.goal);
			if (!goal) continue;
			const rawStatus = typeof goal.status === "string" ? goal.status : "active";
			const status =
				rawStatus === "complete" || rawStatus === "paused" || rawStatus === "blocked" || rawStatus === "budget_limited"
					? rawStatus
					: "active";
			const id = typeof goal.id === "string" && goal.id.trim() ? safeIdPart(goal.id.trim()) : null;
			legacy = {
				goalId: status === "complete" ? null : id,
				status,
				autoContinue: typeof goal.autoContinue === "boolean" ? goal.autoContinue : undefined,
			};
		}
	}
	return legacy;
}

/** True when the session has a focused pi-goal-x goal (active, paused, or blocked). */
export function hasFocusedPiGoal(branch: Iterable<unknown>): boolean {
	return Boolean(latestPiGoalFocus(branch)?.goalId);
}

/** Index of the brace closing the leading JSON object, or -1. */
function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === "{") depth++;
		else if (char === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Parse the leading JSON metadata object from an active goal file. */
export function parsePiGoalFileMeta(content: string): PiGoalFileMeta | undefined {
	const end = findJsonObjectEnd(content);
	if (end < 0) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(content.slice(0, end + 1));
	} catch {
		return undefined;
	}
	const meta = asRecord(raw);
	if (!meta || typeof meta.id !== "string" || !meta.id.trim()) return undefined;
	const rawStatus = typeof meta.status === "string" ? meta.status : "active";
	const status =
		rawStatus === "complete" || rawStatus === "paused" || rawStatus === "blocked" || rawStatus === "budget_limited"
			? rawStatus
			: "active";
	return { id: meta.id.trim(), status, autoContinue: meta.autoContinue !== false };
}

function findPiGoalMeta(goalId: string, root: string): PiGoalFileMeta | undefined {
	try {
		for (const name of fs.readdirSync(root)) {
			if (!ACTIVE_GOAL_FILE.test(name)) continue;
			let content: string;
			try {
				content = fs.readFileSync(path.join(root, name), "utf8");
			} catch {
				continue;
			}
			const meta = parsePiGoalFileMeta(content);
			if (meta && (meta.id === goalId || safeIdPart(meta.id) === goalId)) return meta;
		}
	} catch {
		// Missing/unreadable root: treat as no active goal.
	}
	return undefined;
}

/**
 * Whether the branch's focused pi-goal-x goal is actively auto-continuing.
 * Reads the active goal file when the focus entry does not carry a legacy
 * status; any failure returns false so callers fall back to normal behavior.
 */
export function isPiGoalActiveOnBranch(branch: Iterable<unknown>, cwd: string): boolean {
	const focus = latestPiGoalFocus(branch);
	if (!focus?.goalId) return false;
	if (focus.status !== undefined) return focus.status === "active" && focus.autoContinue !== false;
	const root = focus.storageRoot || path.resolve(cwd, ".pi/goals");
	const meta = findPiGoalMeta(focus.goalId, root);
	return meta?.status === "active" && meta.autoContinue;
}
