import { Highlight, Prism } from "prism-react-renderer";
import type { PrismTheme } from "prism-react-renderer";
import { CopyBtn } from "@/components/ui/copy-btn";
import { useIsDark } from "@/hooks/useIsDark";
import "@/lib/prism-extra";

/** 超过该长度不做语法着色(直接纯文本)，防 WKWebView 渲染卡顿 */
const HL_MAX = 60_000;

/** 语言别名归一(fence 里的俗称 → prism 语言 id) */
const LANG_ALIAS: Record<string, string> = {
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	console: "bash",
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	ts: "typescript",
	rs: "rust",
	py: "python",
	kt: "kotlin",
	yml: "yaml",
	md: "markdown",
	html: "markup",
	xml: "markup",
	svg: "markup",
	jsonc: "json",
	webmanifest: "json",
};

function normalizeLang(cls: string | undefined): string | null {
	const raw = (cls ?? "").replace(/^language-/, "").toLowerCase().trim();
	if (!raw || ["plain", "plaintext", "text", "txt"].includes(raw)) return null;
	const lang = LANG_ALIAS[raw] ?? raw;
	return Prism.languages[lang] ? lang : null;
}

/** 正文代码块配色（深色主题：深底亮字）：色相收敛在蓝紫 / 青绿 / 琥珀三档，
    贴整体 muted 质感 */
const CC_CODE_THEME: PrismTheme = {
	plain: { color: "#E4E4E7" },
	styles: [
		{ types: ["comment", "prolog", "doctype", "cdata"], style: { color: "#878C98", fontStyle: "italic" } },
		{ types: ["punctuation", "operator", "url"], style: { color: "#B4B9C4" } },
		{ types: ["keyword", "control", "directive", "unit", "tag", "selector", "atrule", "important"], style: { color: "#A5B4F4" } },
		{ types: ["attr-name", "property", "variable"], style: { color: "#8EC7E8" } },
		{ types: ["string", "char", "attr-value", "regex", "inserted"], style: { color: "#9FDBA4" } },
		{ types: ["number", "boolean", "symbol", "constant"], style: { color: "#E6B45C" } },
		{ types: ["function", "function-variable"], style: { color: "#7FC4E8" } },
		{ types: ["class-name", "maybe-class-name", "builtin", "class", "entity"], style: { color: "#E0AC7E" } },
		{ types: ["deleted"], style: { color: "#E58E96" } },
	],
};

/** 浅色主题：浅底深字，同一套色相档位整体压暗（浅色画布上可读的饱和度） */
const CC_CODE_THEME_LIGHT: PrismTheme = {
	plain: { color: "#3A3D46" },
	styles: [
		{ types: ["comment", "prolog", "doctype", "cdata"], style: { color: "#8B8F98", fontStyle: "italic" } },
		{ types: ["punctuation", "operator", "url"], style: { color: "#6B7080" } },
		{ types: ["keyword", "control", "directive", "unit", "tag", "selector", "atrule", "important"], style: { color: "#6A7FDB" } },
		{ types: ["attr-name", "property", "variable"], style: { color: "#3F8FBF" } },
		{ types: ["string", "char", "attr-value", "regex", "inserted"], style: { color: "#4E9A5B" } },
		{ types: ["number", "boolean", "symbol", "constant"], style: { color: "#B07D2E" } },
		{ types: ["function", "function-variable"], style: { color: "#3E8FC0" } },
		{ types: ["class-name", "maybe-class-name", "builtin", "class", "entity"], style: { color: "#B06C3F" } },
		{ types: ["deleted"], style: { color: "#C25E66" } },
	],
};

/**
 * markdown 代码块渲染器(替代原 MessageItem 里的 codeProps，用法一致):
 * 顶部 header 行(左语言角标、右复制按钮)不参与横向滚动，只有代码区滚动——
 * 按钮不会跟着长行滚走；识别不了的语言或超长内容退回纯文本。
 */
export function MarkdownCode(props: React.ComponentProps<"code">) {
	const { className, children } = props;
	const isBlock = /language-/.test(className ?? "");
	if (!isBlock)
		return <code className={className}>{children}</code>;
	const raw = String(children);
	const badge = (className ?? "").replace("language-", "");
	const lang = raw.length <= HL_MAX ? normalizeLang(className) : null;
	const dark = useIsDark();
	return (
		<div className="cc-code group">
			<div className="cc-code-head">
				{badge && <span className="cc-code-lang">{badge}</span>}
				{/* 颜色交给 .cc-code-head 的 CSS 变量（随主题切换），这里只管布局；
				    touch-keep＝触摸端无 hover，复制按钮常显 */}
				<CopyBtn text={raw} className="ml-auto" hover="group-hover:opacity-100 touch-keep" />
			</div>
			<div className="cc-code-scroll">
				{lang ? (
					<Highlight theme={dark ? CC_CODE_THEME : CC_CODE_THEME_LIGHT} code={raw.replace(/\n$/, "")} language={lang}>
						{({ tokens, getTokenProps }) => (
							<code className={className}>
								{tokens.map((line, i) => (
									<span key={i}>
										{line.map((token, j) => (
											<span key={j} {...getTokenProps({ token })} />
										))}
										{i < tokens.length - 1 && "\n"}
									</span>
								))}
							</code>
						)}
					</Highlight>
				) : (
					<code className={className}>{children}</code>
				)}
			</div>
		</div>
	);
}
