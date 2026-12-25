/**
 * 设置 →「MCP」：一键把 cchive MCP 装进本机 Claude Code（桌面端）。
 *
 * 安装链路（与 MCP 自更新同一个版本目录）：
 *   CF Worker manifest → COS 自包含 tarball → ~/.local/share/cchive/mcp/<v>/
 *   → current 符号链接 → claude mcp add cchive（user scope）
 * 升级只需再点一次：换 current 链接，claude 配置指向固定入口永不动。
 */
import { useEffect, useState } from "react";
import { call } from "@/lib/ipc";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";

interface McpStatus {
	nodePath?: string | null;
	nodeVersion?: string | null;
	claudePath?: string | null;
	installedVersion?: string | null;
	registered?: boolean;
	installDir?: string;
	manifestUrl?: string;
}

export function McpInstallSection({ onToast }: { onToast: (t: string) => void }) {
	const { t } = useT();
	const [st, setSt] = useState<McpStatus | null>(null);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);

	const refresh = async () => {
		setLoading(true);
		try {
			setSt(await call<McpStatus>("mcp_install_status"));
		} catch (e) {
			onToast(t("settings.toast.setFail", { err: String(e) }));
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void refresh();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const install = async () => {
		if (busy) return;
		setBusy(true);
		try {
			if (!st?.nodePath || !st?.claudePath) throw new Error(t("settings.mcp.missingCli"));
			const r = await call<{ version: string }>("mcp_install_latest");
			await call("mcp_register_claude", {
				claudePath: st.claudePath,
				nodePath: st.nodePath,
			});
			onToast(t("settings.mcp.installed", { v: r.version }));
			await refresh();
		} catch (e) {
			onToast(t("settings.toast.setFail", { err: String(e) }));
		} finally {
			setBusy(false);
		}
	};

	const mono = "rounded bg-muted px-1 py-0.5 font-mono text-[11px]";
	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-col gap-1 text-[12px]">
				<span className="text-muted-foreground">
					{t("settings.mcp.node")}：
					{loading ? "…" : st?.nodePath ? <span className={mono}>{st.nodeVersion || st.nodePath}</span> : "—"}
				</span>
				<span className="text-muted-foreground">
					{t("settings.mcp.claude")}：
					{loading ? "…" : st?.claudePath ? <span className={mono}>{st.claudePath}</span> : "—"}
				</span>
				<span className="text-muted-foreground">
					{t("settings.mcp.version")}：
					<span className={mono}>{st?.installedVersion ?? t("settings.mcp.notInstalled")}</span>
					{st?.registered && <span className="ml-1 text-emerald-600">· {t("settings.mcp.registered")}</span>}
				</span>
			</div>
			<button
				type="button"
				disabled={busy || loading || !st?.nodePath || !st?.claudePath}
				onClick={() => void install()}
				className={cn(
					"self-start rounded-md bg-primary px-3 py-1.5 text-[12.5px] font-medium text-primary-foreground transition-colors hover:bg-primary/90",
					(busy || loading || !st?.nodePath || !st?.claudePath) && "cursor-not-allowed opacity-50",
				)}
			>
				{busy
					? t("settings.mcp.installing")
					: st?.installedVersion
						? t("settings.mcp.update")
						: t("settings.mcp.install")}
			</button>
			<span className="text-[11px] leading-relaxed text-muted-foreground">{t("settings.mcp.hint")}</span>
			{st?.installDir && (
				<span className="break-all text-[10.5px] text-muted-foreground/80">{st.installDir}</span>
			)}
		</div>
	);
}
