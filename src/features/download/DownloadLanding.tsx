// ─── 下载落地页（#/download，2026-11-02）───
// 无需登录的公开页：语言跟随访客环境（i18n 检测链，无账号态即系统语言；
// 右上角可手动切换）、设备检测调整下载重心（Android／Windows／iPhone 网页版／
// 桌面 macOS），下载源国内外双 CDN（/api/geo 自动 + 手动切换，见
// lib/landing.ts）。**刻意不 import 数据面重链**（IPC／realtime／登录态）——
// 入口分流在 main.tsx，本页只带 React + i18n。
// 版本信息来自同域 /updates/latest.json（与 updater 同源），拉不到就隐藏
//（增强非依赖）；稳定入口 downloads/latest/ 探活缺失时回落版本化目录与
// manifest（macOS 典型场景：某次发版只有 app.tar.gz、没有 DMG）。
import { useEffect, useRef, useState } from "react";
import {
	AppWindow,
	Bot,
	ChevronDown,
	Globe,
	Laptop,
	Loader2,
	Smartphone,
	Sparkles,
	Terminal,
	Users,
	Zap,
} from "lucide-react";
import { setUILang, useLocale, useT } from "@/i18n";
import {
	LEGACY_ANDROID_URL,
	MCP_INSTALL_HINT,
	MCP_URL,
	SITE_URL,
	STABLE_ANDROID,
	STABLE_DARWIN_TGZ,
	STABLE_DMG,
	STABLE_WIN,
	detectCn,
	detectDevice,
	fetchManifest,
	probeStable,
	probeUrl,
	stableUrl,
	versionedUrl,
	type DlSource,
	type ProbeState,
	type UpdateManifest,
} from "@/lib/landing";

/** 主下载按钮（a 跳转无 CORS 顾虑；点击即切下载态——浏览器静默下载时页面
 *  没有任何变化，用户会以为没反应）。disabled 表示该端产物还没发布。 */
function BigDlButton({
	href,
	icon,
	label,
	sub,
	disabled,
}: {
	href: string;
	icon: React.ReactNode;
	label: string;
	sub: string;
	disabled?: boolean;
}) {
	const { t } = useT();
	const [busy, setBusy] = useState(false);
	const cls =
		"inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-2xl bg-primary px-6 text-base font-medium text-primary-foreground transition";
	if (disabled) {
		return (
			<span className={`${cls} cursor-not-allowed opacity-45`} aria-disabled="true">
				{icon}
				<span className="flex flex-col items-start leading-tight">
					<span>{label}</span>
					<span className="text-[11px] font-normal opacity-70">{sub}</span>
				</span>
			</span>
		);
	}
	return (
		<a href={href} onClick={() => setBusy(true)} className={`${cls} hover:opacity-90`}>
			{busy ? <Loader2 className="size-5 shrink-0 animate-spin" /> : icon}
			<span className="flex flex-col items-start leading-tight">
				<span>{busy ? t("landing.dl.downloading") : label}</span>
				<span className="text-[11px] font-normal opacity-70">{sub}</span>
			</span>
		</a>
	);
}

/** 其他平台行（当前设备之外的平台，平铺小下载行；无产物时按钮位显示
 *  「即将上线」占位，不给死链） */
function DlRow({
	href,
	icon,
	name,
	sub,
	label,
}: {
	href?: string;
	icon: React.ReactNode;
	name: string;
	sub?: string;
	label: string;
}) {
	return (
		<div className="flex items-center gap-3 rounded-2xl border bg-card p-4">
			<span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground/80">
				{icon}
			</span>
			<span className="min-w-0 flex-1">
				<span className="block truncate text-sm font-medium">{name}</span>
				{sub && <span className="block truncate text-xs text-muted-foreground">{sub}</span>}
			</span>
			{href ? (
				<a
					href={href}
					className="shrink-0 rounded-xl border px-4 py-2 text-sm font-medium transition hover:bg-muted"
				>
					{label}
				</a>
			) : (
				<span className="shrink-0 rounded-xl border px-4 py-2 text-sm text-muted-foreground opacity-60">
					—
				</span>
			)}
		</div>
	);
}

const FEATURES = [
	{ icon: <Zap className="size-4" />, t: "landing.f.browse.t", d: "landing.f.browse.d" },
	{ icon: <Sparkles className="size-4" />, t: "landing.f.stream.t", d: "landing.f.stream.d" },
	{ icon: <Bot className="size-4" />, t: "landing.f.perm.t", d: "landing.f.perm.d" },
	{ icon: <Users className="size-4" />, t: "landing.f.device.t", d: "landing.f.device.d" },
	{ icon: <Terminal className="size-4" />, t: "landing.f.term.t", d: "landing.f.term.d" },
	{ icon: <Globe className="size-4" />, t: "landing.f.mcp.t", d: "landing.f.mcp.d" },
] as const;

export function DownloadLanding() {
	const { t } = useT();
	const locale = useLocale();
	const device = useRef(detectDevice()).current;

	// 下载源：geo 自动定（手动切过后不再被 geo 覆盖）
	const [src, setSrc] = useState<DlSource>("cn");
	const manualSrc = useRef(false);
	const [manifest, setManifest] = useState<UpdateManifest | null>(null);
	// 稳定入口探活（三端各一：macOS DMG／Android APK／Windows 安装包）
	const [dmg, setDmg] = useState<ProbeState>("unknown");
	const [apk, setApk] = useState<ProbeState>("unknown");
	const [win, setWin] = useState<ProbeState>("unknown");
	// 版本化目录探活（稳定入口缺失时才发，key = 文件名）
	const [vprobe, setVprobe] = useState<Record<string, ProbeState>>({});

	useEffect(() => {
		void fetchManifest().then(setManifest);
		void detectCn().then((cn) => {
			if (!manualSrc.current) setSrc(cn ? "cn" : "global");
		});
	}, []);

	useEffect(() => {
		void probeStable(STABLE_DMG, src).then(setDmg);
		void probeStable(STABLE_ANDROID, src).then(setApk);
		void probeStable(STABLE_WIN, src).then(setWin);
	}, [src]);

	const latestV = typeof manifest?.version === "string" ? manifest.version : undefined;
	// 稳定入口缺失的产物才探测版本化目录（collector 同款：beta 发版不动稳定
	// 入口，直链必须能落到 updates/<版本>/）
	const missing = [
		dmg === "missing" ? STABLE_DMG : "",
		// DMG 缺失时同时探版本化的 app.tar.gz（直接下一步回落，避免 manifest
		// 的 darwin 条目指向旧版本时下到老包）
		dmg === "missing" ? STABLE_DARWIN_TGZ : "",
		apk === "missing" ? STABLE_ANDROID : "",
		win === "missing" ? STABLE_WIN : "",
	]
		.filter(Boolean)
		.join(",");
	useEffect(() => {
		if (!latestV || !missing) return;
		setVprobe({});
		for (const file of missing.split(",")) {
			void probeUrl(versionedUrl(file, latestV, src)).then((s) =>
				setVprobe((m) => ({ ...m, [file]: s })),
			);
		}
	}, [latestV, missing, src]);

	// manifest 回落（与 updater 同源）：darwin 条目优先，找不到就按前缀兜底。
	// 字段逐项校验——manifest 是网络数据，形状不对时宁可隐藏也不能把整页炸崩。
	const platforms =
		manifest?.platforms && typeof manifest.platforms === "object"
			? manifest.platforms
			: undefined;
	const darwinUrl = platforms
		? Object.entries(platforms).find(([k]) => k.startsWith("darwin"))?.[1]?.url
		: undefined;
	const winManifestUrl = platforms?.["windows-x86_64-nsis"]?.url;
	const androidManifestUrl =
		typeof manifest?.android?.url === "string" ? manifest.android.url : undefined;

	// 下载链（每个平台同一套顺序）：稳定入口 → 版本化目录 → manifest → 旧固定入口。
	// 版本化只认探活 ok（pending/unknown 先用回落链，探到再换——避免把用户
	// 送到一个还没确认存在的 404）。
	const pick = (stable: ProbeState, file: string, fallback: string) => {
		if (stable !== "missing") return stableUrl(file, src);
		if (latestV && vprobe[file] === "ok") return versionedUrl(file, latestV, src);
		return fallback;
	};
	const macHref =
		dmg !== "missing"
			? stableUrl(STABLE_DMG, src)
			: latestV && vprobe[STABLE_DMG] === "ok"
				? versionedUrl(STABLE_DMG, latestV, src)
				: latestV && vprobe[STABLE_DARWIN_TGZ] === "ok"
					? versionedUrl(STABLE_DARWIN_TGZ, latestV, src)
					: (darwinUrl ?? stableUrl(STABLE_DARWIN_TGZ, src));
	const androidFallback =
		androidManifestUrl ?? (src === "cn" ? LEGACY_ANDROID_URL : stableUrl(STABLE_ANDROID, src));
	const androidHref = pick(apk, STABLE_ANDROID, androidFallback);
	const winHref = pick(win, STABLE_WIN, winManifestUrl ?? stableUrl(STABLE_WIN, src));
	// Windows 产物是否真的存在：稳定入口、版本化目录、manifest 任一条目探到
	// 可用即算有；unknown（CORS 不通）乐观放行——点了才知道
	const winAvailable =
		win !== "missing" ||
		Boolean(winManifestUrl) ||
		Boolean(latestV && vprobe[STABLE_WIN] === "ok");

	const rawNotes = locale === "zh" ? manifest?.notes : (manifest?.notes_en ?? manifest?.notes);
	const notes = typeof rawNotes === "string" ? rawNotes : "";
	const pubDate = typeof manifest?.pub_date === "string" ? manifest.pub_date : undefined;

	// 页面标题与 html lang 跟随语言切换（公开页自述语言，利于分享卡片）
	useEffect(() => {
		document.title = t("landing.title");
		document.documentElement.lang = locale === "zh" ? "zh-CN" : locale;
	}, [locale, t]);

	return (
		<div className="h-full overflow-y-auto bg-background text-foreground">
			<main className="relative mx-auto flex max-w-xl flex-col gap-10 px-6 pb-20 pt-14 sm:pt-20">
				{/* 语言切换（右上角常驻） */}
				<div className="fixed right-5 top-5 z-10 flex gap-1 text-xs">
					{(["zh", "en"] as const).map((l) => (
						<button
							key={l}
							type="button"
							onClick={() => void setUILang(l)}
							className={`rounded-full px-2.5 py-1 transition ${locale === l ? "bg-foreground font-medium text-background" : "text-muted-foreground hover:bg-muted"}`}
						>
							{l === "zh" ? "中" : "EN"}
						</button>
					))}
				</div>

				{/* 标题区 */}
				<header className="flex flex-col items-center gap-4 text-center">
					<img src="/logo.png" alt="CCHive" className="size-16 rounded-2xl object-cover" />
					<div>
						<h1 className="text-3xl font-bold tracking-tight sm:text-4xl">CCHive</h1>
						<p className="mt-2 text-pretty text-muted-foreground">{t("landing.tagline")}</p>
					</div>
				</header>

				{/* 主下载卡（设备自适应重心）。Android／Windows 态不套卡框：
				    卡里只有一个主色大按钮，border+bg-card 是纯噪音 */}
				<section
					className={
						device === "android" || device === "windows"
							? ""
							: "rounded-3xl border bg-card p-6"
					}
				>
					{device === "ios" ? (
						// iOS 不部署分发：iPhone／iPad 不给安装包预告，直接落到网页版
						<div className="flex flex-col items-center gap-3 py-3 text-center">
							<Globe className="size-8 text-muted-foreground" />
							<div>
								<p className="font-medium">{t("landing.web.title")}</p>
								<p className="mx-auto mt-1 max-w-xs text-sm text-muted-foreground">
									{t("landing.web.desc")}
								</p>
							</div>
							<a
								href={SITE_URL}
								className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-2xl bg-primary px-6 text-base font-medium text-primary-foreground transition hover:opacity-90"
							>
								<Globe className="size-5 shrink-0" />
								{t("landing.web.open")}
							</a>
						</div>
					) : device === "android" ? (
						<BigDlButton
							href={androidHref}
							icon={<Smartphone className="size-5 shrink-0" />}
							label={t("landing.dl.android")}
							sub={t("landing.dl.androidSub")}
						/>
					) : device === "windows" ? (
						<BigDlButton
							href={winHref}
							icon={<AppWindow className="size-5 shrink-0" />}
							label={t("landing.dl.windows")}
							sub={t("landing.dl.windowsSub")}
							disabled={!winAvailable}
						/>
					) : (
						// macOS 与其他桌面：主按钮给 macOS（桌面访客默认）
						<div className="flex flex-col items-center gap-2">
							<BigDlButton
								href={macHref}
								icon={<Laptop className="size-5 shrink-0" />}
								label={t("landing.dl.macos")}
								sub={t("landing.dl.macosSub")}
							/>
							{dmg === "ok" && darwinUrl && (
								<a
									href={darwinUrl}
									className="text-xs text-muted-foreground underline-offset-2 hover:underline"
								>
									{t("landing.dl.macosAlt")}
								</a>
							)}
						</div>
					)}
				</section>

				{/* 全部平台（每行独立条件：当前主卡平台不重复；网页版恒列） */}
				<section className="flex flex-col gap-3">
					<h2 className="text-sm font-medium text-muted-foreground">{t("landing.other")}</h2>
					{device !== "android" && (
						<DlRow
							href={androidHref}
							icon={<Smartphone className="size-5" />}
							name={t("landing.platform.android")}
							sub={t("landing.dl.androidSub")}
							label={t("landing.dl.get")}
						/>
					)}
					{device !== "macos" && device !== "other" && (
						<DlRow
							href={macHref}
							icon={<Laptop className="size-5" />}
							name={t("landing.platform.macos")}
							sub={t("landing.dl.macosSub")}
							label={t("landing.dl.get")}
						/>
					)}
					{device !== "windows" && (
						<DlRow
							href={winAvailable ? winHref : undefined}
							icon={<AppWindow className="size-5" />}
							name={t("landing.platform.windows")}
							sub={t("landing.dl.windowsSub")}
							label={t("landing.dl.get")}
						/>
					)}
					{device !== "ios" && (
						<DlRow
							href={SITE_URL}
							icon={<Globe className="size-5" />}
							name={t("landing.platform.web")}
							label={t("landing.web.open")}
						/>
					)}
				</section>

				{/* 特性 */}
				<section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
					{FEATURES.map((f) => (
						<div key={f.t} className="flex gap-3 rounded-2xl border bg-card p-4">
							<span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
								{f.icon}
							</span>
							<span>
								<span className="block text-sm font-medium">{t(f.t)}</span>
								<span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
									{t(f.d)}
								</span>
							</span>
						</div>
					))}
				</section>

				{/* MCP Server 安装入口（占位：MCP 分发体系另一会话落地后替换 URL） */}
				<section className="flex flex-col gap-3 rounded-3xl border bg-card p-5">
					<div className="flex items-center gap-2">
						<Terminal className="size-4 text-muted-foreground" />
						<h2 className="text-sm font-medium">{t("landing.mcp.title")}</h2>
					</div>
					<p className="text-xs leading-relaxed text-muted-foreground">
						{t("landing.mcp.desc")}
					</p>
					<a
						href={MCP_URL}
						className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition hover:bg-muted"
					>
						{t("landing.mcp.download")}
					</a>
					<div className="flex items-center gap-2 text-xs">
						<span className="text-muted-foreground">{t("landing.mcp.installLabel")}</span>
						<code className="rounded-md bg-muted px-2 py-1 font-mono text-[11px]">
							{MCP_INSTALL_HINT}
						</code>
					</div>
					<p className="text-[11px] text-muted-foreground/70">{t("landing.mcp.pending")}</p>
				</section>

				{/* 版本 + 更新内容 + 源切换 */}
				<footer className="flex flex-col gap-3 text-sm text-muted-foreground">
					{latestV && (
						<p>
							{t("landing.version", { v: latestV })}
							{pubDate && (
								<span className="ml-1.5 opacity-60">· {pubDate.slice(0, 10)}</span>
							)}
						</p>
					)}
					{notes && (
						<details className="group rounded-2xl border bg-card p-4">
							<summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium text-foreground [&::-webkit-details-marker]:hidden">
								{t("landing.notesTitle")}
								<ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-180" />
							</summary>
							<ul className="mt-2 flex list-disc flex-col gap-1 pl-5 text-xs leading-relaxed">
								{notes
									.split("\n")
									.filter(Boolean)
									.slice(0, 6)
									.map((line, i) => (
										<li key={i}>{line.replace(/^[-*]\s*/, "")}</li>
									))}
							</ul>
						</details>
					)}
					<div
						className="flex items-center justify-between gap-3"
						title={t("landing.source.hint")}
					>
						<span className="text-xs">{t("landing.source")}</span>
						<span className="inline-flex rounded-full border p-0.5 text-xs">
							{(["cn", "global"] as const).map((s) => (
								<button
									key={s}
									type="button"
									onClick={() => {
										manualSrc.current = true;
										setSrc(s);
									}}
									className={`rounded-full px-3 py-1 transition ${src === s ? "bg-foreground font-medium text-background" : "text-muted-foreground hover:bg-muted"}`}
								>
									{t(s === "cn" ? "landing.source.cn" : "landing.source.global")}
								</button>
							))}
						</span>
					</div>
				</footer>
			</main>
		</div>
	);
}
