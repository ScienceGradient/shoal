import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { DatabaseUpgrade } from "./components/DatabaseUpgrade";
import "./index.css";
import "./shoal/fonts.css";
import i18n, { syncLanguageFromSettings } from "./i18n";
import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/components/theme-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { MotionConfig } from "framer-motion";
import { queryClient } from "@/lib/query";
import { settingsApi } from "@/lib/api";
import { Toaster } from "@/components/ui/sonner";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { message } from "@tauri-apps/plugin-dialog";
import { exit } from "@tauri-apps/plugin-process";
import { FrontendErrorBoundary } from "./components/FrontendErrorBoundary";
import {
  installGlobalErrorHandlers,
  reportFrontendError,
} from "./lib/frontendLogger";
import {
  MODELS_DEV_SYNC_CONFIG_QUERY_KEY,
  syncModelsDevPricingOnStartup,
} from "./lib/modelsDevAutoSync";
import { initializeWindowActivity } from "@/lib/windowActivity";
import { initializeInputModality } from "@/lib/inputModality";
import { applyMotionPref, useMotionPref } from "@/shoal/prefs";

installGlobalErrorHandlers();

// A class on body per platform, for the styles that differ
try {
  const ua = navigator.userAgent || "";
  const plat = (navigator.platform || "").toLowerCase();
  const isMac = /mac/i.test(ua) || plat.includes("mac");
  if (isMac) {
    document.body.classList.add("is-mac");
  }
} catch {
  // the platform could not be told: the default styles
}

/** framer-motion follows the motion setting too: only "follow the system" lets it read the system. */
function Motion({ children }: { children: React.ReactNode }) {
  const [motion] = useMotionPref();
  return (
    <MotionConfig reducedMotion={motion === "system" ? "user" : "always"}>
      {children}
    </MotionConfig>
  );
}

interface ConfigLoadErrorPayload {
  path?: string;
  error?: string;
  /** "db_version_too_new": the database was written by a newer version, and its own screen is shown */
  kind?: string;
}

/**
 * The configuration could not be read: say so and quit. There is no "cancel", the app cannot run on a broken
 * configuration, and nothing is rewritten.
 */
async function handleConfigLoadError(
  payload: ConfigLoadErrorPayload | null,
): Promise<void> {
  const path = payload?.path ?? "~/.shoal-workbench/config.json";
  const detail = payload?.error ?? "Unknown error";

  await message(
    i18n.t("errors.configLoadFailedMessage", {
      path,
      detail,
      defaultValue:
        "无法读取配置文件：\n{{path}}\n\n错误详情：\n{{detail}}\n\n请手动检查 JSON 是否有效，或从同目录的备份文件（如 config.json.bak）恢复。\n\n应用将退出以便您进行修复。",
    }),
    {
      title: i18n.t("errors.configLoadFailedTitle", {
        defaultValue: "配置加载失败",
      }),
      kind: "error",
    },
  );

  await exit(1);
}

try {
  void listen("configLoadError", async (evt) => {
    await handleConfigLoadError(evt.payload as ConfigLoadErrorPayload | null);
  });
} catch (e) {
  // no event bus (outside Tauri)
  reportFrontendError("config_load_error_listener", e);
}

async function bootstrap() {
  // Asked for at startup as well: the event may have been sent before the listener was there
  try {
    const initError = (await invoke(
      "get_init_error",
    )) as ConfigLoadErrorPayload | null;
    if (initError && initError.kind === "db_version_too_new") {
      ReactDOM.createRoot(document.getElementById("root")!).render(
        <React.StrictMode>
          <FrontendErrorBoundary>
            <ThemeProvider
              defaultTheme="system"
              storageKey="shoal-workbench-theme"
            >
              <DatabaseUpgrade payload={initError} />
              <Toaster />
            </ThemeProvider>
          </FrontendErrorBoundary>
        </React.StrictMode>,
      );
      return;
    }
    if (initError && (initError.path || initError.error)) {
      await handleConfigLoadError(initError);
      return;
    }
  } catch (e) {
    // the question failed: render the app
    reportFrontendError("get_init_error", e);
  }

  initializeWindowActivity();
  initializeInputModality();
  applyMotionPref();

  // The first paint's language is the one cached in localStorage; the saved one corrects it once read. It shares the
  // ["settings"] cache with useSettingsQuery, so Settings does not ask again.
  void queryClient
    .fetchQuery({ queryKey: ["settings"], queryFn: () => settingsApi.get() })
    .then((settings) => syncLanguageFromSettings(settings.language))
    .catch((error) => reportFrontendError("startup_language_sync", error));

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <FrontendErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider
            defaultTheme="system"
            storageKey="shoal-workbench-theme"
          >
            {/* with reduced motion on, framer-motion skips its movement */}
            <Motion>
              {/* hover tips show at once (HoverTip) */}
              <TooltipProvider delayDuration={0} skipDelayDuration={0}>
                <App />
              </TooltipProvider>
            </Motion>
            <Toaster />
          </ThemeProvider>
        </QueryClientProvider>
      </FrontendErrorBoundary>
    </React.StrictMode>,
  );

  void syncModelsDevPricingOnStartup()
    .then((result) => {
      if (!result.skipped) {
        return Promise.all([
          queryClient.invalidateQueries({ queryKey: ["usage"] }),
          queryClient.invalidateQueries({
            queryKey: MODELS_DEV_SYNC_CONFIG_QUERY_KEY,
          }),
        ]);
      }
    })
    .catch((error) => {
      // offline, or models.dev is away: the app starts all the same
      reportFrontendError("models_dev_startup_sync", error);
      void queryClient.invalidateQueries({
        queryKey: MODELS_DEV_SYNC_CONFIG_QUERY_KEY,
      });
    });
}

void bootstrap();
