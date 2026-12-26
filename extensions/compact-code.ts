/**
 * compact-code - shorten long fenced code blocks in assistant output.
 *
 * Tool panels are already previewed by Pi; assistant Markdown code blocks are
 * not. This display-only transformer keeps the first N lines of a long fenced
 * block and replaces the rest with a one-line truncation notice. Full content
 * stays in the session and model context.
 *
 * Config:
 *   PI_COMPACT_CODE=off         disable the transformer
 *   PI_CODE_PREVIEW_LINES=N     visible lines (default 8, clamped 2..200)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { compactCodeBlocks, resolveCodePreviewLines } from "./shared/compact-code.ts";

export default function compactCodeExtension(pi: ExtensionAPI): void {
	const maxLines = resolveCodePreviewLines(process.env);
	if (maxLines === null) return;

	pi.registerMarkdownTransformer(
		(markdown, { messageType }) => {
			if (messageType !== "assistant") return markdown;
			return compactCodeBlocks(markdown, maxLines);
		},
		{ messageTypes: ["assistant"] },
	);
}
