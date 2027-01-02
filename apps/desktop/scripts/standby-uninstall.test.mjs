import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BRAND_IDENTITY } from '../../../packages/maker-shared/src/brandIdentity.ts';

const installer = readFileSync(new URL('../resources/installer.nsh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const uninstall = installer.match(/!macro customUnInstall\b([\s\S]*?)!macroend/)?.[1] ?? '';
const cleanup = installer.match(/!macro cindyRemoveDesktopStandby\b([\s\S]*?)!macroend/)?.[1] ?? '';

describe('Windows desktop standby uninstall', () => {
  it('dispatches only known app IDs on a full uninstall', () => {
    const fullUninstall = uninstall.match(/\$\{IfNot\} \$\{isUpdated\}([\s\S]*?)\$\{EndIf\}/)?.[1] ?? '';
    const branches = fullUninstall.matchAll(
      /!(?:else )?if "\$\{APP_ID\}" == "([^"]+)"\s+!insertmacro cindyRemoveDesktopStandby "([^"]+)" "([^"]+)"/g,
    );
    const expected = Object.entries(BRAND_IDENTITY.appIdByRegion).map(([region, appId]) => [
      appId,
      BRAND_IDENTITY.userDataDirNameByRegion[region],
      region === 'cn' ? 'cindycn-remote-daemon' : 'cindy-remote-daemon',
    ]);
    expect(Array.from(branches, (match) => match.slice(1))).toEqual(expect.arrayContaining(expected));
    expect(uninstall.match(/!insertmacro cindyRemoveDesktopStandby/g)).toHaveLength(expected.length);
  });

  it('uses the current profile for standby cleanup and restores all-users mode even when no grant exists', () => {
    const grantCheck = cleanup.indexOf('${If} ${FileExists}');
    const restore = cleanup.lastIndexOf('${If} $installMode == "all"');
    expect(grantCheck).toBeGreaterThan(0);
    expect(cleanup.slice(0, grantCheck)).toMatch(
      /\$\{If\}\s+\$installMode == "all"\s+SetShellVarContext current\s+\$\{EndIf\}\s*$/,
    );
    expect(cleanup.slice(grantCheck, restore)).toMatch(/\$\{EndIf\}\s*$/);
    expect(cleanup.slice(restore)).toMatch(
      /^\$\{If\}\s+\$installMode == "all"\s+SetShellVarContext all\s+\$\{EndIf\}\s*$/,
    );
  });

  it('revokes the selected grant and checks the single task action before removal', () => {
    const grant = '"$APPDATA\\${PROFILE}\\remote-desktop-service\\state\\grant.json"';
    expect(cleanup).toContain('${FileExists} ' + grant);
    expect(cleanup).toContain('Delete ' + grant);
    expect(cleanup).toContain("Get-ScheduledTask -TaskPath '\\' -TaskName '${TASK}'");
    expect(cleanup).toContain("'${PROFILE}\\remote-desktop-service\\state\\node.exe'");
    expect(cleanup).toContain("[IO.Path]::Combine([IO.Path]::GetDirectoryName($$expected), 'cindy-remote-launcher.exe')");
    expect(cleanup).toContain("[IO.Path]::Combine([IO.Path]::GetDirectoryName($$expected), 'cindy-remote-launcher-v2.exe')");
    const guard = '@($$task.Actions).Count -eq 1 -and $$task.Actions[0].Execute -in @($$expected, $$launcher, $$launcherV2)) {';
    const guarded = cleanup.split(guard)[1]?.split('}')[0];
    expect(guarded).toContain('Stop-ScheduledTask -InputObject $$task');
    expect(guarded).toContain('Unregister-ScheduledTask -InputObject $$task -Confirm:$$false');
    expect(uninstall + cleanup).not.toContain('schtasks.exe');
  });

  it('removes regional deep-link schemes only for matching non-upgrade uninstalls owned by this install dir', () => {
    const schemeMacro = installer.match(/!macro cindyRemoveRegionalDeepLinkSchemeOnUninstall\b([\s\S]*?)!macroend/)?.[1] ?? '';
    expect(schemeMacro).toContain('${IfNot} ${isUpdated}');
    expect(schemeMacro).toContain('ReadRegStr $R0 HKCU "Software\\Classes\\${SCHEME}\\shell\\open\\command" ""');
    expect(schemeMacro).toContain('DeleteRegKey HKCU "Software\\Classes\\${SCHEME}"');
    expect(uninstall).toContain('!if "${APP_ID}" == "com.xd.cindycn"\n    !insertmacro cindyRemoveRegionalDeepLinkSchemeOnUninstall "cindycn"');
    expect(uninstall).toContain('!else if "${APP_ID}" == "com.xd.cindydev"\n    !insertmacro cindyRemoveRegionalDeepLinkSchemeOnUninstall "cindydev"');
    expect(uninstall).not.toContain('!insertmacro cindyRemoveRegionalDeepLinkSchemeOnUninstall "cindy"');
  });
});

it('preserves a verified protected lock-screen service only during an update', () => {
  const init = installer.match(/!macro customUnInit\b([\s\S]*?)!macroend/)?.[1] ?? '';
  const update = init.match(/\$\{If\} \$\{isUpdated\}([\s\S]*?)\$\{EndIf\}\s*\$\{EndIf\}/)?.[1] ?? '';
  expect(update).toContain('cindy-windows-desktop-host.exe" --can-preserve-on-update');
  expect(update).toMatch(/Pop \$R0\s+Pop \$R1\s+\$\{If\} \$R0 == 0\s+Goto cindy_remote_service_done/);
  expect(init.match(/Goto cindy_remote_service_done/g)).toHaveLength(1);
  expect(init.indexOf(' --uninstall')).toBeGreaterThan(init.indexOf(' --can-preserve-on-update'));
  expect(init.indexOf(' --elevate-uninstall')).toBeGreaterThan(init.indexOf(' --uninstall'));
  expect(init).toMatch(/--elevate-uninstall[\s\S]*Abort[\s\S]*cindy_remote_service_done:/);
});
