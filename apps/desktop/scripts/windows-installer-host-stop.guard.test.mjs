import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = resolve(desktopRoot, '../..');
const read = (rel) => readFileSync(resolve(repoRoot, rel), 'utf8').replaceAll('\r\n', '\n');

const installerNsh = read('apps/desktop/resources/installer.nsh');
const hostStopNsh = read('apps/desktop/resources/installer-host-stop.nsh');
const hostStopMessagesNsh = read('apps/desktop/resources/installer-host-stop-messages.nsh');
const directoryNsh = read('apps/desktop/resources/installer-directory.nsh');
const stopCoreTs = read('apps/host/src/agent/hostReplacementStopCore.ts');
const installSectionNsh = read('node_modules/app-builder-lib/templates/nsis/installSection.nsh');
const installUtilNsh = read('node_modules/app-builder-lib/templates/nsis/include/installUtil.nsh');
const uninstallerNsh = read('node_modules/app-builder-lib/templates/nsis/uninstaller.nsh');
const allowOneNsh = read(
  'node_modules/app-builder-lib/templates/nsis/include/allowOnlyOneInstallerInstance.nsh',
);

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  expect(from, `missing marker ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end marker ${end} after ${start}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

function readStopExitCode(name) {
  const match = stopCoreTs.match(new RegExp(`\\b${name}:\\s*(\\d+)`));
  expect(match, `missing exit code ${name} in hostReplacementStopCore.ts`).not.toBeNull();
  return match[1];
}

describe('Windows NSIS installer and uninstaller safe Host stop', () => {
  it('runs Host stop before uninstallOldVersion and re-probes Host before installApplicationFiles', () => {
    expect(installSectionNsh.indexOf('!insertmacro CHECK_APP_RUNNING')).toBeLessThan(
      installSectionNsh.indexOf('!insertmacro uninstallOldVersion SHELL_CONTEXT'),
    );
    expect(installSectionNsh.indexOf('!insertmacro uninstallOldVersion SHELL_CONTEXT')).toBeLessThan(
      installSectionNsh.indexOf('!insertmacro handleUninstallResult SHELL_CONTEXT'),
    );
    expect(installSectionNsh.indexOf('!insertmacro handleUninstallResult SHELL_CONTEXT')).toBeLessThan(
      installSectionNsh.indexOf('!insertmacro installApplicationFiles'),
    );
    expect(installUtilNsh).toContain('!ifmacrodef customUnInstallCheck');
    expect(installUtilNsh).toContain('!ifmacrodef customUnInstallCheckCurrentUser');

    const dirInit = sliceBetween(directoryNsh, '!macro cindyDirectoryInit', '!macroend');
    expect(dirInit).toContain('!insertmacro customCheckAppRunning');
    expect(dirInit).toContain('!ifmacrodef setInstallModePerAllUsers');
    expect(dirInit).toContain('$hasPerMachineInstallation == "1"');
    expect(dirInit.indexOf('!insertmacro setInstallModePerAllUsers')).toBeLessThan(
      dirInit.indexOf('!insertmacro customCheckAppRunning'),
    );
    const dirBeforeInstall = sliceBetween(
      directoryNsh,
      'Function CindyDirectoryBeforeInstall',
      'FunctionEnd',
    );
    expect(dirBeforeInstall).toContain('!insertmacro customCheckAppRunning');

    const installerCheck = sliceBetween(installerNsh, '!macro customCheckAppRunning', '!macroend');
    expect(installerCheck).toContain('StrCpy $cindyHostIntent "upgrade"');
    expect(installerCheck).toContain('StrCpy $cindyHostDir "$INSTDIR"');
    expect(installerCheck).toContain('Call CindyStopHostAtDir');
    expect(installerCheck).toContain('ReadRegStr $R4 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation');
    expect(installerCheck).toContain('ReadRegStr $R3 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation');
    expect(installerCheck.indexOf('Call CindyStopHostAtDir')).toBeLessThan(
      installerCheck.indexOf('check_running:'),
    );

    expect(installerNsh).toContain(
      '!macro customUnInstallCheck\n  Call CindyHandleUninstallResultAndRecheck\n!macroend',
    );
    expect(installerNsh).toContain(
      '!macro customUnInstallCheckCurrentUser\n  Call CindyHandleUninstallResultAndRecheck\n!macroend',
    );
    const recheckFn = sliceBetween(
      hostStopNsh,
      'Function CindyHandleUninstallResultAndRecheck',
      'FunctionEnd',
    );
    expect(recheckFn).toContain('StrCpy $R2 0');
    expect(recheckFn).toContain('IfErrors uninst_launch_failed uninst_check_code');
    expect(recheckFn).toContain('MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"');
    expect(recheckFn).toContain('StrCpy $R2 1');
    expect(recheckFn).not.toContain('host.mjs');
    expect(recheckFn).toContain('Call CindyProbeHostExe');
    expect(recheckFn).toContain('!insertmacro cindyHostMessage cindyHostRestartReinstall');
    expect(recheckFn).toContain('!insertmacro cindyHostMessage cindyHostRestartRequired');
    expect(recheckFn).toContain('SetErrorLevel 1602');
    expect(hostStopNsh).not.toContain('.updating');
  });

  it('guards both interactive and silent uninstaller paths and re-verifies before removing files', () => {
    expect(uninstallerNsh.indexOf('call un.checkAppRunning')).toBeLessThan(
      uninstallerNsh.indexOf('!ifmacrodef customRemoveFiles'),
    );
    expect(uninstallerNsh).toContain('!ifmacrodef customRemoveFiles');
    expect(uninstallerNsh).toContain('!insertmacro customRemoveFiles');

    const uninstBlock = sliceBetween(installerNsh, '!else\n  !include "getProcessInfo.nsh"', '!endif');
    expect(uninstBlock).toContain('Var pid');
    expect(uninstBlock).toContain('!macro customCheckAppRunning');
    expect(uninstBlock).toContain('Call un.CindyStopHostAtDir');
    expect(uninstBlock).toContain('${If} $cindyHostHandled == 0\n    ${AndIf} $cindyHostCheckedDir == $INSTDIR');
    expect(uninstBlock).toContain('!insertmacro _CHECK_APP_RUNNING');
    expect(uninstBlock).toContain('${IfThen} ${isUpdated} ${|} StrCpy $cindyHostIntent "upgrade" ${|}');

    const removeBlock = sliceBetween(uninstBlock, '!macro customRemoveFiles', '!macroend');
    expect(removeBlock).toContain('${If} $cindyHostCheckedDir != $INSTDIR');
    expect(removeBlock).toContain('Call un.CindyStopHostAtDir');
    expect(removeBlock).toContain('${If} $cindyHostHandled == 0\n        !insertmacro _CHECK_APP_RUNNING');
    expect(removeBlock).toContain('Call un.CindyProbeHostExe');
    expect(removeBlock).toContain('!insertmacro cindyHostMessage cindyHostRestartRequired');
    expect(removeBlock.indexOf('Call un.CindyProbeHostExe')).toBeLessThan(
      removeBlock.indexOf('Call un.atomicRMDir'),
    );
    expect(removeBlock.indexOf('Call un.CindyProbeHostExe')).toBeLessThan(
      removeBlock.indexOf('RMDir /r $INSTDIR'),
    );
    expect(allowOneNsh).toContain('/SD IDOK IDOK doStopProcess');
  });

  it('matches D5 replacement-stop CLI contract, exit codes, bounded env scrubbing, timeouts, and never kills Host', () => {
    const stopFn = sliceBetween(hostStopNsh, 'Function ${UN}CindyStopHostAtDir', 'FunctionEnd');
    expect(stopFn.indexOf('Call ${UN}CindyProbeHostExe')).toBeLessThan(
      stopFn.indexOf('IfFileExists "$cindyHostDir\\resources\\cindy-host\\bin\\host.mjs"'),
    );
    expect(stopFn).toContain('IfFileExists "$cindyHostDir\\resources\\cindy-host\\bin\\host.mjs" host_script_present 0');
    expect(stopFn).toContain('StrCpy $cindyHostExit "missing_script"');
    expect(stopFn).not.toContain('IfFileExists "$cindyHostDir\\resources\\cindy-host\\bin\\host.mjs" 0 host_clean');
    expect(hostStopNsh).toContain(
      '\'"$R7\\resources\\cindy-host\\bin\\node.exe" "$R7\\resources\\cindy-host\\bin\\host.mjs" stop $R8\'',
    );
    expect(hostStopNsh).toContain('StrCpy $R8 "--for=$cindyHostIntent --check"');
    expect(hostStopNsh).toContain('StrCpy $R8 "--for=$cindyHostIntent --if-idle"');
    expect(hostStopNsh).toContain('StrCpy $R9 30000');
    expect(hostStopNsh).toContain('StrCpy $R9 180000');

    expect(hostStopNsh).toContain(`$cindyHostExit == "${readStopExitCode('stopped')}"`);
    expect(hostStopNsh).toContain(`$cindyHostExit == "${readStopExitCode('notRunning')}"`);
    expect(hostStopNsh).toContain(`$cindyHostExit == "${readStopExitCode('notStarted')}"`);
    expect(hostStopNsh).toContain(`$cindyHostExit == "${readStopExitCode('busy')}"`);
    expect(hostStopNsh).toContain(`$cindyHostExit == "${readStopExitCode('idle')}"`);
    expect(hostStopNsh).not.toMatch(/\$cindyHostExit\s*==\s*"0"/);

    const clearEnvFn = sliceBetween(hostStopNsh, 'Function ${UN}CindyClearHostEnv', 'FunctionEnd');
    for (const envVar of [
      'XDT_USER_DATA_DIR',
      'NODE_OPTIONS',
      'NODE_PATH',
      'ELECTRON_RUN_AS_NODE',
      'CINDY_HOST_',
    ]) {
      expect(clearEnvFn).toContain(envVar);
    }
    expect(clearEnvFn).toContain('kernel32::GetEnvironmentStringsW()');
    expect(clearEnvFn).toContain('kernel32::lstrlenW(p r1)');
    expect(clearEnvFn).toContain('System::Alloc 2048');
    expect(clearEnvFn).toContain('kernel32::lstrcpynW(p r7, p r1, i 1024)');
    expect(clearEnvFn).toContain('System::Free $7');
    expect(clearEnvFn).toContain('kernel32::FreeEnvironmentStringsW(p r0)');
    expect(clearEnvFn).not.toContain('*$1(&w');

    const killLines = `${installerNsh}\n${hostStopNsh}`
      .split(/\r?\n/)
      .filter((line) => /KillProcess|taskkill/i.test(line));
    expect(killLines.length).toBeGreaterThan(0);
    for (const line of killLines) {
      expect(line).toContain('${APP_EXECUTABLE_FILENAME}');
      expect(line).not.toMatch(/node\.exe|cindy-host/i);
    }
  });

  it('localizes waiting and consolidated error messages with English fallback and accurate 30s/3min durations', () => {
    const stopFn = sliceBetween(hostStopNsh, 'Function ${UN}CindyStopHostAtDir', 'FunctionEnd');

    const silentUpgradeBlock = sliceBetween(
      stopFn,
      '${If} $cindyHostIntent == "upgrade"\n  ${AndIf} ${Silent}',
      '${EndIf}',
    );
    expect(silentUpgradeBlock).toContain('nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"');
    expect(silentUpgradeBlock).toContain('Goto abort_silent');

    const doStopBlock = sliceBetween(stopFn, 'host_do_stop:', 'StrCpy $R8 "--for=$cindyHostIntent"');
    expect(doStopBlock).toContain('${IfNot} ${Silent}');
    expect(doStopBlock).toContain('${OrIf} $cindyHostIntent == "uninstall"');
    expect(doStopBlock).toContain('CindyCloseDesktopInner');

    for (const key of [
      'cindyHostWaitingCheck',
      'cindyHostWaitingStop',
      'cindyHostConfirmIdle',
      'cindyHostBusyConfirm',
      'cindyHostOtherUser',
      'cindyHostNotStarted',
      'cindyHostRestartRequired',
      'cindyHostRestartReinstall',
    ]) {
      const targetSource = key === 'cindyHostRestartReinstall' ? hostStopNsh : stopFn;
      expect(targetSource).toContain(`!insertmacro cindyHostMessage ${key}`);
      for (const locale of ['en', 'zh_CN', 'zh_TW', 'ja', 'ko', 'es', 'fr', 'de', 'pt_PT', 'pt_BR', 'id']) {
        expect(hostStopMessagesNsh).toContain(`!define ${key}_${locale} `);
      }
    }
    expect(hostStopMessagesNsh).toContain('${Default}\n      StrCpy $cindyHostMessage "${${KEY}_en}"');
    expect(hostStopMessagesNsh).toMatch(/cindyHostWaitingCheck_en[^\n]*30 seconds/);
    expect(hostStopMessagesNsh).toMatch(/cindyHostWaitingCheck_zh_CN[^\n]*30 秒/);
    expect(hostStopMessagesNsh).toMatch(/cindyHostWaitingStop_en[^\n]*3 minutes/);
    expect(hostStopMessagesNsh).toMatch(/cindyHostWaitingStop_zh_CN[^\n]*最多约 3 分钟/);
    expect(hostStopMessagesNsh).toMatch(
      /cindyHostRestartRequired_en[^\n]*No installation files were changed[^\n]*Restart your computer/,
    );
    expect(hostStopMessagesNsh).toMatch(
      /cindyHostRestartRequired_zh_CN[^\n]*未修改任何安装文件[^\n]*重启电脑/,
    );
    expect(hostStopMessagesNsh).toMatch(
      /cindyHostRestartReinstall_en[^\n]*previous version may already have been removed[^\n]*run the installer again/,
    );
    expect(hostStopMessagesNsh).not.toMatch(
      /cindyHostRestartReinstall_en[^\n]*No installation files were changed/,
    );
    expect(hostStopMessagesNsh).toMatch(
      /cindyHostRestartReinstall_zh_CN[^\n]*旧版本可能已被移除[^\n]*重新运行安装程序/,
    );
    expect(hostStopMessagesNsh).not.toMatch(
      /cindyHostRestartReinstall_zh_CN[^\n]*未修改任何安装文件/,
    );

    const bannerShowMatches = [...stopFn.matchAll(/Banner::show \/NOUNLOAD/g)];
    const bannerDestroyMatches = [...stopFn.matchAll(/Banner::destroy/g)];
    expect(bannerShowMatches.length).toBe(2);
    expect(bannerDestroyMatches.length).toBe(2);
    expect(stopFn).toContain('SetDetailsPrint textonly');
    expect(stopFn).toContain('SetErrorLevel 1602');
    expect(hostStopNsh).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('runs stop command and SID lookup in original user context across UAC and detects other-user Host in all-users installs', () => {
    expect(hostStopNsh).toContain('!insertmacro UAC_AsUser_Call Function ${UN}CindyRunHostStopInner ${UAC_SYNCREGISTERS}');
    expect(hostStopNsh).toContain('!insertmacro UAC_AsUser_Call Function ${UN}CindyCloseDesktopInner ${UAC_SYNCREGISTERS}');
    expect(hostStopNsh).toContain('!insertmacro UAC_AsUser_Call Function ${UN}CindyReadWhoami ${UAC_SYNCREGISTERS}');

    const otherUserFn = sliceBetween(hostStopNsh, 'Function ${UN}CindyCheckOtherUserHost', 'FunctionEnd');
    expect(otherUserFn).toContain('${If} $installMode != "all"');
    expect(otherUserFn).toContain('${If} $installMode != ""');
    expect(otherUserFn).toContain('${OrIfNot} ${UAC_IsAdmin}');
    expect(otherUserFn).toContain('GetOwnerSid');
    expect(otherUserFn).toContain('exit 46');
    expect(otherUserFn).not.toContain('w "$R0"');
    expect(otherUserFn).toContain('w r10');
    expect(otherUserFn).toContain('w r11');
  });

  it('stays cleanly compilable under makensis /WX with no unused functions or broken LogicLib jumps', () => {
    expect(directoryNsh).toContain('!ifmacrodef cindyHostStopFunctions');
    expect(directoryNsh).toContain('!insertmacro cindyHostStopFunctions ""');
    expect(hostStopNsh).toContain('!ifdef BUILD_UNINSTALLER\n!macro customHeader\n  !insertmacro cindyHostStopFunctions "un."\n!macroend\n!endif');

    expect(hostStopNsh).not.toMatch(/\$\{IfThen\}.*\$\{IfThen\}/);
    expect(hostStopNsh).not.toMatch(/StrCmp[^\n]+\+[0-9]+/);
    expect(hostStopNsh).not.toMatch(/IfFileExists[^\n]+\+[0-9]+/);

    const definedFns = [...hostStopNsh.matchAll(/^Function (?:\$\{UN\})?(\w+)/gm)].map((m) => m[1]);
    expect(definedFns.length).toBeGreaterThan(0);
    for (const fn of definedFns) {
      const refs = new RegExp(`(?:Call (?:\\$\\{UN\\}|un\\.)?|Function (?:\\$\\{UN\\})?)${fn}\\b`, 'g');
      const count = (`${hostStopNsh}\n${installerNsh}`.match(refs) ?? []).length;
      expect(count, `function ${fn} must be referenced so makensis /WX never warns`).toBeGreaterThanOrEqual(2);
    }
  });
});
