; Modified December 2, 2026: normal builds admit Windows 10 2004 (build 19041) and later
; with no prompt; below 19041 is refused. Windows 11 installs without a prompt.
; Modified November 23, 2026: opt-in Windows 10 22H2 admission with warning.
Unicode true
!include "MUI2.nsh"
!include "x64.nsh"

; The Windows runtime is not inside the installer: the build writes it next to the
; installer as lume-Runtime-win32-x64.tar.gz, and this script either copies it from
; there or downloads it from the release the installer was built for.
!ifndef RUNTIME_FILE
  !define RUNTIME_FILE "lume-Runtime-win32-x64.tar.gz"
!endif
!ifndef RUNTIME_DOWNLOAD_URL
  !define RUNTIME_DOWNLOAD_URL ""
!endif
!ifndef RUNTIME_SHA256
  !define RUNTIME_SHA256 ""
!endif
!ifndef RUNTIME_BYTES
  !define RUNTIME_BYTES "0"
!endif
!ifndef RUNTIME_DOWNLOAD_SCRIPT
  !define RUNTIME_DOWNLOAD_SCRIPT "${__FILEDIR__}\guest-download.ps1"
!endif
!ifndef RUNTIME_REUSE_SCRIPT
  !define RUNTIME_REUSE_SCRIPT "${__FILEDIR__}\guest-reuse.ps1"
!endif
; The app keeps its profile under %APPDATA%\<name>; the name comes from the packaged
; package.json, so it can be overridden at build time.
!ifndef NOD_APP_DATA
  !define NOD_APP_DATA "Lume"
!endif
!ifdef NOD_EXPERIMENTAL_WINDOWS10
  !define NOD_INSTALL_KEY "lume-win10-experiment"
  !define NOD_DISPLAY_NAME "Lume Windows 10 Experiment"
  !define NOD_PUBLISHER "Lume"
!else
  !define NOD_INSTALL_KEY "lume"
  !define NOD_DISPLAY_NAME "Lume"
  !define NOD_PUBLISHER "Lume"
!endif
Name "${NOD_DISPLAY_NAME}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${NOD_INSTALL_KEY}"
InstallDirRegKey HKCU "Software\${NOD_INSTALL_KEY}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID zlib
!ifdef SIGNER
  !uninstfinalize '"${NODE}" "${SIGNER}" "%1"' = 0
!endif
ShowInstDetails hide
AutoCloseWindow true
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_ICONSTOP "Lume needs an x64 computer." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  !ifndef NOD_ALLOW_ANY_WINDOWS
  ReadRegStr $0 HKLM "Software\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  !ifdef NOD_EXPERIMENTAL_WINDOWS10
    ${If} $0 < 19045
      MessageBox MB_ICONSTOP "This experimental build needs Windows 10 22H2 x64 or later." /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
    ${If} $0 < 22000
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "Experimental Windows 10 build. Runtime compatibility has not been verified. WSL 2 is still required. Select OK only to try this unsupported build." /SD IDCANCEL IDOK experimental_continue
      SetErrorLevel 1
      Abort
      experimental_continue:
    ${EndIf}
  !else
    ; Windows 10 2004 (build 19041) and later install straight through, interactive or
    ; silent, with no prompt. Below 19041 there is no WSL 2, so Lume cannot run.
    ${If} $0 < 19041
      MessageBox MB_ICONSTOP "Lume needs Windows 10 version 2004 (build 19041) or later." /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  !endif
  !endif
FunctionEnd

Function .onInstSuccess
  IfSilent installed
  !ifndef NOD_EXPERIMENTAL_WINDOWS10
    Exec '"$INSTDIR\lume.exe"'
  !endif
  installed:
FunctionEnd

Function CheckInstallDirectory
  IfFileExists "$INSTDIR\.nod-installation" directory_ready
  FindFirst $0 $1 "$INSTDIR\*"
  directory_next:
    StrCmp $1 "" directory_empty
    StrCmp $1 "." directory_continue
    StrCmp $1 ".." directory_continue
    FindClose $0
    MessageBox MB_ICONSTOP "Choose an empty folder for Lume. The selected folder contains other files." /SD IDOK
    SetErrorLevel 1
    Abort
  directory_continue:
    FindNext $0 $1
    Goto directory_next
  directory_empty:
    FindClose $0
  directory_ready:
    ClearErrors
FunctionEnd

Function .onVerifyInstDir
  Call CheckInstallDirectory
FunctionEnd

!macro CLOSE_NOD UN
Function ${UN}CloseNod
  IfFileExists "$INSTDIR\lume.exe" 0 nod_closed
  StrCpy $1 0
  nod_check:
    ClearErrors
    FileOpen $0 "$INSTDIR\lume.exe" a
    IfErrors nod_running
    FileClose $0
    Goto nod_closed
  nod_running:
    IntCmp $1 0 0 nod_wait nod_wait
    MessageBox MB_OKCANCEL|MB_ICONINFORMATION "Lume is still running. Select OK to quit Lume and continue." /SD IDOK IDOK nod_quit
    SetErrorLevel 1
    Abort
  nod_quit:
    DetailPrint "Waiting for Lume to quit..."
    Exec '"$INSTDIR\lume.exe" --quit'
  nod_wait:
    IntOp $1 $1 + 1
    IntCmp $1 240 nod_stuck 0 nod_stuck
    Sleep 500
    Goto nod_check
  nod_stuck:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Lume is still running. Select its icon at the right of the taskbar, choose Quit Lume, then select Retry." /SD IDCANCEL IDRETRY nod_retry
    SetErrorLevel 1
    Abort
  nod_retry:
    StrCpy $1 1
    Goto nod_check
  nod_closed:
  ClearErrors
FunctionEnd
!macroend
!insertmacro CLOSE_NOD ""
!insertmacro CLOSE_NOD "un."

; Places guest.tar.gz where the app expects it. The file beside the installer is
; already handled by the section; this keeps a verified copy from an earlier install
; and otherwise downloads the runtime from the release this installer was built for.
Function EnsureGuest
  StrCpy $R3 "$INSTDIR\resources\engine\windows-runtime\guest.tar.gz"
  StrCpy $R1 "$INSTDIR\resources\engine\windows-runtime\guest.tar.gz.part"
  IfFileExists "$R3" 0 guest_need_file
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${RUNTIME_DOWNLOAD_SCRIPT}" -VerifyOnly -Destination "$R3" -Sha256 "${RUNTIME_SHA256}" -Bytes "${RUNTIME_BYTES}"'
    Pop $R6
    Pop $R7
    StrCmp $R6 "0" guest_done
  guest_need_file:
  ; Nothing on disk that the app expects, but the machine may already have what this
  ; runtime produces: a private computer prepared from this exact archive needs no
  ; download at all, and an archive the app downloaded earlier can be copied instead.
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "/oname=guest-reuse.ps1" "${RUNTIME_REUSE_SCRIPT}"
  IfFileExists "$PLUGINSDIR\guest-reuse.ps1" 0 guest_no_reuse
    DetailPrint "Checking for a private computer already on this PC..."
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\guest-reuse.ps1" -PreparedOnly -Sha256 "${RUNTIME_SHA256}" -ProfileRoot "$APPDATA\${NOD_APP_DATA}\profiles\local"'
    Pop $R6
    Pop $R7
    StrCmp $R6 "0" guest_prepared
    DetailPrint "No private computer to reuse: $R7"
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\guest-reuse.ps1" -Sha256 "${RUNTIME_SHA256}" -Bytes "${RUNTIME_BYTES}" -ProfileRoot "$APPDATA\${NOD_APP_DATA}\profiles\local" -Destination "$R3"'
    Pop $R6
    Pop $R7
    StrCmp $R6 "0" guest_reused
  guest_no_reuse:
  StrCmp "${RUNTIME_DOWNLOAD_URL}" "" guest_no_url
  SetOutPath "$PLUGINSDIR"
  File "/oname=guest-download.ps1" "${RUNTIME_DOWNLOAD_SCRIPT}"
  StrCpy $R5 ""
  IfSilent guest_silent_mode
  Goto guest_mode_ready
  guest_silent_mode:
  StrCpy $R5 "-Silent"
  guest_mode_ready:
!ifdef NOD_INSTALLER_TRACE
    IfFileExists "$PLUGINSDIR\guest-download.ps1" 0 guest_trace_missing
    FileOpen $R9 "$TEMP\lume-guest-download-trace.txt" w
    FileWrite $R9 "script=present in $PLUGINSDIR$\r$\n"
    FileClose $R9
    Goto guest_trace_done
  guest_trace_missing:
    FileOpen $R9 "$TEMP\lume-guest-download-trace.txt" w
    FileWrite $R9 "script=missing from $PLUGINSDIR$\r$\n"
    FileClose $R9
  guest_trace_done:
!endif
  guest_try:
    Delete "$R1"
    Delete "$PLUGINSDIR\guest-download.txt"
    DetailPrint "Downloading your private computer..."
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\guest-download.ps1" -Url "${RUNTIME_DOWNLOAD_URL}" -Destination "$R1" -Sha256 "${RUNTIME_SHA256}" -Bytes "${RUNTIME_BYTES}" -ReasonFile "$PLUGINSDIR\guest-download.txt" $R5'
    Pop $R6
    Pop $R7
    StrCmp $R6 "0" guest_downloaded
    StrCpy $R2 "The download did not finish."
    IfFileExists "$PLUGINSDIR\guest-download.txt" 0 guest_reason_ready
      FileOpen $R8 "$PLUGINSDIR\guest-download.txt" r
      FileRead $R8 $R2
      FileClose $R8
    guest_reason_ready:
!ifdef NOD_INSTALLER_TRACE
    FileOpen $R9 "$TEMP\lume-guest-download-trace.txt" w
    FileWrite $R9 "exit=$R6$\r$\nreason=$R2$\r$\noutput=$R7$\r$\n"
    FileClose $R9
!endif
    StrCmp $R6 "2" guest_cancelled
    StrCmp $R5 "-Silent" guest_failed
    MessageBox MB_RETRYCANCEL|MB_ICONSTOP "Lume could not download its private computer.$\r$\n$\r$\n$R2$\r$\n$\r$\nSelect Retry to try again." /SD IDCANCEL IDRETRY guest_try
    Goto guest_failed
  guest_cancelled:
    DetailPrint "The download was cancelled."
    Delete "$R1"
    SetErrorLevel 1
    Abort
  guest_failed:
    Delete "$R1"
    SetErrorLevel 1
    Abort
  guest_downloaded:
    ClearErrors
    Delete "$R3"
    Rename "$R1" "$R3"
    IfErrors 0 guest_cleanup
      MessageBox MB_ICONSTOP "Lume could not save its private computer. Check free disk space, then run this installer again." /SD IDOK
      Delete "$R1"
      SetErrorLevel 1
      Abort
  guest_cleanup:
    Delete "$PLUGINSDIR\guest-download.ps1"
    Delete "$PLUGINSDIR\guest-download.txt"
    SetOutPath "$INSTDIR"
    Goto guest_done
  guest_reused:
    ; The copy has to verify too, or the download still runs.
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\guest-reuse.ps1" -VerifyOnly -Sha256 "${RUNTIME_SHA256}" -Bytes "${RUNTIME_BYTES}" -Destination "$R3"'
    Pop $R6
    Pop $R7
    StrCmp $R6 "0" guest_reuse_verified
    Delete "$R3"
    Goto guest_no_reuse
  guest_reuse_verified:
    DetailPrint "Reused the private computer already downloaded on this PC."
    SetOutPath "$INSTDIR"
    Goto guest_done
  guest_prepared:
    DetailPrint "The private computer is already installed."
    SetOutPath "$INSTDIR"
    Goto guest_done
  guest_no_url:
    DetailPrint "No download address for the private computer was set; Lume asks for it on first run."
  guest_done:
  ClearErrors
FunctionEnd

Section "nod"
  Call CheckInstallDirectory
  Call CloseNod
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  FileOpen $0 "$INSTDIR\.nod-installation" w
  FileWrite $0 "${NOD_INSTALL_KEY}-win32-x64"
  FileClose $0
  IfErrors 0 directory_marked
    SetErrorLevel 1
    Abort
  directory_marked:
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  RMDir /r "$INSTDIR\previous-resources"
  IfFileExists "$INSTDIR\resources\*.*" 0 resources_moved
    ClearErrors
    Rename "$INSTDIR\resources" "$INSTDIR\previous-resources"
    IfErrors 0 resources_moved
      MessageBox MB_ICONSTOP "Lume could not replace the files of its previous version. Close any program that has files open in the Lume folder, then run this installer again." /SD IDOK
      SetErrorLevel 1
      Abort
  resources_moved:
  File /r "${APP_DIR}\*"
  Rename "$INSTDIR\previous-resources\engine\windows-runtime\guest.tar.gz" "$INSTDIR\resources\engine\windows-runtime\guest.tar.gz"
  RMDir /r "$INSTDIR\previous-resources"
  IfFileExists "$EXEDIR\${RUNTIME_FILE}" 0 guest_check_installed
    ClearErrors
    CopyFiles /SILENT "$EXEDIR\${RUNTIME_FILE}" "$INSTDIR\resources\engine\windows-runtime\guest.tar.gz"
    IfErrors 0 runtime_copied
      MessageBox MB_ICONSTOP "Lume could not copy its runtime. Check free disk space, then run this installer again." /SD IDOK
      SetErrorLevel 1
      Abort
  guest_check_installed:
  Call EnsureGuest
  runtime_copied:
  CreateDirectory "$SMPROGRAMS\${NOD_DISPLAY_NAME}"
  CreateShortcut "$SMPROGRAMS\${NOD_DISPLAY_NAME}\${NOD_DISPLAY_NAME}.lnk" "$INSTDIR\lume.exe"
  CreateShortcut "$SMPROGRAMS\${NOD_DISPLAY_NAME}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${NOD_DISPLAY_NAME}.lnk" "$INSTDIR\lume.exe"
  WriteRegStr HKCU "Software\${NOD_INSTALL_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}" "DisplayName" "${NOD_DISPLAY_NAME}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}" "Publisher" "${NOD_PUBLISHER}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  Call un.CloseNod
  SetShellVarContext current
  Delete "$DESKTOP\${NOD_DISPLAY_NAME}.lnk"
  Delete "$SMPROGRAMS\${NOD_DISPLAY_NAME}\${NOD_DISPLAY_NAME}.lnk"
  Delete "$SMPROGRAMS\${NOD_DISPLAY_NAME}\Uninstall.lnk"
  RMDir "$SMPROGRAMS\${NOD_DISPLAY_NAME}"
  IfFileExists "$INSTDIR\.nod-installation" 0 files_removed
    RMDir /r "$INSTDIR"
  files_removed:
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NOD_INSTALL_KEY}"
  DeleteRegKey HKCU "Software\${NOD_INSTALL_KEY}"
SectionEnd
