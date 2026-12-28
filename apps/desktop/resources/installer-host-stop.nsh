!include LogicLib.nsh
!include UAC.nsh
!include /CHARSET=UTF8 "${BUILD_RESOURCES_DIR}\installer-host-stop-messages.nsh"

Var cindyHostDir
Var cindyHostExit
Var cindyHostProbeErr
Var cindyHostCheckedDir
Var cindyHostIntent
Var cindyHostHandled

!macro cindyHostStopFunctions UN
Function ${UN}CindyClearHostEnv
  System::Call 'kernel32::SetEnvironmentVariableW(w "XDT_USER_DATA_DIR", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_OPTIONS", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "NODE_PATH", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", p 0)'
  System::Call 'kernel32::GetEnvironmentStringsW() p.r0'
  ${If} $0 != 0
    System::Alloc 2048
    Pop $7
    ${If} $7 != 0
      StrCpy $1 $0
      ${Do}
        System::Call 'kernel32::lstrlenW(p r1) i.r3'
        ${IfThen} $3 == 0 ${|} ${ExitDo} ${|}
        ${If} $3 > 11
          System::Call 'kernel32::lstrcpynW(p r7, p r1, i 1024)'
          System::Call '*$7(&w1024 .r2)'
          StrCpy $5 $2 11
          StrCmp $5 "CINDY_HOST_" 0 env_next
            StrCpy $4 11
            ${Do}
              StrCpy $6 $2 1 $4
              ${IfThen} $6 == "" ${|} ${ExitDo} ${|}
              ${If} $6 == "="
                StrCpy $6 $2 $4
                System::Call 'kernel32::SetEnvironmentVariableW(w r6, p 0)'
                ${ExitDo}
              ${EndIf}
              IntOp $4 $4 + 1
            ${Loop}
        ${EndIf}
        env_next:
        IntOp $4 $3 + 1
        IntOp $4 $4 * 2
        IntOp $1 $1 + $4
      ${Loop}
      System::Free $7
    ${EndIf}
    System::Call 'kernel32::FreeEnvironmentStringsW(p r0)'
  ${EndIf}
FunctionEnd

Function ${UN}CindyReadWhoami
  nsExec::ExecToStack /TIMEOUT=5000 `"$SYSDIR\whoami.exe" /user /fo csv /nh`
  Pop $R1
  Pop $R0
FunctionEnd

Function ${UN}CindyProbeHostExe
  StrCpy $cindyHostProbeErr 0
  IfFileExists "$cindyHostDir\resources\cindy-host\bin\node.exe" 0 probe_done
  StrCpy $R0 "$cindyHostDir\resources\cindy-host\bin\node.exe"
  System::Call 'kernel32::CreateFileW(w r10, i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      StrCpy $cindyHostProbeErr $1
    ${EndIf}
  ${Else}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
  probe_done:
FunctionEnd

Function ${UN}CindyRunHostStopInner
  Call ${UN}CindyClearHostEnv
  nsExec::ExecToStack /TIMEOUT=$R9 '"$R7\resources\cindy-host\bin\node.exe" "$R7\resources\cindy-host\bin\host.mjs" stop $R8'
  Pop $R0
  Pop $R1
FunctionEnd

Function ${UN}CindyExecHostStop
  StrCpy $R7 $cindyHostDir
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_Call Function ${UN}CindyRunHostStopInner ${UAC_SYNCREGISTERS}
  ${Else}
    Call ${UN}CindyRunHostStopInner
  ${EndIf}
  StrCpy $cindyHostExit $R0
FunctionEnd

Function ${UN}CindyCloseDesktopInner
  nsExec::Exec /TIMEOUT=10000 `"$SYSDIR\cmd.exe" /c taskkill /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
  Pop $R0
  ${For} $R1 0 6
    nsExec::Exec /TIMEOUT=5000 `"$SYSDIR\cmd.exe" /c tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO csv | "$SYSDIR\find.exe" /I "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    ${IfThen} $R0 != 0 ${|} Return ${|}
    ${If} $R1 == 3
      nsExec::Exec /TIMEOUT=10000 `"$SYSDIR\cmd.exe" /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
      Pop $R0
    ${EndIf}
    Sleep 500
  ${Next}
FunctionEnd

Function ${UN}CindyCheckOtherUserHost
  StrCpy $R2 0
  ${If} $installMode != "all"
    ${If} $installMode != ""
    ${OrIfNot} ${UAC_IsAdmin}
      Return
    ${EndIf}
  ${EndIf}
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_Call Function ${UN}CindyReadWhoami ${UAC_SYNCREGISTERS}
  ${Else}
    Call ${UN}CindyReadWhoami
  ${EndIf}
  StrCpy $R1 "$cindyHostDir\resources\cindy-host\bin\node.exe"
  System::Call 'kernel32::SetEnvironmentVariableW(w "CINDY_INSTALL_NODE_EXE", w r11)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "CINDY_INSTALL_USER_WHOAMI", w r10)'
  nsExec::ExecToStack /TIMEOUT=15000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$t=[IO.Path]::GetFullPath($$env:CINDY_INSTALL_NODE_EXE);$$u=if($$env:CINDY_INSTALL_USER_WHOAMI -match 'S-1-[0-9-]+'){$$Matches[0]}else{''};foreach($$p in (Get-CimInstance Win32_Process -Filter \"Name='node.exe'\")){if($$p.ExecutablePath -and [string]::Equals([IO.Path]::GetFullPath($$p.ExecutablePath),$$t,[StringComparison]::OrdinalIgnoreCase)){$$s=(Invoke-CimMethod -InputObject $$p -MethodName GetOwnerSid).Sid;if(-not $$s -or -not $$u -or $$s -ne $$u){exit 46}}}"`
  Pop $R0
  Pop $R1
  System::Call 'kernel32::SetEnvironmentVariableW(w "CINDY_INSTALL_NODE_EXE", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "CINDY_INSTALL_USER_WHOAMI", p 0)'
  ${IfThen} $R0 == "46" ${|} StrCpy $R2 1 ${|}
FunctionEnd

Function ${UN}CindyStopHostAtDir
  StrCpy $cindyHostHandled 0
  ${IfThen} $cindyHostDir == "" ${|} Return ${|}
  Call ${UN}CindyProbeHostExe
  ${IfThen} $cindyHostProbeErr == 0 ${|} Goto host_clean ${|}
  ${If} $cindyHostIntent == "uninstall"
  ${AndIf} $cindyHostProbeErr == 5
  ${AndIfNot} ${UAC_IsAdmin}
    Return
  ${EndIf}
  IfFileExists "$cindyHostDir\resources\cindy-host\bin\host.mjs" host_script_present 0
    StrCpy $cindyHostExit "missing_script"
    Goto abort_reboot
  host_script_present:
  ${If} $cindyHostIntent == "upgrade"
  ${AndIf} ${Silent}
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $R0
    ${IfThen} $R0 == 0 ${|} Goto abort_silent ${|}
  ${EndIf}
  Call ${UN}CindyCheckOtherUserHost
  ${If} $R2 == 1
    !insertmacro cindyHostMessage cindyHostOtherUser
    MessageBox MB_OK|MB_ICONEXCLAMATION "$cindyHostMessage" /SD IDOK
    Goto abort_silent
  ${EndIf}
  StrCpy $R8 "--for=$cindyHostIntent --check"
  StrCpy $R9 30000
  ${IfNot} ${Silent}
    !insertmacro cindyHostMessage cindyHostWaitingCheck
    SetDetailsPrint textonly
    DetailPrint "$cindyHostMessage"
    Banner::show /NOUNLOAD "$cindyHostMessage"
  ${EndIf}
  Call ${UN}CindyExecHostStop
  ${IfNot} ${Silent}
    Banner::destroy
    SetDetailsPrint none
  ${EndIf}
  ${If} $cindyHostExit == "41"
    Call ${UN}CindyProbeHostExe
    ${IfThen} $cindyHostProbeErr == 0 ${|} Goto host_clean ${|}
    Goto abort_reboot
  ${ElseIf} $cindyHostExit == "44"
    ${IfThen} ${Silent} ${|} Goto abort_silent ${|}
    !insertmacro cindyHostMessage cindyHostBusyConfirm
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$cindyHostMessage" /SD IDCANCEL IDOK host_do_stop
    Goto abort_silent
  ${ElseIf} $cindyHostExit == "45"
    ${IfNot} ${Silent}
      !insertmacro cindyHostMessage cindyHostConfirmIdle
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$cindyHostMessage" /SD IDCANCEL IDOK host_do_stop
      Goto abort_silent
    ${EndIf}
  ${ElseIf} $cindyHostExit == "42"
    Goto abort_retry
  ${Else}
    Goto abort_reboot
  ${EndIf}
  host_do_stop:
  StrCpy $cindyHostHandled 1
  ${IfNot} ${Silent}
  ${OrIf} $cindyHostIntent == "uninstall"
    ${If} ${UAC_IsInnerInstance}
      !insertmacro UAC_AsUser_Call Function ${UN}CindyCloseDesktopInner ${UAC_SYNCREGISTERS}
    ${Else}
      Call ${UN}CindyCloseDesktopInner
    ${EndIf}
  ${EndIf}
  StrCpy $R8 "--for=$cindyHostIntent"
  ${IfThen} ${Silent} ${|} StrCpy $R8 "--for=$cindyHostIntent --if-idle" ${|}
  StrCpy $R9 180000
  ${IfNot} ${Silent}
    !insertmacro cindyHostMessage cindyHostWaitingStop
    SetDetailsPrint textonly
    DetailPrint "$cindyHostMessage"
    Banner::show /NOUNLOAD "$cindyHostMessage"
  ${EndIf}
  Call ${UN}CindyExecHostStop
  ${IfNot} ${Silent}
    Banner::destroy
    SetDetailsPrint none
  ${EndIf}
  ${If} $cindyHostExit == "40"
  ${OrIf} $cindyHostExit == "41"
    ${For} $R2 0 6
      Call ${UN}CindyProbeHostExe
      ${IfThen} $cindyHostProbeErr == 0 ${|} Goto host_clean ${|}
      Sleep 300
    ${Next}
    Goto abort_reboot
  ${ElseIf} $cindyHostExit == "44"
    ${IfThen} ${Silent} ${|} Goto abort_silent ${|}
    Goto abort_retry
  ${ElseIf} $cindyHostExit == "42"
    Goto abort_retry
  ${Else}
    Goto abort_reboot
  ${EndIf}
  abort_retry:
  !insertmacro cindyHostMessage cindyHostNotStarted
  MessageBox MB_OK|MB_ICONEXCLAMATION "$cindyHostMessage" /SD IDOK
  Goto abort_silent
  abort_reboot:
  !insertmacro cindyHostMessage cindyHostRestartRequired
  MessageBox MB_OK|MB_ICONSTOP "$cindyHostMessage$\n($cindyHostExit / $cindyHostProbeErr)" /SD IDOK
  abort_silent:
  SetErrorLevel 1602
  Quit
  host_clean:
  StrCpy $cindyHostCheckedDir $cindyHostDir
FunctionEnd
!ifndef BUILD_UNINSTALLER
Function CindyHandleUninstallResultAndRecheck
  StrCpy $R2 0
  IfErrors uninst_launch_failed uninst_check_code
  uninst_launch_failed:
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Goto uninst_recheck_host
  uninst_check_code:
    ${If} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      SetErrorLevel 2
      Quit
    ${EndIf}
    StrCpy $R2 1
  uninst_recheck_host:
    StrCpy $cindyHostDir "$INSTDIR"
    Call CindyProbeHostExe
    ${If} $cindyHostProbeErr != 0
      StrCpy $cindyHostExit "reopened"
      ${If} $R2 == 1
        !insertmacro cindyHostMessage cindyHostRestartReinstall
      ${Else}
        !insertmacro cindyHostMessage cindyHostRestartRequired
      ${EndIf}
      MessageBox MB_OK|MB_ICONSTOP "$cindyHostMessage$\n($cindyHostExit / $cindyHostProbeErr)" /SD IDOK
      SetErrorLevel 1602
      Quit
    ${EndIf}
FunctionEnd
!endif
!macroend

!ifdef BUILD_UNINSTALLER
!macro customHeader
  !insertmacro cindyHostStopFunctions "un."
!macroend
!endif
