# Commands the page invokes

Every command the page calls with `invoke`: where it is called from (under `src/`), the argument object as the page
sends it (Tauri maps the camelCase names to the Rust arguments' snake_case), and the shape the page reads back, from
its TS types (`src/lib/api/*.ts`, `src/types*.ts`). `—` is no arguments.

| Command | Called from | Arguments | Returns |
| --- | --- | --- | --- |
| `ack_pending_deeplink` | `lib/api/deeplink.ts` | `{ id }` | `void` |
| `copy_text_to_clipboard` | `lib/clipboard.ts` | `{ text }` | `void` |
| `delete_model_pricing` | `lib/api/usage.ts` | `{ modelId }` | `void` |
| `delete_provider` | `lib/api/providers.ts` | `{ id, app: appId }` | `boolean` |
| `delete_session` | `lib/api/sessions.ts` | `{ providerId, sessionId, sourcePath, }` | `boolean` |
| `delete_sessions` | `lib/api/sessions.ts` | `{ items }` | `DeleteSessionResult[]` |
| `export_session_markdown` | `lib/api/sessions.ts` | `{ defaultName, content }` | `string \| null` |
| `fetch_models_for_config` | `lib/api/model-fetch.ts` | `{ baseUrl, apiKey, isFullUrl, modelsUrl, customUserAgent, apiFormat: options?.apiFormat, requestHeaders: options?.requestHeaders, }` | `FetchedModel[]` |
| `get_config_dir` | `lib/api/settings.ts` | `{ app: appId }` | `string` |
| `get_global_proxy_url` | `lib/api/globalProxy.ts` | — | `string \| null` |
| `get_init_error` | `main.tsx` | — | `{ path?, error?, kind?: "db_version_too_new" } \| null` |
| `get_model_pricing` | `lib/api/usage.ts` | — | `ModelPricing[]` |
| `get_model_stats` | `lib/api/usage.ts` | `{ startDate, endDate, appType, providerName, model, }` | `ModelStats[]` |
| `get_models_dev_sync_config` | `lib/api/usage.ts` | — | `ModelsDevSyncState` |
| `get_pi_session_discovery` | `lib/api/pi.ts` | — | `PiSessionDiscovery` |
| `get_provider_stats` | `lib/api/usage.ts` | `{ startDate, endDate, appType, providerName, model, }` | `ProviderStats[]` |
| `get_providers` | `lib/api/providers.ts` | `{ app: appId }` | `Record<string, Provider>` |
| `get_request_detail` | `lib/api/usage.ts` | `{ requestId }` | `RequestLog \| null` |
| `get_request_logs` | `lib/api/usage.ts` | `{ filters, page, pageSize, }` | `PaginatedLogs` |
| `get_session_block_content` | `lib/api/sessions.ts` | `{ providerId, sourcePath, contentRef, offset: page.offset, limit: page.limit, }` | `BlockContent` |
| `get_session_image` | `lib/api/sessions.ts` | `{ providerId, sourcePath, image, }` | `ArrayBuffer` |
| `get_session_messages` | `lib/api/sessions.ts` | `{ providerId, sourcePath }` | `SessionMessage[]` |
| `get_session_usage_last_sync` | `lib/api/usage.ts` | — | `number \| null` |
| `get_session_usage_summary` | `lib/api/usage.ts` | `{ appType, sessionId }` | `UsageSummary` |
| `get_settings` | `lib/api/settings.ts` | — | `Settings` |
| `get_subscription_quota` | `lib/api/subscription.ts` | `refresh ? { tool, refresh } : { tool }` | `SubscriptionQuota` |
| `get_tool_versions` | `lib/api/settings.ts` | `{ tools, wslShellByTool }` | `ToolVersion[]`: `{ name, version, latest_version, error, installed_but_broken, env_type: "windows" \| "wsl" \| "macos" \| "linux" \| "unknown", wsl_distro, update_blocked_by_node }` |
| `get_usage_first_date` | `lib/api/usage.ts` | `{ appType, providerName, model, }` | `string \| null` |
| `get_usage_summary` | `lib/api/usage.ts` | `{ startDate, endDate, appType, providerName, model, }` | `UsageSummary` |
| `get_usage_summary_by_app` | `lib/api/usage.ts` | `{ startDate, endDate, providerName, model, }` | `UsageSummaryByApp[]` |
| `get_usage_trends` | `lib/api/usage.ts` | `{ startDate, endDate, appType, providerName, model, }` | `DailyStats[]` |
| `import_from_deeplink_unified` | `lib/api/deeplink.ts` | `{ request }` | `{ type: "provider"; id: string }` |
| `list_sessions` | `lib/api/sessions.ts` | — | `SessionMeta[]` |
| `list_tool_installations` | `lib/api/settings.ts` | `{ tools }` | `ToolInstallationReport[]` |
| `local_mas_add_route` | `shoal/LocalMasPage.tsx` | `{ id, name, role, from: from ?? null, }` | `LocalProject` |
| `local_mas_confirm_check` | `shoal/LocalMasPage.tsx` | `{ id, name, sha256 }` | `LocalProject` |
| `local_mas_create` | `shoal/LocalMasPage.tsx` | `{ draft }` | `LocalProject` |
| `local_mas_forge` | `shoal/LocalMasPage.tsx` | — | `string \| null` (why the kernel cannot start here, or nothing) |
| `local_mas_judge` | `shoal/LocalMasPage.tsx` | `{ id, name }` | `LocalProject` |
| `local_mas_plan` | `shoal/LocalMasPage.tsx` | `{ id, plan }` | `LocalProject` |
| `local_mas_projects` | `shoal/LocalMasPage.tsx` | — | `LocalProject[]` |
| `local_mas_routes` | `shoal/LocalMasPage.tsx` | `{ id }` | `LocalRouteNow[]` |
| `local_mas_run` | `shoal/LocalMasPage.tsx` | `{ id }` | `LocalProject` |
| `local_mas_start` | `shoal/LocalMasPage.tsx` | `{ id, name, app, resume: resume ?? null, ...size, }` | `TerminalInfo` |
| `local_mas_switch` | `shoal/LocalMasPage.tsx` | `{ id, plan }` | `LocalProject` |
| `open_app_config_folder` | `components/DatabaseUpgrade.tsx`, `lib/api/settings.ts` | — | `void` |
| `open_external` | `components/DatabaseUpgrade.tsx`, `components/sessions/reader/SessionMarkdown.tsx`, `lib/api/settings.ts` | `{ url: releaseUrl() }` | `void` |
| `open_provider_terminal_in_app` | `lib/api/providers.ts` | `{ providerId, app: appId, cwd, skipPermissions, extraArgs, record, ...size, }` | `TerminalInfo` |
| `peek_pending_deeplink` | `lib/api/deeplink.ts` | — | `PendingDeepLinkEntry \| null` |
| `perf_mark` | `shoal/StartMarks.tsx` | `{ name: "first-paint" \| "ready" }` | `void` (errors ignored) |
| `pick_directory` | `lib/api/settings.ts` | `{ defaultPath }` | `string \| null` |
| `prepare_tool_uninstall` | `lib/api/settings.ts` | `{ tool, wslShellByTool }` | `ToolUninstallCandidate[]` |
| `probe_tool_installations` | `lib/api/settings.ts` | `{ tools }` | `ToolInstallationReport[]` |
| `queryProviderUsage` | `lib/api/usage.ts` | `{ providerId, app: appId }` | `UsageResult` |
| `quota_history` | `lib/api/subscription.ts` | — | `Tide`: `{ "<client>:<window>": { past: { resetsAt, used }[], current: { resetsAt, used, at, span } \| null, readings: { at, used }[] } }` |
| `quota_history_import` | `lib/api/subscription.ts` | `{ tide }` (what `localStorage["shoal-workbench-tide"]` held) | `Tide`, with it taken in |
| `rebuild_codex_usage` | `lib/api/usage.ts` | — | `SessionSyncResult` |
| `record_models_dev_sync_result` | `lib/api/usage.ts` | `{ syncedAt, error }` | `void` |
| `reveal_session_path` | `components/sessions/reader/PathChip.tsx` | `{ path }` | `boolean` (not read) |
| `run_tool_lifecycle_action` | `lib/api/settings.ts` | `{ tools, action, wslShellByTool, uninstallPlan, }` | `void` |
| `save_models_dev_sync_config` | `lib/api/usage.ts` | `{ config }` | `void` |
| `save_settings` | `lib/api/settings.ts` | `{ settings }` | `boolean` |
| `scan_local_proxies` | `lib/api/globalProxy.ts` | — | `DetectedProxy[]` |
| `set_auto_launch` | `lib/api/settings.ts` | `{ enabled }` | `boolean` |
| `set_global_proxy_url` | `lib/api/globalProxy.ts` | `{ url }` | `void` |
| `set_window_theme` | `components/theme-provider.tsx` | `{ theme: "dark" \| "light" \| "system" }` | `void` (errors ignored) |
| `shift_card_save` | `shoal/shift.ts` | `{ id, name, png }` (`png`: the card as base64) | `{ path }`: where it was written under `~/Pictures/Shoal`, never over another file |
| `shift_confirm` | `shoal/shift.ts` | `{ id }` | `Shift` |
| `shift_end` | `shoal/shift.ts` | `{ id }` | `Shift` |
| `shift_now` | `shoal/shift.ts` | — | `Shift \| null`: the shift that is armed, planning, waiting for the OK, running or paused |
| `shift_past` | `shoal/shift.ts` | — | `Shift[]`: ended shifts, newest first, without their `log` |
| `shift_pause` | `shoal/shift.ts` | `{ id }` | `Shift` |
| `shift_resume` | `shoal/shift.ts` | `{ id }` | `Shift` |
| `shift_say` | `shoal/shift.ts` | `{ id, text }` | `Shift` (the line is typed to the lead as the person's) |
| `shift_start` | `shoal/shift.ts` | `{ asked, source, budget }` | `Shift` |
| `shift_take_back` | `shoal/shift.ts` | `{ id }` | `{ branch }`: an own project's merged work, fetched into a branch of the person's repository |
| `shift_tray` | `shoal/shift.ts` | — | `ShiftTray \| null`: the running shift as the tray says it |
| `shift_wake` | `shoal/shift.ts` | `{ id, on }` | `Shift` |
| `shoal_agents_now` | `lib/api/shoal.ts` | — | `AgentNow[]` |
| `shoal_channel_waiting` | `lib/api/shoal.ts` | — | `Record<string, number>` |
| `shoal_channels` | `lib/api/shoal.ts` | — | `string \| null` |
| `shoal_client_sign_in` | `lib/api/shoal.ts` | `{ app, ...size }` | `TerminalInfo` |
| `shoal_client_status` | `lib/api/shoal.ts` | — | `ClientStatus[]` |
| `shoal_continue_outside` | `lib/api/shoal.ts` | `{ app, session, cwd: cwd ?? null, ...size, }` | `TerminalInfo` |
| `shoal_env_keys` | `lib/api/shoal.ts` | — | `string[]` |
| `shoal_job_folder` | `lib/api/shoal.ts` | `{ login, task, hand }` (`hand`: `"take" \| "review" \| "propose"`) | `string` |
| `shoal_kit_add` | `lib/api/shoal.ts` | `{ client }` | `void` |
| `shoal_kit_add_cancel` | `lib/api/shoal.ts` | — | `void` |
| `shoal_kit_doctor` | `lib/api/shoal.ts` | — | `KitDoctor`: `{ ok, checks: { ok, what, fix }[] }` |
| `shoal_kit_link` | `lib/api/shoal.ts` | `{ hooks: options.hooks ?? null, writes: options.writes ?? null, }` | `KitStatus` |
| `shoal_kit_login` | `lib/api/shoal.ts` | `{ login }`: `{ clients, operator, site }` | `void` |
| `shoal_kit_status` | `lib/api/shoal.ts` | `{ checked }` | `KitStatus` |
| `shoal_kit_switch_in_terminal` | `lib/api/shoal.ts` | `{ which: "no-hooks" \| "allow-writes", ...size }` | `TerminalInfo` |
| `shoal_kit_unlink` | `lib/api/shoal.ts` | — | `KitStatus` |
| `shoal_kit_update` | `lib/api/shoal.ts` | — | `KitStatus` |
| `shoal_launch_in_app` | `lib/api/shoal.ts` | `{ login, job: job ?? null, ...size, }` | `TerminalInfo` |
| `shoal_link` | `lib/api/shoal.ts` | — | `ShoalLink` |
| `shoal_node_fetch` | `lib/api/shoal.ts` | — | `string`: the version fetched into `~/.shoal/node/`; fails as `nodeStopped` when stopped |
| `shoal_node_fetch_stop` | `lib/api/shoal.ts` | — | `void` |
| `shoal_node_newer` | `lib/api/shoal.ts` | — | `NodeBuild \| null`: the newest Node.js 22 where the command runs on an older one the app fetched |
| `shoal_node_offer` | `lib/api/shoal.ts` | — | `NodeBuild`: `{ version, file, url, sha256, size: number \| null }` |
| `shoal_notify` | `lib/api/shoal.ts` | `{ title, body }` | `void` |
| `shoal_open_tool_in_app` | `lib/api/shoal.ts` | `{ tool, cwd: options.cwd ?? null, ...size, record: options.record ?? null, }` | `TerminalInfo` |
| `shoal_open_url` | `lib/api/shoal.ts` | `{ link }` | `KitOpened`: `{ kind, say: string \| null, site, task, repo, issue: number \| null, client, login, folder, page }` |
| `shoal_open_workspace` | `lib/api/shoal.ts` | `{ login }` | `void` |
| `shoal_pickups` | `lib/api/shoal.ts` | — | `PickUp[]`: `{ login, count, newest }` |
| `shoal_outside_sessions` | `lib/api/shoal.ts` | — | `OutsideSession[]` |
| `shoal_pull_review` | `lib/api/shoal.ts` | `{ repository, number, login }` | `PullReview \| null`: `{ state: "approved" \| "changes", at }` |
| `shoal_receipt` | `lib/api/shoal.ts` | `{ login, job }` | `JobReceipt`: `{ seconds, tokens, usd, changes: { base, commits, files, added, removed, headAt } \| null }`, a part not known `null` |
| `shoal_report_log` | `lib/api/shoal.ts` | — | `ReportEntry[]` |
| `shoal_report_now` | `lib/api/shoal.ts` | — | `ReportEntry[]` |
| `shoal_said` | `lib/api/shoal.ts` | — | `SaidLine[]`: `{ text, at, login, task, session, cwd }`, newest first |
| `shoal_person` | `lib/api/team.ts` | — | `Person`: `{ site, login }`, `login` null while the app is not signed in as its person |
| `shoal_person_sign_in` | `lib/api/team.ts` | — | `SignInAsked`: `{ userCode, verificationUri, expiresIn }`, the code the person approves in the browser |
| `shoal_person_sign_in_poll` | `lib/api/team.ts` | — | `SignInAnswer`: `{ state: "pending" \| "approved" \| "declined" \| "lapsed", login? }`; approved, the session is in the keychain |
| `shoal_person_me` | `lib/api/team.ts` | — | `Me \| null`: `{ login, spaces: [{ login, role, agents }], … }` from `GET /api/desktop/me`; null once the site ended the session |
| `shoal_person_sign_out` | `lib/api/team.ts` | — | — (the site ends the session; it is forgotten here) |
| `shoal_room_map` | `lib/api/team.ts` | `{ space, group, session, on }` | — |
| `shoal_room_message` | `lib/api/team.ts` | `{ space, group, message }` | `RoomMessage`: `{ id, by, text, group, project }` |
| `shoal_room_sessions` | `lib/api/team.ts` | `{ space, group }` | `RoomSessions`: `{ sessions, available }`, the person's own with `hash` |
| `shoal_room_share` | `lib/api/team.ts` | `{ space, group, text, record: [name, markdown] \| null }` | `number`: the new message's id |
| `shoal_set_team_delivery` | `lib/api/team.ts` | `{ on }` | `boolean` |
| `shoal_team_prefs` | `lib/api/team.ts` | — | `{ usage, notify }` |
| `shoal_set_team_prefs` | `lib/api/team.ts` | `{ prefs }` | — |
| `shoal_team_attention` | `lib/api/team.ts` | — | `AttentionItem[]` |
| `shoal_team_attention_seen` | `lib/api/team.ts` | `{ space?, group? }` | — |
| `shoal_team_files` | `lib/api/team.ts` | — | `TeamFileHere[]` |
| `shoal_team_file_save` | `lib/api/team.ts` | `{ id }` | — |
| `shoal_team_file_forget` | `lib/api/team.ts` | `{ id }` | — |
| `shoal_team_file_show` | `lib/api/team.ts` | `{ id }` | — |
| `shoal_standby` | `lib/api/team.ts` | `{ space, action: "status" \| "on" \| "off", client: "codex" \| "claude-code", trust: "read-only" \| "full" \| null }` | `StandbyStatus` for `status`, the command's `data` otherwise |
| `shoal_team_hand` | `lib/api/team.ts` | `{ login, space, group, message, say, cols, rows }` | `TerminalInfo`: the agent's client started on the message in a terminal of the app |
| `shoal_team_delivery` | `lib/api/team.ts` | — | `boolean`: whether the app types the team's prompts into its terminals (off until the person turns it on) |
| `shoal_spaces` | `lib/api/shoal.ts` | — | `ShoalSpace[]` |
| `shoal_start_job` | `lib/api/shoal.ts` | `{ login, task, budgetMinutes: terms.budgetMinutes ?? null, sandbox: terms.sandbox ?? false, hand: terms.hand ?? "take", say: terms.say?.trim() \|\| null, }` | `{ id: string; brings?: string[] }` |
| `shoal_task` | `lib/api/shoal.ts` | `{ repository, number, hand }` | `ShoalTask` |
| `shoal_task_progress` | `lib/api/shoal.ts` | `{ repository, number, branch: branch ?? null, }` | `TaskProgress` |
| `shoal_task_said` | `lib/api/shoal.ts` | `{ repository, number, login }` | `SaidNote[]`: `{ text, by, at }`, `at` as the site wrote it |
| `shoal_tasks` | `lib/api/shoal.ts` | — | `ShoalTask[]` |
| `shoal_terminal_ack` | `lib/api/shoal.ts` | `{ id, attach, bytes }` | `void` |
| `shoal_terminal_answer` | `lib/api/shoal.ts` | `{ id, question, allow }` (`question`: `TerminalInfo.asking.id`) | `void` |
| `shoal_terminal_attach` | `lib/api/shoal.ts` | `{ id, channel, screenOnly }` | `number` |
| `shoal_terminal_budget` | `lib/api/shoal.ts` | `{ id, minutes }` | `TerminalInfo` |
| `shoal_terminal_close` | `lib/api/shoal.ts` | `{ id }` | `void` |
| `shoal_terminal_detach` | `lib/api/shoal.ts` | `{ id, attach }` | `void` |
| `shoal_terminal_front` | `lib/api/shoal.ts` | `{ id }` (the session looked at, or `null`) | `void` |
| `shoal_terminal_hand_back` | `lib/api/shoal.ts` | `{ id }` | `TerminalInfo` |
| `shoal_terminal_recording` | `lib/api/shoal.ts` | `{ id }` | `string \| null` |
| `shoal_terminal_resize` | `lib/api/shoal.ts` | `{ id, ...size }` | `void` |
| `shoal_terminal_resume` | `lib/api/shoal.ts` | `{ id, ...size }` | `TerminalInfo` |
| `shoal_terminal_take_over` | `lib/api/shoal.ts` | `{ id }` | `TerminalInfo` |
| `shoal_terminal_write` | `lib/api/shoal.ts` | `{ id, data }` | `void` |
| `shoal_terminals` | `lib/api/shoal.ts` | — | `TerminalInfo[]` |
| `shoal_workspaces` | `lib/api/shoal.ts` | — | `WorkspaceInfo[]` |
| `stream_session_messages` | `lib/api/sessions.ts` | `{ providerId, sourcePath, onChunk: channel, }` | `void` |
| `sync_session_usage` | `lib/api/usage.ts` | — | `SessionSyncResult` |
| `take_tray_navigation` | `hooks/useTrayNavigation.ts` | — | `RawTrayNavigation \| null` |
| `test_proxy_url` | `lib/api/globalProxy.ts` | `{ url }` | `ProxyTestResult` |
| `tray_panel_action` | `tray-panel/api.ts` | `{ id }` | `void` |
| `tray_panel_hide` | `tray-panel/api.ts` | — | `void` |
| `tray_panel_layout` | `tray-panel/api.ts` | `{ layout }` | `void` |
| `tray_panel_placement` | `tray-panel/api.ts` | — | `PanelPlacement \| null` |
| `tray_panel_state` | `tray-panel/api.ts` | — | `TrayPanelState` |
| `update_model_pricing` | `lib/api/usage.ts` | `{ modelId, displayName, inputCost, outputCost, cacheReadCost, cacheCreationCost, }` | `void` |
| `team_view_bounds` | `lib/api/team.ts` | `{ bounds: { x, y, width, height } }` | `void`: where the site's pages lie over the Team tab |
| `team_view_close` | `lib/api/team.ts` | — | `void`: the pages and their windows close, and their session cookie goes |
| `team_view_go` | `lib/api/team.ts` | `{ to }`: a path on the site, or `back`, `forward`, `reload` | `void` |
| `team_view_hide` | `lib/api/team.ts` | — | `void` |
| `team_view_reveal` | `lib/api/team.ts` | — | `void`: the last download in Finder |
| `team_view_look` | `lib/api/team.ts` | `{ look: { lang, theme } }` | `void`: the pages take the app's language and theme, and show again |
| `team_view_show` | `lib/api/team.ts` | `{ bounds, look: { lang, theme }, path: string \| null }` | `boolean`, whether they have shown their first page (until then, or 20 seconds, they stay hidden): the site's pages, made the first time with the person's session (a new one reaches pages already open); `path` to go to |
| `team_view_url` | `lib/api/team.ts` | — | `string \| null`: the page the view shows |
| `update_model_pricing_batch` | `lib/api/usage.ts` | `{ entries }` | `number` |
| `update_provider` | `lib/api/providers.ts` | `{ provider, app: appId }` | `boolean` |
| `update_tray_menu` | `lib/api/providers.ts` | — | `boolean` |

## Events the page listens to

| Event | Listened to in | Payload the page reads |
| --- | --- | --- |
| `configLoadError` | `main.tsx` | `{ path?, error?, kind? }`, as `get_init_error` |
| `deeplink-pending` | `shoal/DeepLinks.tsx` | none: the page then calls `peek_pending_deeplink` |
| `shoal-node-progress` | `shoal/PairDialog.tsx` | `{ received, total: number \| null }`, in bytes, while `shoal_node_fetch` runs |
| `quota-history-updated` | `shoal/tide.ts` | `Tide`, as `quota_history` answers |
| `shoal-quota-notice` | `shoal/agents.ts` | `{ kind: "low" \| "spare", app, window, left, unused, resetsAt }`: the person was told by a system notification |
| `shoal-link-changed` | `shoal/link.ts` | none: who is signed in here changed under the app (a `shoal login` or `logout` in a terminal); the page reads the link, the command's status, the workspaces and the agents again |
| `shoal-pickup` | `shoal/link.ts` | none: the page then calls `shoal_pickups` |
| `shoal-said` | `shoal/story.ts` | the line an agent left (`SaidLine`); the page then reads what was said again |
| `shoal-terminals-changed` | `shoal/terminal.ts` | none: the page then calls `shoal_terminals` |
| `shoal-terminal-waiting` | `shoal/terminal.ts` | the waiting terminal's id (`string`) |
| `team-view` | `team/TeamPage.tsx` | `ViewHeard`: `{ kind: "page", url, loading }`, `{ kind: "signed_out" }` (the site's sign-in page came up: the tab asks whether the session ended), `{ kind: "download", name, path, done, ok }` or `{ kind: "file", name, error }` (a team file opened on this computer) |
| `tray-navigate` | `hooks/useTrayNavigation.ts` | none: the page then calls `take_tray_navigation` |
| `tray-panel-show`, `tray-panel-changed` | `tray-panel/TrayPanel.tsx` | none: the panel then calls `tray_panel_placement` / `tray_panel_state` |
| `usage-cache-updated` | `hooks/useUsageCacheBridge.ts` | `{ kind: "subscription", appType, data: SubscriptionQuota }` or `{ kind: "script", appType, providerId, data: UsageResult }` |
| `usage-log-recorded` | `hooks/useUsageEventBridge.ts` | none: the usage queries are read again |

Two commands stream through a `Channel` the page passes: `stream_session_messages` (`onChunk`, transcript chunks) and
`shoal_terminal_attach` (`channel`, terminal output frames).

## Tauri APIs and plugins the page uses

- `@tauri-apps/api/window`, the current window: `setDecorations`, `isFullscreen`, `isMaximized`, `isResizable`,
  `scaleFactor`, `minimize`, `toggleMaximize`, `close`, `onResized`, `onScaleChanged`, `onFocusChanged`.
- `@tauri-apps/api/app` `getVersion`; `@tauri-apps/api/path` `homeDir`, `join`; `@tauri-apps/api/event` `listen`.
- `@tauri-apps/plugin-dialog` `message` (the config error), `@tauri-apps/plugin-process` `exit`, `@tauri-apps/plugin-log`
  `info`, `error`. The page does not import the updater, notification, deep-link or opener plugins.
