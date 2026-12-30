import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = resolve(desktopRoot, '../..');
const read = (rel) => readFileSync(resolve(repoRoot, rel), 'utf8').replaceAll('\r\n', '\n');

const directoryNsh = read('apps/desktop/resources/installer-directory.nsh');
const installerNsh = read('apps/desktop/resources/installer.nsh');
const directoryFixtureNsi = read('apps/desktop/scripts/fixtures/installer-directory-check.nsi');
const checkWindowsInstallerMjs = read('apps/desktop/scripts/check-windows-installer.mjs');

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  expect(from, `missing marker ${start}`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to, `missing end marker ${end} after ${start}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('Windows NSIS installer directory normalization and removal guard', () => {
  it('reuses the selected directory only when its last segment matches APP_FILENAME and it is missing, empty, or an existing installation', () => {
    expect(directoryNsh).not.toContain('!include StrContains.nsh');
    expect(directoryNsh).not.toContain('${StrContains}');

    const sidFn = sliceBetween(directoryNsh, 'Function CindyGetUserSid', 'FunctionEnd');
    expect(sidFn).not.toContain('*$5(&w');
    expect(sidFn).toContain('kernel32::lstrcpynW(w .r6, p r5, i ${NSIS_MAX_STRLEN})');

    expect(directoryNsh).toContain('Var cindyDirectoryInput');

    const normalizeFn = sliceBetween(directoryNsh, 'Function CindyNormalizeDirectory', 'FunctionEnd');
    expect(normalizeFn).not.toContain('System::Call');
    expect(normalizeFn).toContain('StrLen $1 $cindyDirectoryInput');
    expect(normalizeFn).toContain('StrCpy $3 $cindyDirectoryInput 1 $2');
    expect(normalizeFn).toContain('${If} $2 < $1');
    expect(normalizeFn).toContain('${If} $3 == "/"');
    expect(normalizeFn).toContain('StrCpy $3 "\\"');
    expect(normalizeFn).toContain('${If} $1 == "\\"');
    expect(normalizeFn).toContain('${If} $0 == ""\n        StrCpy $INSTDIR ""');
    expect(normalizeFn).toContain('${GetRoot} "$0" $1');
    expect(normalizeFn).toContain('${If} $0 != $1');
    expect(normalizeFn).toContain('${GetFileName} "$0" $1');
    expect(normalizeFn).toContain('${If} $1 == "${APP_FILENAME}"');
    expect(normalizeFn).toContain('${IfNot} ${FileExists} "$0\\*.*"');
    expect(normalizeFn).toContain('${IfNot} ${FileExists} "$0"');
    expect(normalizeFn).toContain('${If} ${FileExists} "$0\\${APP_EXECUTABLE_FILENAME}"');
    expect(normalizeFn).toContain('${OrIf} ${FileExists} "$0\\${UNINSTALL_FILENAME}"');
    expect(normalizeFn).toContain('${DirState} "$0" $2');
    expect(normalizeFn).toContain('${If} $2 == 0');
    expect(normalizeFn).toContain('StrCpy $INSTDIR "$0\\${APP_FILENAME}"');
    expect(normalizeFn).toContain('ClearErrors');
    expect(normalizeFn.match(/^\s*Push \$[0-3]$/gm)).toHaveLength(4);
    expect(normalizeFn.match(/^\s*Pop \$[0-3]$/gm)).toHaveLength(4);
    expect(normalizeFn).not.toMatch(/StrCmp[^\n]+\+[0-9]+/);
    expect(normalizeFn).not.toMatch(/IfFileExists[^\n]+\+[0-9]+/);

    const leaveFn = sliceBetween(directoryNsh, 'Function CindyDirectoryLeave', 'FunctionEnd');
    expect(leaveFn).toContain('${NSD_GetText} $mui.DirectoryPage.Directory $cindyDirectoryInput');
    expect(leaveFn).not.toContain('${NSD_GetText} $mui.DirectoryPage.Directory $INSTDIR');

    const definedLabels = [...normalizeFn.matchAll(/^\s*(\w+):$/gm)].map((m) => m[1]);
    expect(definedLabels.length).toBeGreaterThan(0);
    for (const label of definedLabels) {
      expect(
        normalizeFn,
        `label ${label} must be jumped to so makensis /WX never warns`,
      ).toContain(`Goto ${label}`);
    }
  });

  it('preserves --updated upgrade paths in CindyDirectoryBeforeInstall', () => {
    const beforeInstallFn = sliceBetween(
      directoryNsh,
      'Function CindyDirectoryBeforeInstall',
      'FunctionEnd',
    );
    const updatedGuard = sliceBetween(beforeInstallFn, '${IfNot} ${isUpdated}', '${EndIf}');
    expect(updatedGuard).toContain('StrCpy $cindyDirectoryInput $INSTDIR');
    expect(updatedGuard).toContain('Call CindyNormalizeDirectory');
    expect(beforeInstallFn.indexOf('${EndIf}')).toBeLessThan(
      beforeInstallFn.indexOf('Call CindyEnsureDirectoryWritable'),
    );
  });

  it('refuses recursive removal in customRemoveFiles when INSTDIR is unsafe or lacks an installation marker', () => {
    const uninstBlock = sliceBetween(installerNsh, '!else\n  !include "getProcessInfo.nsh"', '!endif');
    const removeBlock = sliceBetween(uninstBlock, '!macro customRemoveFiles', '!macroend');

    expect(removeBlock).toContain('StrLen $R1 $R0');
    expect(removeBlock).toContain('${If} $R1 <= 2');
    expect(removeBlock).toContain('${OrIf} $R2 == ":"');
    expect(removeBlock).toContain('${IfNot} ${FileExists} "$R0\\${APP_EXECUTABLE_FILENAME}"');
    expect(removeBlock).toContain('${AndIfNot} ${FileExists} "$R0\\resources\\app.asar"');

    const markerCheckIdx = removeBlock.indexOf('${IfNot} ${FileExists} "$R0\\${APP_EXECUTABLE_FILENAME}"');
    expect(markerCheckIdx).toBeGreaterThan(-1);
    expect(markerCheckIdx).toBeLessThan(removeBlock.indexOf('Call un.atomicRMDir'));
    expect(markerCheckIdx).toBeLessThan(removeBlock.indexOf('RMDir /r $INSTDIR'));
  });

  it('exercises directory normalization and --updated preservation in the native Windows NSIS harness', () => {
    expect(directoryFixtureNsi).toContain('!define APP_EXECUTABLE_FILENAME');
    expect(directoryFixtureNsi).toContain('!define UNINSTALL_FILENAME');
    expect(directoryFixtureNsi).toContain('ReadINIStr $cindyDirectoryInput "${TEST_ROOT}\\case.ini" input directory');
    expect(directoryFixtureNsi).toContain('Call CindyNormalizeDirectory');
    expect(directoryFixtureNsi).toContain('Call CindyDirectoryBeforeInstall');
    expect(directoryFixtureNsi).toContain('Var testUpdated');

    expect(checkWindowsInstallerMjs).toContain("'normalize'");
    expect(checkWindowsInstallerMjs).toContain("'before-install-updated'");
    expect(checkWindowsInstallerMjs).toContain("replaceAll('\\\\', '/')");
    expect(checkWindowsInstallerMjs).toContain("'C:/'");
  });

  it('keeps all functions in installer-directory.nsh referenced for makensis /WX', () => {
    const definedFns = [...directoryNsh.matchAll(/^\s*Function (\w+)/gm)].map((m) => m[1]);
    expect(definedFns.length).toBeGreaterThan(0);
    for (const fn of definedFns) {
      const refs = new RegExp(`(?:Call |Function |MUI_PAGE_CUSTOMFUNCTION_(?:PRE|LEAVE) )${fn}\\b`, 'g');
      const count = (directoryNsh.match(refs) ?? []).length;
      expect(count, `function ${fn} must be referenced so makensis /WX never warns`).toBeGreaterThanOrEqual(2);
    }
  });
});
