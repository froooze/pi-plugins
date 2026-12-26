#!/usr/bin/env node
/**
 * ketch-render — Playwright Firefox sidecar for JS-rendered pages.
 *
 * ketch's built-in browser path is Chromium-only (Go rod/CDP), so this bundle
 * renders JS-heavy pages with Playwright Firefox instead and prints the HTML
 * to stdout; pipe it through `ketch extract` for ketch's markdown pipeline:
 *
 *   node ketch-render.mjs https://example.com \
 *     | ketch extract --url https://example.com --max-chars 6000 --trim
 *
 * Exit codes mirror ketch: 2 validation, 4 upstream/navigation, 5 precondition
 * (Playwright or Firefox is not installed).
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function usage() {
	return [
		"Usage: ketch-render.mjs <url> [options]",
		"",
		"Render a URL with Playwright Firefox and write HTML to stdout. Pipe into `ketch extract`.",
		"",
		"Options:",
		"  --timeout <ms>        navigation timeout in milliseconds (default 30000)",
		"  --user-agent <ua>     override the browser User-Agent",
		"  -h, --help            show this help",
		"",
		"Environment:",
		"  PLAYWRIGHT_BROWSERS_PATH   forwarded to Playwright's browser lookup",
	].join("\n");
}

export function parseArgs(argv) {
	const opts = {
		url: undefined,
		timeout: 30_000,
		userAgent: undefined,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			opts.help = true;
			continue;
		}
		if (arg === "--timeout" || arg.startsWith("--timeout=")) {
			const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
			const parsed = Number(value);
			if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("--timeout must be a positive number of milliseconds");
			opts.timeout = parsed;
			continue;
		}
		if (arg === "--user-agent" || arg.startsWith("--user-agent=")) {
			const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
			if (!value) throw new Error("--user-agent requires a value");
			opts.userAgent = value;
			continue;
		}
		if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
		if (opts.url) throw new Error(`unexpected extra argument: ${arg}`);
		opts.url = arg;
	}
	if (!opts.help) {
		if (!opts.url) throw new Error("missing <url>");
		let parsed;
		try {
			parsed = new URL(opts.url);
		} catch {
			throw new Error(`invalid URL: ${opts.url}`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("URL must use http or https");
	}
	return opts;
}

/**
 * Resolve Playwright from the local project, NODE_PATH, or the global npm root.
 * Playwright is intentionally not a dependency of pi-plugins.
 */
export function loadPlaywright(env = process.env, execPath = process.execPath) {
	const tryBase = (base, direct) => {
		for (const name of ["playwright", "playwright-core"]) {
			try {
				const req = createRequire(join(base, "__ketch_render_resolver__.cjs"));
				return direct ? req(join(base, name)) : req(name);
			} catch {
				// try the next candidate
			}
		}
		return undefined;
	};

	const directBases = [];
	if (env.NODE_PATH) directBases.push(...env.NODE_PATH.split(delimiter).filter(Boolean));
	try {
		const npm = process.platform === "win32" ? "npm.cmd" : "npm";
		const root = execFileSync(npm, ["root", "-g"], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (root) directBases.push(root);
	} catch {
		// npm not available — fall through to normal resolution and node prefix
	}
	// Standard global layout next to the running node binary (e.g. nvm/fnm).
	directBases.push(join(dirname(execPath), "..", "lib", "node_modules"));

	const candidates = [{ base: process.cwd(), direct: false }, ...directBases.map((base) => ({ base, direct: true }))];
	for (const { base, direct } of candidates) {
		const found = tryBase(base, direct);
		if (found) return found;
	}
	throw new Error("Playwright is not installed");
}

function isMissingBrowserError(error) {
	const message = String(error?.message ?? error);
	return /Executable doesn't exist|download new browsers|playwright install|browserType\.launch/i.test(message);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (error) {
		console.error(`[validation] ${error instanceof Error ? error.message : String(error)}\n\n${usage()}`);
		return 2;
	}
	if (opts.help) {
		console.log(usage());
		return 0;
	}

	let playwright;
	try {
		playwright = loadPlaywright(env);
	} catch {
		console.error(
			"[precondition] Playwright is not installed. Install the sidecar dependencies:\n  npm install -g playwright\n  playwright install firefox",
		);
		return 5;
	}

	const browserType = playwright.firefox;
	if (!browserType || typeof browserType.launch !== "function") {
		console.error('[precondition] Playwright does not expose the "firefox" browser type.');
		return 5;
	}

	let browser;
	try {
		browser = await browserType.launch({ headless: true });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (isMissingBrowserError(error)) {
			console.error("[precondition] Playwright Firefox is not installed. Install it with:\n  playwright install firefox");
			return 5;
		}
		console.error(`[upstream] could not launch Playwright Firefox: ${message}`);
		return 4;
	}

	try {
		const context = await browser.newContext(opts.userAgent ? { userAgent: opts.userAgent } : {});
		const page = await context.newPage();
		try {
			await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: opts.timeout });
			await page.waitForLoadState("networkidle", { timeout: Math.min(5_000, opts.timeout) }).catch(() => {});
			const html = await page.content();
			process.stdout.write(html);
			return 0;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[upstream] navigation failed for ${opts.url}: ${message}`);
			return 4;
		} finally {
			await context.close().catch(() => {});
		}
	} finally {
		await browser.close().catch(() => {});
	}
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
	const code = await main();
	process.exitCode = code;
}
