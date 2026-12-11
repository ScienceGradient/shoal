import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import { en, zh } from "./locales";
import { LANGUAGES, languageOf, type Language } from "./languages";

const DEFAULT_LANGUAGE: Language = "zh";

const isLanguage = (value: unknown): value is Language =>
  LANGUAGES.includes(value as Language);

const getInitialLanguage = (): Language => {
  if (typeof window !== "undefined") {
    try {
      const stored = window.localStorage.getItem("language");
      if (isLanguage(stored)) {
        return stored;
      }
    } catch (error) {
      console.warn("[i18n] Failed to read stored language preference", error);
    }
  }

  // 认得出系统语言、但界面没有这种语言（德、法、日…）时用英文：英文大多数人能读，简中几乎不能
  return (
    languageOf(
      typeof navigator !== "undefined"
        ? (navigator.language ?? navigator.languages?.[0])
        : undefined,
    ) ?? DEFAULT_LANGUAGE
  );
};

const resources = {
  en: { translation: en },
  zh: { translation: zh },
};

i18n.use(initReactI18next).init({
  resources,
  lng: getInitialLanguage(), // 根据本地存储或系统语言选择默认语言
  fallbackLng: "en", // 如果缺少中文翻译则退回英文

  interpolation: {
    escapeValue: false, // React 已经默认转义
  },

  // 开发模式下显示调试信息
  debug: false,
});

/** The page's lang names the interface's language, so the stylesheet can set Chinese apart (src/index.css) */
const markLanguage = (language: string): void => {
  if (typeof document === "undefined") return;
  document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
};
markLanguage(i18n.language);
i18n.on("languageChanged", markLanguage);

/**
 * 用后端 settings.json 里保存的语言校正界面语言。
 *
 * 首屏语言取自 localStorage（同步可读），但它只是缓存：开发版与正式版的
 * WebView 来源不同、WebView 数据被清空时都会读不到或读到旧值，界面就落到
 * 系统语言。启动后拿到后端设置再对一次，不一致时切换并回写缓存。
 */
export const syncLanguageFromSettings = (language?: string | null): void => {
  if (!isLanguage(language)) return;

  if (i18n.language !== language) {
    void i18n.changeLanguage(language);
  }

  try {
    if (window.localStorage.getItem("language") !== language) {
      window.localStorage.setItem("language", language);
    }
  } catch (error) {
    console.warn("[i18n] Failed to persist language preference", error);
  }
};

export default i18n;
