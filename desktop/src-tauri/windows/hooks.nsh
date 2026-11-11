; Savant installer hooks (Tauri NSIS). The app runs its trading daemon as node.exe from the install folder; a
; running daemon keeps node.exe locked, so an update or uninstall could not replace or remove it. Before either,
; stop only the node.exe processes that live in this install folder (never any other Node on the computer). Open
; positions are unaffected: their stops sit with the broker or are re-checked when the daemon starts again.
!macro SAVANT_STOP_DAEMON
  nsExec::Exec `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Process node -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith('$INSTDIR', [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro SAVANT_STOP_DAEMON
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro SAVANT_STOP_DAEMON
!macroend
