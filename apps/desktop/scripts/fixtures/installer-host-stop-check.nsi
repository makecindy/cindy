; Native Host-stop preflight and post-uninstall recheck harness.
; Real Win32 CreateFileW locking against production installer-host-stop.nsh.
Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "${TEST_ROOT}\host-stop-check.exe"
!include MUI2.nsh
!include "${BUILD_RESOURCES_DIR}\installer-host-stop.nsh"

!define PRODUCT_FILENAME "CindyInstallerProbe"
!define APP_EXECUTABLE_FILENAME "CindyInstallerProbe.exe"

Var installMode
Var testCase
Var testLock

!macroundef _UAC_IsAdmin
!macro _UAC_IsAdmin _a _b _t _f
  !insertmacro _= 1 1 `${_t}` `${_f}`
!macroend
!macroundef _UAC_IsInnerInstance
!macro _UAC_IsInnerInstance _a _b _t _f
  !insertmacro _= 0 1 `${_t}` `${_f}`
!macroend
!macroundef cindyHostMessage
!macro cindyHostMessage KEY
  WriteINIStr "${TEST_ROOT}\host-stop-result.ini" result messageKey "${KEY}"
  WriteINIStr "${TEST_ROOT}\host-stop-result.ini" result hostExit $cindyHostExit
  WriteINIStr "${TEST_ROOT}\host-stop-result.ini" result probeErr $cindyHostProbeErr
  StrCpy $cindyHostMessage "${${KEY}_en}"
!macroend

!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE English
LangString uninstallFailed ${LANG_ENGLISH} "Uninstall failed"
!insertmacro cindyHostStopFunctions ""

Section
  ReadINIStr $testCase "${TEST_ROOT}\host-stop-case.ini" input case
  ReadINIStr $INSTDIR "${TEST_ROOT}\host-stop-case.ini" input directory
  StrCpy $installMode CurrentUser
  StrCpy $cindyHostIntent "upgrade"
  StrCpy $cindyHostDir "$INSTDIR"
  StrCpy $cindyHostCheckedDir ""
  StrCpy $testLock -1

  ${If} $testCase == "locked-without-script"
  ${OrIf} $testCase == "recheck-after-uninstall"
  ${OrIf} $testCase == "recheck-launch-failed"
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\resources\cindy-host\bin\node.exe", i 0x80000000, i 0, p 0, i 3, i 0, p 0) p.r0'
    StrCpy $testLock $0
  ${EndIf}

  ${If} $testCase == "legacy-no-host"
  ${OrIf} $testCase == "locked-without-script"
    Call CindyStopHostAtDir
  ${ElseIf} $testCase == "recheck-after-uninstall"
    ClearErrors
    StrCpy $R0 0
    Call CindyHandleUninstallResultAndRecheck
  ${ElseIf} $testCase == "recheck-launch-failed"
    SetErrors
    StrCpy $R0 0
    Call CindyHandleUninstallResultAndRecheck
  ${EndIf}

  ${If} $testLock != -1
    System::Call 'kernel32::CloseHandle(p $testLock)'
  ${EndIf}
  WriteINIStr "${TEST_ROOT}\host-stop-result.ini" result clean 1
  WriteINIStr "${TEST_ROOT}\host-stop-result.ini" result checkedDir $cindyHostCheckedDir
  WriteINIStr "${TEST_ROOT}\host-stop-result.ini" result probeErr $cindyHostProbeErr
SectionEnd
