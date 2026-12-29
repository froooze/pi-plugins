/**
 * Pure helpers for Pi's session-scoped timer/watcher automations.
 *
 * Modelled on OpenCode v2's automation plugin: one-shot `at`, repeating
 * `every`, five-field `cron`, and file `watch` triggers; prompt and shell
 * actions. Pi has no background server, so automations live as custom session
 * entries and are re-armed whenever the session starts.
 */

export const AUTOMATION_STATE_ENTRY = "automations-state";

export type AutomationTrigger =
	| { type: "at"; at: number; tz?: string }
	| { type: "every"; everyMs: number; anchor: number; tz?: string }
	| { type: "cron"; cron: string; tz?: string }
	| { type: "watch"; path: string };

export type AutomationAction =
	| { type: "prompt"; prompt: string }
	| { type: "shell"; command: string };

export type AutomationStatus = "active" | "paused" | "done";

export interface Automation {
	id: string;
	name: string;
	trigger: AutomationTrigger;
	action: AutomationAction;
	status: AutomationStatus;
	createdAt: number;
	updatedAt: number;
	nextRunAt?: number;
	expiresAt?: number;
	runCount: number;
	lastRunAt?: number;
	lastOutcome?: "completed" | "failed" | "skipped";
	lastOutput?: string;
}

export interface AutomationsState {
	version: 1;
	automations: Automation[];
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const CRON_DAY_LIMIT = 366 * 5;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

// ---------------------------------------------------------------------------
// Durations and wall-clock times
// ---------------------------------------------------------------------------

const DURATION_UNIT_MS: Record<string, number> = {
	ms: 1,
	millisecond: 1,
	milliseconds: 1,
	s: 1000,
	sec: 1000,
	secs: 1000,
	second: 1000,
	seconds: 1000,
	m: MINUTE,
	min: MINUTE,
	mins: MINUTE,
	minute: MINUTE,
	minutes: MINUTE,
	h: 60 * MINUTE,
	hr: 60 * MINUTE,
	hrs: 60 * MINUTE,
	hour: 60 * MINUTE,
	hours: 60 * MINUTE,
	d: DAY,
	day: DAY,
	days: DAY,
	w: 7 * DAY,
	week: 7 * DAY,
	weeks: 7 * DAY,
};

/** Parse durations like "10 minutes", "1h30m", "500ms", or a bare millisecond number. */
export function parseDurationMs(input: string): number | undefined {
	const trimmed = input.trim();
	if (!trimmed) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const bare = Number(trimmed);
		return Number.isFinite(bare) && bare > 0 ? Math.floor(bare) : undefined;
	}
	const re = /(\d+(?:\.\d+)?)\s*([a-zA-Z]+)/g;
	let total = 0;
	let consumed = "";
	let match: RegExpExecArray | null;
	while ((match = re.exec(trimmed)) !== null) {
		const unit = match[2].toLowerCase();
		const factor = DURATION_UNIT_MS[unit];
		if (!factor) return undefined;
		total += Number(match[1]) * factor;
		consumed += match[0];
	}
	const normalized = trimmed.replace(/[\s,]+/g, "");
	const normalizedConsumed = consumed.replace(/[\s,]+/g, "");
	if (!normalizedConsumed || normalized !== normalizedConsumed) return undefined;
	if (!Number.isFinite(total) || total <= 0) return undefined;
	return Math.floor(total);
}

export function formatDuration(ms: number): string {
	const abs = Math.max(0, Math.round(ms));
	if (abs < 1000) return `${abs}ms`;
	const units: Array<[number, string]> = [
		[DAY, "d"],
		[60 * MINUTE, "h"],
		[MINUTE, "m"],
		[1000, "s"],
	];
	const parts: string[] = [];
	let rest = abs;
	for (const [size, label] of units) {
		const count = Math.floor(rest / size);
		if (count > 0) {
			parts.push(`${count}${label}`);
			rest -= count * size;
		}
	}
	return parts.length > 0 ? parts.join("") : `${abs}ms`;
}

function validateTimeZone(tz: string | undefined): string | undefined {
	if (!tz) return undefined;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(0);
		return tz;
	} catch {
		return undefined;
	}
}

interface ZonedParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
	let formatter = formatterCache.get(tz);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		formatterCache.set(tz, formatter);
	}
	return formatter;
}

export function zonedParts(ms: number, tz?: string): ZonedParts {
	if (!tz) {
		const date = new Date(ms);
		return {
			year: date.getFullYear(),
			month: date.getMonth() + 1,
			day: date.getDate(),
			hour: date.getHours(),
			minute: date.getMinutes(),
			second: date.getSeconds(),
		};
	}
	const parts = formatterFor(tz).formatToParts(new Date(ms));
	const read = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
	return {
		year: read("year"),
		month: read("month"),
		day: read("day"),
		hour: read("hour") === 24 ? 0 : read("hour"),
		minute: read("minute"),
		second: read("second"),
	};
}

function wallTimeToEpoch(parts: ZonedParts, tz?: string): number {
	const target = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
	if (!tz) {
		return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second).getTime();
	}
	let guess = target;
	for (let i = 0; i < 3; i++) {
		const actual = zonedParts(guess, tz);
		const asUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
		const delta = target - asUtc;
		if (delta === 0) break;
		guess += delta;
	}
	return guess;
}

/** Parse "in 20 minutes", epoch ms, ISO/offset timestamps, or a local/tz wall-clock time. */
export function parseAtMs(input: string | number, now: number, tz?: string): number | undefined {
	if (typeof input === "number") return Number.isFinite(input) ? input : undefined;
	const text = input.trim();
	if (!text) return undefined;
	const relative = /^in\s+(.+)$/i.exec(text);
	if (relative) {
		const duration = parseDurationMs(relative[1]);
		return duration === undefined ? undefined : now + duration;
	}
	// ISO with explicit timezone (Z or ±hh:mm)
	if (/(?:z|[+-]\d{2}:?\d{2})$/i.test(text)) {
		const parsed = Date.parse(text);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	const wall = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
	if (wall) {
		const parts: ZonedParts = {
			year: Number(wall[1]),
			month: Number(wall[2]),
			day: Number(wall[3]),
			hour: wall[4] === undefined ? 0 : Number(wall[4]),
			minute: wall[5] === undefined ? 0 : Number(wall[5]),
			second: wall[6] === undefined ? 0 : Number(wall[6]),
		};
		if (
			parts.month < 1 ||
			parts.month > 12 ||
			parts.day < 1 ||
			parts.day > 31 ||
			parts.hour > 23 ||
			parts.minute > 59 ||
			parts.second > 59
		) {
			return undefined;
		}
		// Reject impossible calendar dates (e.g. Feb 31) instead of letting them roll over.
		const calendar = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
		if (
			calendar.getUTCFullYear() !== parts.year ||
			calendar.getUTCMonth() !== parts.month - 1 ||
			calendar.getUTCDate() !== parts.day
		) {
			return undefined;
		}
		return wallTimeToEpoch(parts, validateTimeZone(tz));
	}
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? parsed : undefined;
}

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

export interface CronFields {
	minute: Set<number>;
	hour: Set<number>;
	dayOfMonth: Set<number>;
	month: Set<number>;
	dayOfWeek: Set<number>;
	minutes: number[];
	hours: number[];
	dayOfMonthRestricted: boolean;
	dayOfWeekRestricted: boolean;
}

function parseCronField(
	field: string,
	min: number,
	max: number,
	label: string,
	normalizeDow = false,
): Set<number> {
	const result = new Set<number>();
	const add = (value: number) => {
		let v = value;
		if (normalizeDow && v === 7) v = 0;
		if (!Number.isInteger(v) || v < min || v > max) {
			throw new Error(`Invalid cron ${label} value: ${value}`);
		}
		result.add(v);
	};
	for (const segment of field.split(",")) {
		const trimmed = segment.trim();
		if (!trimmed) throw new Error(`Invalid cron ${label} field: ${field}`);
		const [rangePart, stepPart] = trimmed.split("/");
		let step = 1;
		if (stepPart !== undefined) {
			if (!/^\d+$/.test(stepPart)) throw new Error(`Invalid cron ${label} step: ${stepPart}`);
			step = Number(stepPart);
			if (step <= 0) throw new Error(`Invalid cron ${label} step: ${stepPart}`);
		}
		let start: number;
		let end: number;
		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (/^\d+$/.test(rangePart)) {
			start = Number(rangePart);
			end = stepPart === undefined ? start : max;
		} else {
			const range = /^(\d+)-(\d+)$/.exec(rangePart);
			if (!range) throw new Error(`Invalid cron ${label} field: ${rangePart}`);
			start = Number(range[1]);
			end = Number(range[2]);
			if (start > end) throw new Error(`Invalid cron ${label} range: ${rangePart}`);
		}
		for (let value = start; value <= end; value += step) add(value);
	}
	if (result.size === 0) throw new Error(`Empty cron ${label} field`);
	return result;
}

export function parseCron(expression: string): CronFields {
	const fields = expression.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error("Cron must have 5 fields: minute hour day-of-month month day-of-week");
	const minute = parseCronField(fields[0], 0, 59, "minute");
	const hour = parseCronField(fields[1], 0, 23, "hour");
	const dayOfMonth = parseCronField(fields[2], 1, 31, "day-of-month");
	const month = parseCronField(fields[3], 1, 12, "month");
	const dayOfWeek = parseCronField(fields[4], 0, 7, "day-of-week", true);
	return {
		minute,
		hour,
		dayOfMonth,
		month,
		dayOfWeek,
		minutes: [...minute].sort((a, b) => a - b),
		hours: [...hour].sort((a, b) => a - b),
		dayOfMonthRestricted: fields[2] !== "*",
		dayOfWeekRestricted: fields[4] !== "*",
	};
}

export function cronMatches(cron: CronFields, parts: ZonedParts): boolean {
	if (!cron.minute.has(parts.minute) || !cron.hour.has(parts.hour) || !cron.month.has(parts.month)) return false;
	const domMatch = cron.dayOfMonth.has(parts.day);
	const dow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
	const dowMatch = cron.dayOfWeek.has(dow);
	if (cron.dayOfMonthRestricted && cron.dayOfWeekRestricted) return domMatch || dowMatch;
	return domMatch && dowMatch;
}

function addCalendarDays(year: number, month: number, day: number, delta: number) {
	const next = new Date(Date.UTC(year, month - 1, day + delta));
	return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

export function nextCronTime(cron: CronFields, after: number, tz?: string): number | undefined {
	const zone = validateTimeZone(tz);
	const start = Math.floor(after / MINUTE) * MINUTE + MINUTE;
	const base = zonedParts(start, zone);
	let date = { year: base.year, month: base.month, day: base.day };
	for (let dayOffset = 0; dayOffset < CRON_DAY_LIMIT; dayOffset++) {
		const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
		const domOk = cron.dayOfMonth.has(date.day);
		const dowOk = cron.dayOfWeek.has(weekday);
		const dateOk =
			cron.month.has(date.month) &&
			(cron.dayOfMonthRestricted && cron.dayOfWeekRestricted ? domOk || dowOk : domOk && dowOk);
		if (dateOk) {
			for (const hour of cron.hours) {
				for (const minute of cron.minutes) {
					const candidate = wallTimeToEpoch(
						{ ...date, hour, minute, second: 0 },
						zone,
					);
					if (candidate <= after) continue;
					// A DST transition can move a wall-clock candidate; verify the actual zone parts.
					const actual = zonedParts(candidate, zone);
					if (cronMatches(cron, actual)) return candidate;
				}
			}
		}
		date = addCalendarDays(date.year, date.month, date.day, 1);
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Triggers and actions
// ---------------------------------------------------------------------------

export function parseTriggerMeta(raw: unknown, now: number, options: { cwd?: string; anchor?: number } = {}): AutomationTrigger {
	const obj = asRecord(raw);
	if (!obj) throw new Error("Trigger must be an object");
	const type = obj.type;
	if (type !== "at" && type !== "every" && type !== "cron" && type !== "watch") {
		throw new Error("Trigger type must be one of: at, every, cron, watch");
	}
	const rawTz = typeof obj.tz === "string" && obj.tz.trim() ? obj.tz.trim() : undefined;
	const tz = rawTz && !validateTimeZone(rawTz) ? undefined : rawTz;
	if (rawTz && !tz) throw new Error(`Invalid timezone: ${rawTz}`);
	if (type === "at") {
		if (typeof obj.at !== "string" && typeof obj.at !== "number") throw new Error("at trigger needs `at`");
		const at = parseAtMs(obj.at, now, tz);
		if (at === undefined) throw new Error(`Invalid time: ${String(obj.at)}`);
		return { type: "at", at, ...(tz ? { tz } : {}) };
	}
	if (type === "every") {
		const durationInput = obj.every;
		if (typeof durationInput !== "string" && typeof durationInput !== "number") {
			throw new Error("every trigger needs `every`, e.g. \"1 hour\"");
		}
		const everyMs =
			typeof durationInput === "number" ? Math.floor(durationInput) : parseDurationMs(durationInput);
		if (!everyMs || everyMs <= 0) throw new Error(`Invalid duration: ${String(durationInput)}`);
		return { type: "every", everyMs, anchor: options.anchor ?? now, ...(tz ? { tz } : {}) };
	}
	if (type === "cron") {
		if (typeof obj.cron !== "string") throw new Error("cron trigger needs `cron`");
		parseCron(obj.cron);
		return { type: "cron", cron: obj.cron.trim(), ...(tz ? { tz } : {}) };
	}
	if (typeof obj.path !== "string" || !obj.path.trim()) throw new Error("watch trigger needs `path`");
	let path = obj.path.trim();
	if (options.cwd && !path.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(path)) {
		path = `${options.cwd.replace(/[\\/]+$/, "")}/${path.replace(/^\.?\//, "")}`;
	}
	return { type: "watch", path };
}

export function parseExpiresMs(input: string | number | undefined, now: number, tz?: string): number | undefined {
	if (input === undefined || input === null || input === "") return undefined;
	const at = parseAtMs(input, now, tz);
	if (at === undefined) throw new Error(`Invalid expires time: ${String(input)}`);
	return at;
}

export function computeNextRun(trigger: AutomationTrigger, after: number): number | undefined {
	switch (trigger.type) {
		case "at":
			return trigger.at;
		case "every": {
			if (trigger.everyMs <= 0) return undefined;
			const k = Math.max(1, Math.floor((after - trigger.anchor) / trigger.everyMs) + 1);
			return trigger.anchor + k * trigger.everyMs;
		}
		case "cron":
			return nextCronTime(parseCron(trigger.cron), after, trigger.tz);
		case "watch":
			return undefined;
	}
}

export function normalizeTrigger(raw: unknown, defaultId?: string): AutomationTrigger | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	const type = obj.type;
	const tz = typeof obj.tz === "string" && validateTimeZone(obj.tz) ? obj.tz : undefined;
	if (type === "at" && isFiniteNumber(obj.at)) return { type: "at", at: obj.at, ...(tz ? { tz } : {}) };
	if (type === "every" && isFiniteNumber(obj.everyMs) && obj.everyMs > 0 && isFiniteNumber(obj.anchor)) {
		return { type: "every", everyMs: obj.everyMs, anchor: obj.anchor, ...(tz ? { tz } : {}) };
	}
	if (type === "cron" && typeof obj.cron === "string") {
		try {
			parseCron(obj.cron);
		} catch {
			return undefined;
		}
		return { type: "cron", cron: obj.cron.trim(), ...(tz ? { tz } : {}) };
	}
	if (type === "watch" && typeof obj.path === "string" && obj.path.trim()) {
		return { type: "watch", path: obj.path.trim() };
	}
	return undefined;
}

export function normalizeAction(raw: unknown): AutomationAction | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	if (obj.type === "prompt" && typeof obj.prompt === "string" && obj.prompt.trim()) {
		return { type: "prompt", prompt: obj.prompt };
	}
	if (obj.type === "shell" && typeof obj.command === "string" && obj.command.trim()) {
		return { type: "shell", command: obj.command };
	}
	return undefined;
}

export function normalizeAutomation(raw: unknown): Automation | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined;
	const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined;
	const trigger = normalizeTrigger(obj.trigger);
	const action = normalizeAction(obj.action);
	if (!id || !name || !trigger || !action) return undefined;
	const status = obj.status === "active" || obj.status === "paused" || obj.status === "done" ? obj.status : undefined;
	if (!status) return undefined;
	const createdAt = isFiniteNumber(obj.createdAt) ? obj.createdAt : Date.now();
	const updatedAt = isFiniteNumber(obj.updatedAt) ? obj.updatedAt : createdAt;
	const runCount = isFiniteNumber(obj.runCount) && obj.runCount >= 0 ? Math.floor(obj.runCount) : 0;
	const lastOutcome =
		obj.lastOutcome === "completed" || obj.lastOutcome === "failed" || obj.lastOutcome === "skipped"
			? obj.lastOutcome
			: undefined;
	return {
		id,
		name,
		trigger,
		action,
		status,
		createdAt,
		updatedAt,
		...(isFiniteNumber(obj.nextRunAt) ? { nextRunAt: obj.nextRunAt } : {}),
		...(isFiniteNumber(obj.expiresAt) ? { expiresAt: obj.expiresAt } : {}),
		runCount,
		...(isFiniteNumber(obj.lastRunAt) ? { lastRunAt: obj.lastRunAt } : {}),
		...(lastOutcome ? { lastOutcome } : {}),
		...(typeof obj.lastOutput === "string" ? { lastOutput: obj.lastOutput } : {}),
	};
}

type BranchEntry = { type?: unknown; customType?: unknown; data?: unknown };

export function latestAutomationsState(branch: Iterable<unknown>): AutomationsState {
	const entries = Array.from(branch) as BranchEntry[];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== AUTOMATION_STATE_ENTRY) continue;
		const raw = asRecord(entry.data);
		const list = raw?.automations;
		if (!Array.isArray(list)) continue;
		const automations = list.flatMap((item) => {
			const normalized = normalizeAutomation(item);
			return normalized ? [normalized] : [];
		});
		return { version: 1, automations };
	}
	return { version: 1, automations: [] };
}

export function describeTrigger(trigger: AutomationTrigger): string {
	switch (trigger.type) {
		case "at":
			return `at ${new Date(trigger.at).toISOString()}`;
		case "every":
			return `every ${formatDuration(trigger.everyMs)}`;
		case "cron":
			return `cron "${trigger.cron}"${trigger.tz ? ` (${trigger.tz})` : ""}`;
		case "watch":
			return `watch ${trigger.path}`;
	}
}

export function describeAction(action: AutomationAction): string {
	return action.type === "prompt" ? `prompt: ${JSON.stringify(action.prompt.slice(0, 80))}` : `shell: ${JSON.stringify(action.command.slice(0, 80))}`;
}

export function describeAutomation(auto: Automation): string {
	const parts = [
		`${auto.id} "${auto.name}": ${describeTrigger(auto.trigger)}`,
		auto.status,
		auto.nextRunAt !== undefined ? `next ${new Date(auto.nextRunAt).toISOString()}` : undefined,
		auto.expiresAt !== undefined ? `expires ${new Date(auto.expiresAt).toISOString()}` : undefined,
		describeAction(auto.action),
	];
	if (auto.lastOutcome) parts.push(`last ${auto.lastOutcome}`);
	if (auto.lastOutput) parts.push(`output: ${JSON.stringify(auto.lastOutput.slice(0, 200))}`);
	return parts.filter(Boolean).join(", ");
}
