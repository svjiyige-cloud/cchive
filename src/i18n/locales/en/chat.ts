import type { Dict } from "../../types";

/** Chat domain: interactive strings inside ChatView (first batch = permission-mode dropdown; tool blocks/search later) */
const chat: Dict = {
	"chat.perm.label": "Permission mode (applies to newly woken processes)",
	"chat.perm.bypass": "Full auto",
	"chat.perm.bypass.desc": "Skips all permission prompts and just runs",
	"chat.perm.acceptEdits": "Auto-accept edits",
	"chat.perm.acceptEdits.desc": "File edits pass through; everything else asks",
	"chat.perm.default": "Ask every time",
	"chat.perm.default.desc": "Every sensitive action shows a confirmation card",
	"chat.perm.plan": "Plan mode",
	"chat.perm.plan.desc": "Read-only analysis, no changes",
	"chat.nav.back": "Back ({mod}[)",
	"chat.nav.forward": "Forward ({mod}])",
};
export default chat;
