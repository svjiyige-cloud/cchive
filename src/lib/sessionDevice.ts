import type { ActiveView } from "./types";

/** Codex configuration belongs to this Mac and cannot follow a remote target. */
export function withDevice(view: ActiveView, device: string | null): ActiveView {
	return {
		...view, device,
		execution: device && view.execution?.agent === "codex" ? undefined : view.execution,
	};
}
