import type { Dict } from "../../types";

/** 下载落地页域（#/download，2026-11-02）：公开页文案独立成片，随 lazy
 *  chunk 按需加载；en/landing.ts 用 satisfies 对齐本文件 key——漏译编译报错。 */
const landing: Dict = {
	// ── 页面标题 ──
	"landing.title": "CCHive · 下载",
	"landing.tagline": "Claude Code 会话浏览器——点开即读，随时接力",
	// iOS 不部署分发（部署矩阵 = macOS／Windows／Android／Web）：iPhone／iPad
	// 主卡给网页版入口，不给安装包预告
	"landing.web.title": "在浏览器中使用",
	"landing.web.desc": "iPhone／iPad 不提供安装包——用浏览器打开网页版，连接你运行 CCHive 的 Mac",
	"landing.web.open": "打开网页版",

	// ── 下载动作 ──
	"landing.dl.android": "下载 Android 版",
	"landing.dl.androidSub": "APK 安装包",
	"landing.dl.macos": "下载 macOS 版",
	"landing.dl.macosSub": "Apple Silicon · DMG 镜像",
	"landing.dl.macosAlt": "或下载 .app 压缩包（tar.gz）",
	"landing.dl.windows": "下载 Windows 版",
	"landing.dl.windowsSub": "Windows 10/11 · 安装包",
	"landing.dl.get": "下载",
	"landing.dl.downloading": "正在下载…",

	// ── 全部平台 ──
	"landing.other": "全部下载",
	"landing.platform.android": "Android",
	"landing.platform.macos": "macOS",
	"landing.platform.windows": "Windows",
	"landing.platform.web": "网页版",

	// ── 下载源 ──
	"landing.source": "下载源",
	"landing.source.cn": "国内源",
	"landing.source.global": "国际源",
	"landing.source.hint": "下载慢？切换下载源试试",

	// ── 版本 ──
	"landing.version": "最新版本 v{v}",
	"landing.notesTitle": "更新内容",

	// ── 特性（取产品真实能力）──
	"landing.f.browse.t": "会话浏览",
	"landing.f.browse.d": "点开即读本地会话，不依赖 claude 进程是否运行",
	"landing.f.stream.t": "实时对话",
	"landing.f.stream.d": "stream-json 逐行推送，工具调用与思考过程折叠可见",
	"landing.f.perm.t": "权限卡片",
	"landing.f.perm.d": "Allow／Deny 一键回写，全自动模式也能随时接管",
	"landing.f.device.t": "多设备派发",
	"landing.f.device.d": "手机连上 Mac，任务可以派给任意在线设备",
	"landing.f.term.t": "终端窗口",
	"landing.f.term.d": "独立终端窗口，全局快捷键随时唤起",
	"landing.f.mcp.t": "MCP 工具",
	"landing.f.mcp.d": "会话读取、任务派发、手机通知，Agent 可以直接调用",

	// ── MCP Server 安装入口（占位：分发体系另一会话落地后替换 URL）──
	"landing.mcp.title": "MCP Server",
	"landing.mcp.desc": "让 Agent 直接读取会话、派发任务、发送手机通知",
	"landing.mcp.download": "下载 MCP Server",
	"landing.mcp.installLabel": "安装",
	"landing.mcp.pending": "分发入口占位——MCP Server 安装包即将上线",

	// ── 加载兜底（chunk 加载失败/渲染异常）──
	"landing.loadFail": "页面加载失败，请检查网络后重试",
	"landing.retry": "重试",
};

export default landing;
