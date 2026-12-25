// ─── i18n 业务壳（通用基建在包 @unified-service/i18n，2026-10-25 接入）───
// 字典注入／检测链／跨窗广播／React 绑定全在包里（2026-11-02 自包含改造起
// vendored 于本仓 packages/i18n，源头 unified-collector/packages/i18n）。
// 本文件只留 CCHive 胶水，调用点一律仍从 "@/i18n" 走：
//   ① 字典 glob 聚合（vite 专属；文案与字典文件留在业务仓库）
// 语言检测链：localStorage `cchive:lang`（本机偏好，storage 事件跨窗广播）
// > navigator.language（系统语言）> zh（默认中文，与既有行为一致）。
import { configureI18n, mergeDictModules, type Dict } from "@unified-service/i18n";

// 字典按域分文件（locales/{zh,en}/<domain>.ts）经 glob 自动聚合——分片并行灌
// 文案只新增文件，零改本文件防编辑冲突；key 扁平点分（chat.send），值支持
// {n} 插值与函数值（复数/语序，zh/en 各写）。eager——字典随包，离线可用。
const zhModules = import.meta.glob<{ default: Dict }>("./locales/zh/*.ts", { eager: true });
const enModules = import.meta.glob<{ default: Dict }>("./locales/en/*.ts", { eager: true });

/** localStorage `cchive:lang`：语言偏好总线（写它 + storage 事件 = 跨窗跟随）。 */
export const LANG_LS_KEY = "cchive:lang";

configureI18n({
	dicts: { zh: mergeDictModules(zhModules), en: mergeDictModules(enModules) },
	fallbackLocale: "zh",
	storageKey: LANG_LS_KEY,
	// dev 下漏译打日志暴露（生产静默）
	onMissing: import.meta.env.DEV
		? (_locale, key) => console.warn(`[i18n] 缺 key: ${key}`)
		: undefined,
});

// 包 API 原样透传（调用点不直连包，统一从 "@/i18n" 进——换实现只改本文件）
export {
	currentLocale,
	getStoredLocale,
	resolveLocale,
	setUILang,
	subscribeLocale,
	systemLocale,
	tCurrent,
	translate,
	tryTranslate,
} from "@unified-service/i18n";
export { I18nProvider, useLocale, useT } from "@unified-service/i18n/react";
export type { Dict, DictValue, Locale } from "./types";
