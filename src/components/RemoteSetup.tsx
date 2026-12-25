import { useEffect, useState } from "react";
import { Hexagon, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { autoDiscoverRemote, discoverRemotePort } from "@/lib/remote-discover";
import { readLastRemoteConn, readRemoteConn, saveRemoteConn } from "@/lib/ipc";
import { hasNativeScan, nativeScan } from "@/lib/pair";

/**
 * 远程配对（手机首次连接／修改连接／断连重连）。
 * 安全口径（2026-10-14 用户定）：token 只存 localStorage，**永不回显明文**——
 * 输入框留空＝沿用已保存的 token。host 留空＝自动发现（已存地址直试 →
 * 云端心跳 → 局域网 /24 扫描），重连场景两个框都不用填，直接点「连接」。
 * Mac 侧入口：设置 → 远程访问（手机客户端），开启后显示地址与 token。
 */
export function RemoteSetup({
	open,
	onClose,
}: {
	open: boolean;
	onClose: () => void;
}) {
	const [host, setHost] = useState("");
	const [token, setToken] = useState("");
	const [testing, setTesting] = useState(false);
	const [result, setResult] = useState<string | null>(null);
	// 已存 token（现配置或上次配置）：决定 placeholder 文案与「留空沿用」
	const [hasSavedToken, setHasSavedToken] = useState(false);
	// 应用内扫码（仅 Android WebView 有 CCHiveNative 桥；桌面端隐藏）
	const [canScan] = useState(hasNativeScan);

	// 非配对二维码的扫码结果回显（配对码走 __pairDeepLink 自动配对+reload，
	// 不经过这里）——挂载期才装，弹窗关着扫不了码，天然同生命周期
	useEffect(() => {
		if (!open || !canScan) return;
		const w = window as unknown as { __qrScanResult?: (t: string) => void };
		w.__qrScanResult = (t: string) => {
			setTesting(false);
			setResult(`扫描的不是配对二维码：${t.slice(0, 80)}`);
		};
		return () => {
			delete w.__qrScanResult;
		};
	}, [open, canScan]);

	useEffect(() => {
		if (open) {
			setResult(null);
			setTesting(false);
			setHost("");
			setToken("");
			setHasSavedToken(
				!!(readRemoteConn()?.token || readLastRemoteConn()?.token),
			);
		}
	}, [open]);

	const doConnect = async () => {
		const h = host.trim();
		// 留空沿用已存 token——明文只进不出，屏幕上永不回显
		const t = token.trim() || readRemoteConn()?.token || readLastRemoteConn()?.token || "";
		if (!t) {
			setResult("首次配对：请填写 token（Mac 设置 → 远程访问里查看）");
			return;
		}
		setTesting(true);
		setResult(h ? "正在连接……" : "正在寻找 Mac（已存地址 → 云端心跳 → 局域网扫描）……");
		try {
			let r: { host: string; port: number; ssePort: number } | null;
			if (h) {
				const d = await discoverRemotePort(h, t);
				r = d ? { host: h, port: d.port, ssePort: d.ssePort } : null;
			} else {
				r = await autoDiscoverRemote(t);
			}
			if (!r) {
				setResult(
					h
						? "连不上：确认手机与 Mac 同一网络，且 Mac 的 CCHive 已开启「远程访问」"
						: "没找到 Mac：确认手机与 Mac 同一网络，且 Mac 已开启「远程访问」",
				);
				setTesting(false);
				return;
			}
			saveRemoteConn({ host: r.host, port: r.port, ssePort: r.ssePort, token: t });
			setResult(`✓ 已连接（${r.host} 端口 ${r.port}），正在进入……`);
			// 重新初始化（建立 SSE 与远程模式）比手工恢复各处状态可靠。
			// 延迟给足 localStorage 落盘余量（太短曾把配置丢在 reload 前——
			// 配置双写 remote-conn.json 是主保险，这是双保险）
			setTimeout(() => location.reload(), 1200);
		} catch (e) {
			setResult(`连接失败：${String(e)}`);
			setTesting(false);
		}
	};

	if (!open) return null;
	return (
		// z-[70]：设置弹窗的 Backdrop/Popup 走 portal（z-50，DOM 在后）——
		// 同为 z-50 时会被它盖住，点「修改」看似无反应（2026-10-14 实测），
		// 关掉设置后又全屏挡住一切。压过一级，弹窗在任何弹层之上
		<div className="fixed inset-0 z-[70] flex items-center justify-center bg-background/95 p-6">
			<div className="flex w-full max-w-sm flex-col gap-3 rounded-xl border border-border bg-background p-5 shadow-xl">
				<div className="flex items-center gap-2 text-sm font-semibold">
					<Hexagon className="size-4 text-amber-500" />
					连接桌面端
				</div>
				<p className="text-xs leading-relaxed text-muted-foreground">
					<span className="font-medium text-foreground">推荐扫码：</span>
					Mac 设置 → 远程访问 → 配对二维码，点下方「扫码配对」对准即可
					（应用内扫码自动配对，不依赖系统相机）。
					<br />
					也可以手动连接：Mac 地址留空＝自动扫描（已存地址 → 云端 → 局域网），首次填 token。
				</p>
				{canScan && (
					<Button variant="outline" className="w-full gap-2" onClick={nativeScan}>
						<ScanLine className="size-4" />
						扫码配对
					</Button>
				)}
				<input
					className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
					placeholder="Mac 地址留空＝自动扫描局域网（如 192.168.1.23）"
					value={host}
					onChange={(e) => setHost(e.target.value)}
					autoCapitalize="off"
					autoCorrect="off"
					inputMode="url"
				/>
				<Textarea
					className="min-h-16 font-mono text-xs"
					placeholder={hasSavedToken ? "已保存——留空沿用（token 不回显）" : "配对 token（仅首次需要填写）"}
					value={token}
					onChange={(e) => setToken(e.target.value.trim())}
				/>
				{result && <p className="text-xs text-muted-foreground">{result}</p>}
				<div className="flex justify-end gap-2">
					<Button variant="ghost" size="sm" onClick={onClose}>
						取消
					</Button>
					<Button size="sm" onClick={doConnect} disabled={testing}>
						{testing ? "连接中…" : "连接"}
					</Button>
				</div>
			</div>
		</div>
	);
}

/** 未配对时的全屏引导（手机首次启动） */
export function RemoteSetupScreen() {
	const [open, setOpen] = useState(true);
	return (
		<div className="relative flex h-full w-full items-center justify-center bg-background p-8">
			<div className="flex max-w-sm flex-col items-center gap-4 text-center">
				<Hexagon className="size-14 text-amber-500" strokeWidth={1.2} />
				<h1 className="text-lg font-semibold">CCHive</h1>
				<p className="text-sm text-muted-foreground">
					这是远程客户端：会话与 Claude Code 进程都在 Mac 上运行。
					<br />
					先配对连接你的 Mac，再开始浏览与驱动会话。
				</p>
				<Button className="mt-2" onClick={() => setOpen(true)}>
					开始配对
				</Button>
			</div>
			<RemoteSetup open={open} onClose={() => setOpen(false)} />
		</div>
	);
}
