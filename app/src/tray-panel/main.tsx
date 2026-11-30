import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../index.css";
import "../shoal/fonts.css";
import "./tray-panel.css";
import "../i18n";
import { FrontendErrorBoundary } from "@/components/FrontendErrorBoundary";
import { installGlobalErrorHandlers } from "@/lib/frontendLogger";
import { applyMotionPref } from "@/shoal/prefs";
import { TrayPanel } from "./TrayPanel";

installGlobalErrorHandlers();
// The motion setting from Settings, as in the main window: read at start, when the main window changes it (both
// windows share localStorage) and each time the panel shows
applyMotionPref();
window.addEventListener("storage", applyMotionPref);
document.addEventListener("visibilitychange", applyMotionPref);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <FrontendErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TrayPanel />
      </QueryClientProvider>
    </FrontendErrorBoundary>
  </React.StrictMode>,
);
