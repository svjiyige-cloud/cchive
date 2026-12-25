// English dictionary — key set must mirror zh/lib.ts (satisfies → 漏译编译报错).
import type { Dict } from "../../types";
import zh from "../zh/lib";

const en = {
	// Relative time (utils.ts relativeTime — sidebar/message timestamps)
	"lib.justNow": "just now",
	"lib.minAgo": "{n} min ago",
	"lib.hourAgo": "{n} h ago",
	"lib.dayAgo": "{n} d ago",

	// Remote connection (ipc.ts throws — surfaced via toast/banner)
	"lib.connFail": "Failed to connect to desktop ({host}): {err}",
	"lib.reqTimeout": "Request timed out",
	"lib.badToken": "Pairing token is incorrect (reset it in Mac settings)",
	"lib.unsupported": "Not supported in remote mode: {cmd}",

	// Remote discovery (remote-discover.ts)
	"lib.badTokenHint":
		"Pairing token is incorrect — check it in Mac settings → Remote access, or reset and re-pair",

	// Mobile update (updaterMobile.ts)
	"lib.noAndroidAsset": "manifest missing Android artifact",
	"lib.noUpdate": "No update available",

	// Provider notices (useCcEvents.ts /provider echoes)
	"lib.defaultProvider": "default provider",
	"lib.providerInfo": "Current provider: {cur} | available: {list}",
	"lib.providerSwitched": "Switched to {p}",
	"lib.sleepNote":
		"⏸ Asleep (no activity for 5 min, process ended). Sending a message wakes it up automatically.",

	// Multi-device delegation (useDevices.ts)
	"lib.delegating": "Delegating… (transferring session, remote takes over)",
	"lib.delegated": "Delegated to {dev}; local session frozen",
	"lib.delegateFail": "Delegation failed: {err}",
	"lib.pulling": "Pulling back… (remote export overwrites local)",
	"lib.pulled": "Pulled back ({kb}KB); local can continue",
	"lib.pullFail": "Pull-back failed: {err}",

	// Permission card submit (usePermActions.ts)
	"lib.submitFail": "Submit failed: {err}",

	// Session ops (useSubsActions.ts)
	"lib.trashed": "Moved to trash (recoverable for 7 days)",
	"lib.trashFail": "Delete failed",
	"lib.restarting": "Restarting session…",
	"lib.resumed": "Session resumed",
	"lib.resumeFail": "Resume failed: {err}",

	// Misc (copy-btn default title, shortcut key name)
	"lib.copy": "Copy",
	"lib.space": "Space",
} satisfies Record<keyof typeof zh, string>;

export default en as Dict;
