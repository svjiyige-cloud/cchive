import type { Dict } from "../../types";

/** Settings domain: group directory (label/desc hold keys, translated at render) + group pages + toasts */
const settings: Dict = {
	// Group directory
	"settings.group.look": "Appearance",
	"settings.group.look.desc": "Collapse tool details in summaries",
	"settings.group.conn": "Connection",
	"settings.group.conn.desc": "Change server / re-pair",
	"settings.group.upd": "App updates",
	"settings.group.upd.desc": "Version check and install",
	"settings.group.input": "Input",
	"settings.group.input.desc": "Enter to send / newline",
	"settings.group.win": "Window",
	"settings.group.win.desc": "Autostart and Dock icon",
	"settings.group.term": "Terminal",
	"settings.group.term.desc": "Standalone window and looks",
	"settings.group.newproj": "New project",
	"settings.group.newproj.desc": "Global shortcut and default permissions",
	"settings.group.prov": "Model provider",
	"settings.group.prov.desc": "Overflow to API channels",
	"settings.group.behavior": "Behavior",
	"settings.group.behavior.desc": "Auto-approve and plan commits",
	"settings.group.remote": "Remote access",
	"settings.group.remote.desc": "Pair the mobile client",
	"settings.group.cc": "Claude Code",
	"settings.group.cc.desc": "Version check and update",
	"settings.group.mcp": "MCP",
	"settings.group.mcp.desc": "One-click install for Claude Code",
	"settings.group.activity": "Activity detection",
	"settings.group.activity.desc": "Real-time via cc hooks",
	"settings.group.lang": "Language",
	"settings.group.lang.desc": "Interface display language",
	// Directory banner
	"settings.newVersion": "New version available{v}",
	"settings.viewUpdate": "View update",
	// Input group
	"settings.input.enterSend": "Enter to send",
	"settings.input.enterNewline": "Enter for newline",
	"settings.input.hintSend": "Enter sends · Shift+Enter new line",
	"settings.input.hintNewline": "Enter new line · {mod}+Enter sends",
	// Appearance group
	"settings.look.toolSummary": "Collapse tool details in summaries",
	"settings.look.toolSummaryDesc":
		"Collapsed process rows list non-Bash tool calls (Skill / subagents / MCP, etc.); off is quieter, expanding still shows everything",
	// Window group
	"settings.win.hideDock": "Hide Dock icon",
	"settings.win.hideDockDesc": "Runs from the menu bar instead; the close button hides the window",
	"settings.win.autostart": "Launch at login",
	"settings.win.autostartDesc": "Start CCHive automatically at login (on by default)",
	// Behavior group
	"settings.behavior.autoTools": "Auto-approve all tool requests",
	"settings.behavior.autoToolsDesc":
		"Tool permission prompts (plan mode etc.) are approved automatically; only plan approvals and questions stay manual",
	"settings.behavior.autoPlan": "Auto-allow plan commits",
	"settings.behavior.autoPlanDesc":
		"ExitPlanMode is approved without a card (plans skip human review; CCHive only)",
	// Remote access group
	"settings.remote.sectionTitle": "Remote access (mobile client)",
	"settings.remote.pairQrAlt": "Pairing QR code",
	"settings.remote.pairQrHint": "Scan with the phone's system camera to pair automatically (primary channel, no typing)",
	"settings.remote.noLanIp": "(no LAN address found)",
	"settings.remote.copyAddr": "Copy address",
	"settings.remote.copyToken": "Copy token",
	"settings.remote.hint":
		"Install CCHive Android on the phone, keep it on the same network as the Mac, then pair with the address and token above",
	"settings.remote.off": "Off: the mobile app cannot reach this Mac",
	"settings.remote.allow": "Allow phone connections",
	"settings.remote.allowDesc": "Listens on the local network (token auth)",
	"settings.remote.resetToken": "Reset pairing token",
	"settings.remote.resetTokenDesc": "All old clients stop working",
	"settings.remote.reset": "Reset",
	// Claude Code group
	"settings.cc.checking": "Checking version…",
	"settings.cc.current": "Current {v}",
	"settings.cc.upToDate": " · up to date",
	"settings.cc.latest": " · latest {v}",
	"settings.cc.updating": "Updating…",
	"settings.cc.update": "Update",
	"settings.cc.checkUpdate": "Check for updates",
	// MCP group
	"settings.mcp.node": "Node",
	"settings.mcp.claude": "Claude Code",
	"settings.mcp.version": "Installed version",
	"settings.mcp.notInstalled": "not installed",
	"settings.mcp.registered": "registered in Claude Code",
	"settings.mcp.install": "Install MCP",
	"settings.mcp.update": "Update MCP",
	"settings.mcp.installing": "Installing…",
	"settings.mcp.installed": "MCP installed (v{v}); reopen the session or reconnect in /mcp to activate",
	"settings.mcp.missingCli": "node or claude CLI not found — make sure it is installed and on PATH",
	"settings.mcp.hint": "The MCP self-updates after install (check 15s after start, then every 30 minutes) — no manual upgrade needed.",
	// Connection group
	"settings.conn.connected": "Connected to {host}:{port}",
	"settings.conn.changeTitle": "Change server / re-pair",
	"settings.conn.changeDesc": "Change the Mac address or token (leave blank to reuse the saved token)",
	"settings.conn.change": "Change",
	// Activity group
	"settings.activity.live": "Real-time activity tracking",
	"settings.activity.liveDesc":
		"cc hooks events drive liveness: long tools / pending permissions stay alive, exit marks idle; on Stop, jev checks for unfinished work and drives the session to continue (up to 2 rounds)",
	// Language group
	"settings.lang.title": "Interface language",
	"settings.lang.followSystem": "Follow system",
	"settings.lang.zh": "简体中文",
	"settings.lang.en": "English",
	// Settings toasts
	"settings.toast.checkFail": "Version check failed: {err}",
	"settings.toast.updated": "Update finished",
	"settings.toast.updateFail": "Update failed: {err}",
	"settings.toast.setFail": "Setting failed: {err}",
	"settings.toast.hookFail": "Hook setting failed: {err}",
	"settings.toast.hookOn": "Real-time activity enabled (cc hooks)",
	"settings.toast.hookOff": "Real-time activity disabled",
	"settings.toast.remoteReset": "Pairing token reset (all old clients revoked)",
	"settings.toast.remoteOn": "Remote access enabled",
	"settings.toast.remoteOff": "Remote access disabled",
};
export default settings;
