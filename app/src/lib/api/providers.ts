import { invoke } from "@tauri-apps/api/core";
import type { Provider } from "@/types";
import type { AppId } from "./types";
import type { TerminalInfo, TerminalSize } from "./shoal";

export interface OpenTerminalOptions {
  cwd?: string;
  /** Skip permission prompts: `--dangerously-skip-permissions` for Claude Code, `--dangerously-bypass-approvals-and-sandbox` for Codex */
  skipPermissions?: boolean;
  /** Added after the generated arguments; the backend splits them on whitespace, a quoted run counting as one */
  extraArgs?: string;
  /** Record the session's output (in-app terminals only); a session of your own is not recorded unless asked */
  record?: boolean;
}

/** A client's model sources (cards), kept in the app's database. */
export const providersApi = {
  async getAll(appId: AppId): Promise<Record<string, Provider>> {
    return await invoke("get_providers", { app: appId });
  },

  async update(provider: Provider, appId: AppId): Promise<boolean> {
    return await invoke("update_provider", { provider, app: appId });
  },

  async delete(id: string, appId: AppId): Promise<boolean> {
    return await invoke("delete_provider", { id, app: appId });
  },

  async updateTrayMenu(): Promise<boolean> {
    return await invoke("update_tray_menu");
  },

  /** Starts the client on this source in a terminal of the app (the session host), not in another program */
  async openTerminalInApp(
    providerId: string,
    appId: AppId,
    size: TerminalSize,
    options?: OpenTerminalOptions,
  ): Promise<TerminalInfo> {
    const { cwd, skipPermissions, extraArgs, record } = options ?? {};
    return await invoke("open_provider_terminal_in_app", {
      providerId,
      app: appId,
      cwd,
      skipPermissions,
      extraArgs,
      record,
      ...size,
    });
  },
};
