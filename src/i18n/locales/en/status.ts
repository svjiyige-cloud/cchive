import type { Dict } from "../../types";

/** Status domain: session status pill, terminate confirm, pending banner, empty session */
const status: Dict = {
	"status.orphan": "Background (leftover before restart)",
	"status.external": "External activity",
	"status.idle": "Idle",
	"status.running": "Running",
	"status.providerTip": "Overflow API channel ({p})",
	"status.sleepIn": "sleep in {time}",
	"status.waitConfirm": "· awaiting approval",
	"status.generating": "· generating",
	"status.stopTip": "Click to terminate the process (asks first; chat history is saved)",
	"status.confirmStopTitle": "Terminate session process?",
	"status.confirmStopBody":
		"Immediately terminates the cc process for this chat. History is persisted (nothing lost in the jsonl) and it can be woken again anytime, but the ongoing generation is interrupted.",
	"status.emptySession": "Empty chat — send the first message to begin",
	"status.pendingOne": "{title} is waiting for you",
	"status.pendingMany": "{n} chats awaiting approval",
	"status.sessionFallback": "chat",
};
export default status;
