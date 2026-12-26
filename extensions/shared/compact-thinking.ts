/**
 * Display-only compression for assistant thinking blocks.
 *
 * Pi's interactive renderer applies `registerMarkdownTransformer` to the
 * thinking Markdown before drawing it; the session and model context keep the
 * full text. We collapse whitespace and keep only a short prefix so the
 * transcript shows the gist of the reasoning instead of a wall of italic text.
 *
 * NOTE: this file lives in a subdirectory without an `index.ts`, so pi's
 * extension discovery does not load it as an extension — it is imported by
 * `compact-thinking.ts`.
 */

/** Maximum visible characters in a compressed thinking preview. */
export const DEFAULT_THINKING_PREVIEW_CHARS = 240;

/** Smallest useful preview; prevents `PI_THINKING_PREVIEW_CHARS=1` noise. */
const MIN_PREVIEW_CHARS = 40;

/** Largest preview we allow; beyond this it is no longer compressed. */
const MAX_PREVIEW_CHARS = 4000;

/** Resolve the preview budget from `PI_THINKING_PREVIEW_CHARS`; null disables the transformer. */
export function resolveThinkingPreviewChars(env: Record<string, string | undefined> = process.env): number | null {
	const mode = env.PI_COMPACT_THINKING?.trim().toLowerCase();
	if (mode === "off" || mode === "0" || mode === "false") return null;

	const raw = env.PI_THINKING_PREVIEW_CHARS?.trim();
	if (!raw) return DEFAULT_THINKING_PREVIEW_CHARS;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_THINKING_PREVIEW_CHARS;
	return Math.min(MAX_PREVIEW_CHARS, Math.max(MIN_PREVIEW_CHARS, Math.floor(parsed)));
}

/**
 * Flatten and truncate a thinking block for display. Idempotent, so streaming
 * updates and re-renders converge to the same prefix as the text grows.
 */
export function compactThinking(markdown: string, maxChars = DEFAULT_THINKING_PREVIEW_CHARS): string {
	const normalized = markdown.replace(/\s+/g, " ").trim();
	if (!normalized) return "";
	if (maxChars <= 0 || normalized.length <= maxChars) return normalized;

	// Prefer ending on a word boundary when one exists reasonably close to the cut.
	const limit = Math.max(1, maxChars);
	const slice = normalized.slice(0, limit);
	const lastSpace = slice.lastIndexOf(" ");
	const cut = lastSpace > limit * 0.6 ? slice.slice(0, lastSpace).trimEnd() : slice.trimEnd();
	const hidden = normalized.length - cut.length;
	return `${cut}… (+${hidden} chars)`;
}
