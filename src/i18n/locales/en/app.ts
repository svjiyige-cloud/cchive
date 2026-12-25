import type { Dict } from "../../types";

/** App domain: toasts in App.tsx event callbacks plus a few inline strings (non-component code, use tCurrent) */
const app: Dict = {
	"app.readFail": "⚠ Failed to read chat: {err}",
	"app.recalled": "Message already consumed by the model; edit/rewind after this turn instead",
	"app.queueDeleted": "Queued message deleted",
	"app.sendFail": "Send failed: {err}",
	"app.cmdQueued": "Command queued; runs after this turn",
	"app.imgQueued": "Image queued; sends after this turn",
	"app.injectFail": "Inject failed, kept as pending: {err}",
	"app.orphanNoteBg": "Inserted as a note (takes effect when the background process resumes)",
	"app.orphanNoteNo": "Inserted as a note (no process running)",
	"app.insertFail": "Insert failed: {err}",
	"app.dispatched": "Dispatched to {dev} (appears in the sidebar once synced back)",
	"app.dispatchFail": "Dispatch failed: {err}",
	"app.dispatchNoImage": "Remote dispatch is a plain-text brief; images are not supported yet — send them in a local chat",
	// Interjecting into a session on a remote device (delivered over the remote protocol)
	"app.remoteSent": "Sent to {dev} (reply appears once the chat syncs back)",
	"app.remoteNoted": "That chat is being written on {dev} by another process; inserted as a note",
	"app.remoteSendFail": "Remote send failed: {err}",
	// Edit-resend preconditions and results
	"app.notSavedEdit": "Chat not on disk yet; cannot edit",
	"app.externalRunningEdit": "External chat is running; cannot edit and resend",
	"app.orphanRunningEdit": "Leftover background process running; stop it before editing",
	"app.editFail": "Edit failed: {err}",
	"app.interruptTimeoutEdit": "Interrupt timed out; edit abandoned",
	"app.interruptFailEdit": "Interrupt failed; edit abandoned",
	// Rewind preconditions and results
	"app.notSavedRewind": "Chat not on disk yet; cannot rewind",
	"app.externalRunningRewind": "External chat is running; cannot rewind",
	"app.orphanRunningRewind": "Leftover background process running; stop it before rewinding",
	"app.fileRolled": "Files rolled back",
	"app.rewindToPoint": "Restarted from this point{tail}",
	"app.rewindBefore": "Rewound to before this message",
	"app.rewindFail": "Rewind failed: {err}",
	"app.interruptTimeoutRewind": "Interrupt timed out; rewind abandoned",
	"app.interruptFailRewind": "Interrupt failed; rewind abandoned",
	// Parent chat jump
	"app.mainGone": "Main chat {id}… is no longer on this Mac (possibly deleted)",
	"app.jumpFail": "Jump failed: {err}",
	// Sidebar ghost placeholder
	"app.ghostSession": "(empty chat)",
	// Directory view operations
	"app.dirViewFail": "Directory view setting failed: {err}",
	"app.disbandFail": "Disband failed: {err}",
	"app.aggregatedSiblings": "Sibling directories aggregated into their parent",
	"app.aggregateSiblingsFail": "Sibling aggregation failed: {err}",
	"app.aggregated": "Aggregated {n} directories into \"{name}\"",
	"app.aggregateFail": "Aggregation failed: {err}",
	"app.moveOutFail": "Move-out failed: {err}",
	"app.recallFail": "Recall failed: {err}",
	// Remote disconnect banner
	"app.remoteDisconnected": "Disconnected from desktop, reconnecting… (click to retry)",
};
export default app;
