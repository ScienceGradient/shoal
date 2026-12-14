; Shoal Workbench's additions to Tauri's NSIS installer (`bundle > windows > nsis > installerHooks`).

; After an uninstall, Task Manager's switch for launch at login (`Explorer\StartupApproved\Run`), which the app sets
; when launch at login is turned on: Tauri's uninstaller removes the `Run` value of that name, but not this switch.
; Kept on an update, as Tauri keeps the `Run` value then, so a switch turned off in Task Manager stays off.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  ${EndIf}
!macroend
