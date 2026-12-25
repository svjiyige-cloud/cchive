import type { Dict } from "../../types";
import zh from "../zh/landing";

/** English dictionary — key set must mirror zh/landing.ts (satisfies → 漏译编译报错). */
const en = {
	// ── Page title ──
	"landing.title": "CCHive · Download",
	"landing.tagline": "A Claude Code session browser — open, read, and pick up where you left off",
	// iOS is not distributed (matrix = macOS / Windows / Android / Web): the
	// iPhone / iPad main card points at the web version instead of an installer.
	"landing.web.title": "Use it in your browser",
	"landing.web.desc": "No iPhone / iPad installer — open the web version in your browser and connect to the Mac running CCHive",
	"landing.web.open": "Open web app",

	// ── Download actions ──
	"landing.dl.android": "Download for Android",
	"landing.dl.androidSub": "APK installer",
	"landing.dl.macos": "Download for macOS",
	"landing.dl.macosSub": "Apple Silicon · DMG image",
	"landing.dl.macosAlt": "or grab the .app archive (tar.gz)",
	"landing.dl.windows": "Download for Windows",
	"landing.dl.windowsSub": "Windows 10/11 · installer",
	"landing.dl.get": "Download",
	"landing.dl.downloading": "Downloading…",

	// ── All platforms ──
	"landing.other": "All downloads",
	"landing.platform.android": "Android",
	"landing.platform.macos": "macOS",
	"landing.platform.windows": "Windows",
	"landing.platform.web": "Web",

	// ── Download source ──
	"landing.source": "Download source",
	"landing.source.cn": "CN mirror",
	"landing.source.global": "Global",
	"landing.source.hint": "Slow download? Try switching the source",

	// ── Version ──
	"landing.version": "Latest version v{v}",
	"landing.notesTitle": "What's new",

	// ── Features ──
	"landing.f.browse.t": "Session browsing",
	"landing.f.browse.d": "Read local sessions instantly — no claude process required",
	"landing.f.stream.t": "Live conversation",
	"landing.f.stream.d": "stream-json pushed line by line; tool calls and thinking collapse neatly",
	"landing.f.perm.t": "Permission cards",
	"landing.f.perm.d": "Allow / Deny writes back in one click — take over even in auto mode",
	"landing.f.device.t": "Multi-device dispatch",
	"landing.f.device.d": "Pair your phone with the Mac and dispatch tasks to any online device",
	"landing.f.term.t": "Terminal window",
	"landing.f.term.d": "A standalone terminal window, one global hotkey away",
	"landing.f.mcp.t": "MCP tools",
	"landing.f.mcp.d": "Session reads, task dispatch and phone notifications — callable by agents",

	// ── MCP Server install entry (placeholder: replace URL when distribution ships) ──
	"landing.mcp.title": "MCP Server",
	"landing.mcp.desc": "Let agents read sessions, dispatch tasks and send phone notifications",
	"landing.mcp.download": "Download MCP Server",
	"landing.mcp.installLabel": "Install",
	"landing.mcp.pending": "Distribution entry placeholder — MCP Server package coming soon",

	// ── Load fallback (chunk load failure / render error) ──
	"landing.loadFail": "Failed to load the page. Check your connection and retry.",
	"landing.retry": "Retry",
} satisfies Record<keyof typeof zh, string> as Dict;

export default en;
