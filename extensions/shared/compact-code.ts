/**
 * Display-only compaction for fenced Markdown code blocks.
 *
 * Pi's interactive renderer applies `registerMarkdownTransformer` before
 * drawing assistant Markdown; the session and model context keep the full
 * block. Long fenced blocks are shortened to a preview so the transcript stays
 * readable while the model still receives/records the complete code.
 */

/** Default number of visible lines kept from a fenced code block. */
export const DEFAULT_CODE_PREVIEW_LINES = 8;

const MIN_PREVIEW_LINES = 2;
const MAX_PREVIEW_LINES = 200;

/** Resolve the visible-line budget from env; null disables the transformer. */
export function resolveCodePreviewLines(env: Record<string, string | undefined> = process.env): number | null {
	const mode = env.PI_COMPACT_CODE?.trim().toLowerCase();
	if (mode === "off" || mode === "0" || mode === "false") return null;

	const raw = env.PI_CODE_PREVIEW_LINES?.trim();
	if (!raw) return DEFAULT_CODE_PREVIEW_LINES;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CODE_PREVIEW_LINES;
	return Math.min(MAX_PREVIEW_LINES, Math.max(MIN_PREVIEW_LINES, Math.floor(parsed)));
}

const FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;

/** Fence info strings that mark plain text/output rather than code. */
const NON_CODE_LANGUAGES = new Set(["text", "txt", "plaintext", "plain", "output", "log"]);

function fenceLanguage(info: string): string {
	return info.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
}

function isCodeFence(info: string): boolean {
	const lang = fenceLanguage(info);
	// Untagged fences are commonly pasted tables/logs; only truncate explicit code languages.
	return lang !== "" && !NON_CODE_LANGUAGES.has(lang);
}

/**
 * Shorten fenced code blocks longer than `maxLines`. Idempotent: an already
 * shortened block has at most `maxLines` content lines and is left alone.
 */
export function compactCodeBlocks(markdown: string, maxLines = DEFAULT_CODE_PREVIEW_LINES): string {
	if (maxLines <= 0) return markdown;
	const lines = markdown.split("\n");
	const out: string[] = [];

	for (let i = 0; i < lines.length; i++) {
		const match = lines[i]!.match(FENCE_RE);
		if (!match) {
			out.push(lines[i]!);
			continue;
		}
		const [, indent, fence, info = ""] = match;
		// Plain-text/output and untagged fences are transcript content, not code; leave them intact.
		if (!isCodeFence(info)) {
			out.push(lines[i]!);
			continue;
		}
		const fenceChar = fence![0]!;
		// Find the closing fence: same char, at least as long, only whitespace after.
		let end = -1;
		const closeRe = new RegExp(`^\\s{0,3}${fenceChar === "`" ? "`" : "~"}{${fence!.length},}\\s*$`);
		for (let j = i + 1; j < lines.length; j++) {
			if (closeRe.test(lines[j]!)) {
				end = j;
				break;
			}
		}
		if (end === -1) {
			out.push(lines[i]!);
			continue;
		}
		const content = lines.slice(i + 1, end);
		out.push(lines[i]!);
		if (content.length > maxLines) {
			out.push(...content.slice(0, maxLines));
			out.push(`${indent}${fence}`);
			const hidden = content.length - maxLines;
			out.push(`_… code block truncated: ${hidden} more line${hidden === 1 ? "" : "s"}_`);
		} else {
			out.push(...content);
			out.push(lines[end]!);
		}
		i = end;
	}

	return out.join("\n");
}
