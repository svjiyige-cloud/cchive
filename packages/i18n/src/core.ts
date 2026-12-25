/**
 * @unified-service/i18n —— 框架无关核心（core entry，零依赖、无框架、可在
 * 浏览器 / Node / Worker 运行；本文件不 import react）。
 *
 * 设计要点（自 unified-collector `web/src/i18n` 抽出，2026-10-25）：
 *
 * - **字典注入，不内置语言**：`configureI18n({ dicts })` / `registerDict()`
 *   从外部喂字典。vite 项目可用 `import.meta.glob` 聚合后交给 `mergeDictModules`
 *   或直接传普通对象——包不依赖任何构建器（通用性硬约束）。
 * - **扁平点分 key**（`auth.sendCode`）：值 = 字符串 | 函数（插值/复数/语序）。
 * - **检测链**：账号语言（显式偏好，云端）> localStorage 本机总线（storage
 *   事件跨窗广播，quick/浮层等第二个 WebView 即时跟随）> navigator.language
 *   （系统语言）> `defaultLocale`。
 * - **缺 key**：回落 `fallbackLocale` 字典，再回落 key 本身（可选 `onMissing`
 *   回调打日志——dev 暴露漏译，生产零噪音）。
 */

/** 语言标识。刻意用 `string` 而非 `"zh" | "en"`——由接入方按需收窄。 */
export type Locale = string;

/** 字典值：静态文案，或按参数求值的函数（复数/语序等各语言自主实现）。 */
export type DictValue = string | ((params: Record<string, unknown>) => string);

/** 一个语言的字典：扁平点分 key → 值。 */
export type Dict = Record<string, DictValue>;

/** `t()` 的插值参数。 */
export type TParams = Record<string, unknown> | undefined;

/** 柯里化后的翻译函数（`useT().t` / `tCurrent` 同形）。 */
export type TranslateFn = (key: string, params?: TParams) => string;

/** 本机总线 localStorage 的默认 key；接入方可经 `storageKey` 换成自己的。 */
export const LANG_LS_KEY = "i18n:lang";

/** 可视作 vite `import.meta.glob(..., { eager: true })` 结果的形状。 */
export type DictModules = Record<string, { default: Dict }>;

export interface I18nOptions {
  /** 字典表：locale → Dict。多次 configure 时按 locale 合并（同 key 后写覆盖）。 */
  dicts?: Record<Locale, Dict>;
  /** 缺 key 时的回落语言，默认 `"zh"`。 */
  fallbackLocale?: string;
  /** 系统语言也认不出时的兜底语言，默认取 `fallbackLocale`。 */
  defaultLocale?: string;
  /** 本机总线 localStorage key，默认 {@link LANG_LS_KEY}。 */
  storageKey?: string;
  /** 自定义语言归一（如 `zh-Hant-TW` → `zh-Hant`）；默认取主语言并校验字典是否存在。 */
  normalizeLocale?: (raw: string | null | undefined) => Locale | null;
  /** 缺 key 回调（dev 打日志用；不传则静默）。 */
  onMissing?: (locale: Locale, key: string) => void;
}

const state: Required<Omit<I18nOptions, "normalizeLocale" | "onMissing" | "dicts">> & {
  dicts: Record<Locale, Dict>;
  normalizeLocale?: I18nOptions["normalizeLocale"];
  onMissing?: I18nOptions["onMissing"];
} = {
  dicts: {},
  fallbackLocale: "zh",
  defaultLocale: "zh",
  storageKey: LANG_LS_KEY,
  normalizeLocale: undefined,
  onMissing: undefined,
};

/** 账号语言（模块级快照——非组件的函数库取文案用，Provider 每次渲染同步）。 */
let moduleAccountLang: string | null = null;
/** 当前语言模块级快照（`currentLocale()` / `tCurrent()` 的数据源）。 */
let moduleLocale: Locale = state.defaultLocale;

const subs = new Set<() => void>();
const emit = () => {
  for (const f of subs) f();
};

function lsGet(): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(state.storageKey);
  } catch {
    return null; // 隐私模式/无 storage：当没有本机偏好
  }
}

function lsSet(value: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value == null) localStorage.removeItem(state.storageKey);
    else localStorage.setItem(state.storageKey, value);
  } catch {
    /* 写失败=跟随系统，不反噬业务 */
  }
}

/** 默认归一：小写、取 `-`/`_` 前主语言；字典已配置且不含该语言 → null。 */
function defaultNormalize(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const base = String(raw).trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  if (!base) return null;
  const known = Object.keys(state.dicts);
  if (known.length > 0 && !known.includes(base)) return null;
  return base;
}

function normalize(raw: string | null | undefined): Locale | null {
  return (state.normalizeLocale ?? defaultNormalize)(raw);
}

/** 系统语言（WKWebView / Android WebView 的 navigator.language 均为系统语言）。 */
export function systemLocale(): Locale {
  const nav = typeof navigator === "undefined" ? null : navigator.language;
  return normalize(nav) ?? state.defaultLocale;
}

/**
 * 语言解析（检测链的纯函数形态——Provider、测试、非组件路径共用）。
 * 账号语言 > 本机总线 > 系统语言 > defaultLocale。
 */
export function resolveLocale(
  accountLang?: string | null,
  lsValue?: string | null,
): Locale {
  return normalize(accountLang) ?? normalize(lsValue) ?? systemLocale();
}

/** 当前生效语言（模块快照——非组件代码用）。 */
export function currentLocale(): Locale {
  return moduleLocale;
}

/** 本机总线的原始值（`useSyncExternalStore` 的 snapshot / 手动取用）。 */
export function getStoredLocale(): string | null {
  return lsGet();
}

/** 内部：Provider 渲染期把权威语言写回模块快照（不触发通知，避免渲染期扇出）。 */
export function syncModuleLocale(locale: Locale, accountLang?: string | null): void {
  moduleAccountLang = accountLang ?? null;
  moduleLocale = locale;
}

/**
 * 配置（幂等、可多次调用）：后续调用按字段覆盖，`dicts` 按 locale 合并。
 * 应用通常在入口模块调一次；分片加载按域 `registerDict` 补充即可。
 */
export function configureI18n(opts: I18nOptions = {}): void {
  if (opts.dicts) {
    for (const [locale, dict] of Object.entries(opts.dicts)) {
      state.dicts[locale] = { ...(state.dicts[locale] ?? {}), ...dict };
    }
  }
  if (opts.fallbackLocale) state.fallbackLocale = opts.fallbackLocale;
  if ("defaultLocale" in opts && opts.defaultLocale) state.defaultLocale = opts.defaultLocale;
  else if (opts.fallbackLocale) state.defaultLocale = opts.fallbackLocale;
  if (opts.storageKey) state.storageKey = opts.storageKey;
  if ("normalizeLocale" in opts) state.normalizeLocale = opts.normalizeLocale;
  if ("onMissing" in opts) state.onMissing = opts.onMissing;
  moduleLocale = resolveLocale(moduleAccountLang, lsGet());
  emit();
}

/** 按语言补字典（同 locale 重复注册为浅合并，后写覆盖）。 */
export function registerDict(locale: Locale, dict: Dict): void {
  state.dicts[locale] = { ...(state.dicts[locale] ?? {}), ...dict };
  emit();
}

/** 当前配置的只读快照（调试/诊断用）。 */
export function getI18nOptions(): Readonly<I18nOptions> {
  return {
    dicts: state.dicts,
    fallbackLocale: state.fallbackLocale,
    defaultLocale: state.defaultLocale,
    storageKey: state.storageKey,
    normalizeLocale: state.normalizeLocale,
    onMissing: state.onMissing,
  };
}

/**
 * 聚合 `import.meta.glob("./locales/zh/*.ts", { eager: true })` 的结果：
 * 每个域文件 `export default` 一个 Dict，合并成一个扁平常量表。
 * （非 vite 项目直接手写普通对象传 `configureI18n` 即可，无需此函数。）
 */
export function mergeDictModules(mods: DictModules): Dict {
  const out: Dict = {};
  for (const mod of Object.values(mods)) Object.assign(out, mod.default);
  return out;
}

/** `{name}` 插值（缺参留空串，与旧实现一致）。 */
export function interpolate(template: string, params?: TParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ""));
}

function lookup(locale: Locale, key: string): DictValue | undefined {
  return state.dicts[locale]?.[key] ?? state.dicts[state.fallbackLocale]?.[key];
}

/** 翻译：缺 key 回落 fallbackLocale，再回落 key 本身。 */
export function translate(locale: Locale, key: string, params?: TParams): string {
  const v = lookup(locale, key);
  if (v == null) {
    state.onMissing?.(locale, key);
    return key;
  }
  const s = typeof v === "function" ? v(params ?? {}) : v;
  return interpolate(s, params);
}

/**
 * 缺 key 返回 null（错误码映射等「映射不到要回落服务端原文」的场景用——
 * 不能像 `translate` 那样退回 key 本身）。
 */
export function tryTranslate(locale: Locale, key: string, params?: TParams): string | null {
  const v = lookup(locale, key);
  if (v == null) return null;
  const s = typeof v === "function" ? v(params ?? {}) : v;
  return interpolate(s, params);
}

/** 函数库取文案（当前语言柯里化——`tCurrent("a.b", {n})`，与 `useT().t` 同形）。 */
export function tCurrent(key: string, params?: TParams): string {
  return translate(moduleLocale, key, params);
}

/** 订阅语言变化（本窗 `setUILang` 写 + 别窗 storage 事件都触发）。 */
export function subscribeLocale(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

/**
 * 切换语言（本机总线即全窗跟随：写入 + 通知本窗；别窗靠 storage 事件）。
 * `null` = 清除偏好、跟随系统。云端账号偏好由接入方另行保存。
 */
export function setUILang(locale: Locale | null): void {
  lsSet(locale);
  moduleLocale = resolveLocale(moduleAccountLang, lsGet());
  emit();
}

// 别窗切换语言 → 本窗即时跟随（storage 事件不回派给写入者，本窗由 setUILang 通知）。
// 模块加载即挂（Node/Worker 无 window 自动跳过）；key 每次事件现读 state，换
// storageKey 后无需重挂。
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== state.storageKey) return;
    moduleLocale = resolveLocale(moduleAccountLang, lsGet());
    emit();
  });
}

moduleLocale = resolveLocale(null, lsGet());
