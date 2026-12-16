; Remove the startup entry that Electron adds when "Open at login" is on,
; so uninstalling does not leave a dead startup command behind.
!macro customUnInstall
  ; During an upgrade the installer runs the old uninstaller first; keep the setting then.
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Panefall"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "app.panefall.desktop"
  ${endif}
!macroend
