import { invoke } from "@tauri-apps/api/core";
import type { Settings } from "@/types";
import type { AppId } from "./types";

export const settingsApi = {
  async get(): Promise<Settings> {
    return await invoke("get_settings");
  },

  async save(settings: Settings): Promise<boolean> {
    return await invoke("save_settings", { settings });
  },

  async getConfigDir(appId: AppId): Promise<string> {
    return await invoke("get_config_dir", { app: appId });
  },

  async pickDirectory(defaultPath?: string): Promise<string | null> {
    return await invoke("pick_directory", { defaultPath });
  },

  async selectConfigDirectory(defaultPath?: string): Promise<string | null> {
    return await invoke("pick_directory", { defaultPath });
  },

  async openAppConfigFolder(): Promise<void> {
    await invoke("open_app_config_folder");
  },

  async openExternal(url: string): Promise<void> {
    try {
      const u = new URL(url);
      const scheme = u.protocol.replace(":", "").toLowerCase();
      if (scheme !== "http" && scheme !== "https") {
        throw new Error("Unsupported URL scheme");
      }
    } catch {
      throw new Error("Invalid URL");
    }
    await invoke("open_external", { url });
  },

  async setAutoLaunch(enabled: boolean): Promise<boolean> {
    return await invoke("set_auto_launch", { enabled });
  },

  async getToolVersions(
    tools?: string[],
    wslShellByTool?: Record<
      string,
      { wslShell?: string | null; wslShellFlag?: string | null }
    >,
    localOnly?: boolean,
  ): Promise<
    Array<{
      name: string;
      version: string | null;
      latest_version: string | null;
      error: string | null;
      installed_but_broken: boolean;
      managed_by?: "claude_desktop";
      desktop_app_detected?: boolean;
      env_type: "windows" | "wsl" | "macos" | "linux" | "unknown";
      wsl_distro: string | null;
      update_blocked_by_node: NodeRequirementGap | null;
    }>
  > {
    return await invoke("get_tool_versions", {
      tools,
      wslShellByTool,
      localOnly,
    });
  },

  async runToolLifecycleAction(
    tools: string[],
    action: "install" | "update" | "uninstall",
    wslShellByTool?: Record<
      string,
      { wslShell?: string | null; wslShellFlag?: string | null }
    >,
    uninstallPlan?: ToolUninstallPlan,
  ): Promise<void> {
    await invoke("run_tool_lifecycle_action", {
      tools,
      action,
      wslShellByTool,
      uninstallPlan,
    });
  },

  /** List every installation with its read-only uninstall preview; execution checks the chosen one is still current. */
  async prepareToolUninstall(
    tool: string,
    wslShellByTool?: Record<
      string,
      { wslShell?: string | null; wslShellFlag?: string | null }
    >,
  ): Promise<ToolUninstallCandidate[]> {
    return await invoke("prepare_tool_uninstall", { tool, wslShellByTool });
  },

  /** 探测各工具安装分布：枚举所有安装、标记冲突、生成锚定升级命令。
   *  诊断按钮、升级前确认、升级后补诊共用此命令，各取所需字段。 */
  async probeToolInstallations(
    tools: string[],
  ): Promise<ToolInstallationReport[]> {
    return await invoke("probe_tool_installations", { tools });
  },

  /** 「应用」页展示路径、来源和多处安装（和升级前的预检分开调用）。 */
  async listToolInstallations(
    tools: string[],
  ): Promise<ToolInstallationReport[]> {
    return await invoke("list_tool_installations", { tools });
  },
};

export interface ToolUninstallPlan {
  tool: string;
  path: string;
  real_path: string;
  command: string;
  native: boolean;
  wsl_distro: string | null;
}

/** 单处工具安装的诊断信息（多处安装冲突检测）。字段对应后端 ToolInstallation。 */
export interface ToolInstallation {
  path: string;
  version: string | null;
  runnable: boolean;
  error: string | null;
  source: string;
  is_path_default: boolean;
}

/** 卸载对话框里的一处安装：能自动卸载就带 plan，否则给出原因。对应后端 ToolUninstallCandidate。 */
/** 新版本要求的 Node（`engines.node` 原文）与这处安装用的 Node 版本。 */
export interface NodeRequirementGap {
  required: string;
  current: string;
}

export interface ToolUninstallCandidate extends ToolInstallation {
  plan: ToolUninstallPlan | null;
  unavailable_reason: string | null;
  /** 工具自己的更新程序会把这份装回来（Grok 的 npm 模式），单独删掉只是暂时的。 */
  reinstalled_by_updater: boolean;
}

/** 一次"探测工具安装分布"的结果。字段对应后端 ToolInstallationReport。 */
export interface ToolInstallationReport {
  tool: string;
  installs: ToolInstallation[];
  is_conflict: boolean;
  needs_confirmation: boolean;
  command: string;
  anchored: boolean;
  /** 默认那处是认不出安装渠道的原生可执行文件：不执行升级，command 为空。 */
  unmanaged: boolean;
}
