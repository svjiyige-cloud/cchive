/**
 * @unified-service/i18n/react —— React 绑定（子入口，`@unified-service/i18n/react`）。
 * core 不依赖 React；只有这里 import react（peer dependency，可选安装）。
 */
import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import {
  currentLocale,
  getStoredLocale,
  resolveLocale,
  subscribeLocale,
  syncModuleLocale,
  translate,
  type Locale,
  type TranslateFn,
} from "./core.js";

export interface I18nContextValue {
  /** 当前生效语言。 */
  locale: Locale;
  /** 当前语言的翻译函数（缺 key 回落 fallbackLocale）。 */
  t: TranslateFn;
}

// 无 Provider 时的兜底（函数库/漏挂 Provider 也不崩）：语言实时读模块快照。
const Ctx = createContext<I18nContextValue>({
  get locale() {
    return currentLocale();
  },
  t: (key, params) => translate(currentLocale(), key, params),
});

export interface I18nProviderProps {
  children: ReactNode;
  /**
   * 账号语言（显式偏好，检测链最高优先级）。未登录/未加载传 null 或省略。
   * 接入方的 Provider 包装通常从自己的鉴权 hook 取这个值。
   */
  accountLang?: string | null;
}

/**
 * 挂在应用根部（多入口壳同一 root 渲染树时每棵树各挂一个）。
 * 订阅本机总线（storage 事件跨窗跟随），账号语言变化即时生效。
 * 字典/回落语言/storage key 走 `configureI18n`（应用入口配置一次）。
 */
export function I18nProvider({ children, accountLang = null }: I18nProviderProps) {
  const ls = useSyncExternalStore(subscribeLocale, getStoredLocale, getStoredLocale);
  const locale = resolveLocale(accountLang, ls);
  // 模块快照同步（非组件的 tCurrent/currentLocale 跟随账号语言）——不扇出通知。
  syncModuleLocale(locale, accountLang);
  const t = useMemo<TranslateFn>(
    () => (key, params) => translate(locale, key, params),
    [locale],
  );
  const value = useMemo(() => ({ locale, t }), [locale, t]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 组件内取 `{ locale, t }`（语言切换自动重渲）。 */
export function useT(): I18nContextValue {
  return useContext(Ctx);
}

/** 只要当前语言。 */
export function useLocale(): Locale {
  return useContext(Ctx).locale;
}
