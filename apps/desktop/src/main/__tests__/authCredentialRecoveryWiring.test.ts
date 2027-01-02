import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const bootstrap = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');

describe('production credential recovery wiring', () => {
  it.each([false, true])(
    'checks recovery after a login action settles (rejects=%s)',
    async (rejects) => {
      const start = bootstrap.indexOf("ipcMain.handle('auth:dispatch-login-action',");
      const end = bootstrap.indexOf("ipcMain.handle('auth:get-captcha-challenge-url',", start);
      const compiled = transpileModule(bootstrap.slice(start, end), {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText;
      let handler!: (event: unknown, action: unknown) => Promise<unknown>;
      let settle!: () => void;
      const outcome = rejects
        ? new Error('storage unavailable')
        : { success: false, code: 'CREDENTIAL_STORE_UNAVAILABLE' };
      const dispatch = vi.fn(
        () =>
          new Promise((resolve, reject) => {
            settle = () => (rejects ? reject(outcome) : resolve(outcome));
          }),
      );
      const request = vi.fn();
      const trusted = { sender: {} };
      const document = new AbortController().signal;
      const guard = vi.fn((event) => {
        if (event !== trusted) throw new Error('untrusted');
      });
      const deps = {
        ipcMain: {
          handle: (_channel: string, callback: typeof handler) => {
            handler = callback;
          },
        },
        embeddedDocument: (sender: unknown) => {
          expect(sender).toBe(trusted.sender);
          return document;
        },
        authManager: { dispatchLoginAction: dispatch },
        authCredentialRecovery: { request },
        assertTrustedAppRendererEvent: guard,
      };
      new Function(...Object.keys(deps), compiled)(...Object.values(deps));
      await expect(handler('untrusted', { type: 'reset' })).rejects.toThrow('untrusted');
      expect(dispatch).not.toHaveBeenCalled();
      const action = { type: 'reset' };
      const pending = handler(trusted, action);
      expect(dispatch).toHaveBeenCalledWith(action, document);
      expect(request).not.toHaveBeenCalled();
      settle();
      if (rejects) await expect(pending).rejects.toBe(outcome);
      else await expect(pending).resolves.toBe(outcome);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('connects observed failures to recovery without probing the credential backend', () => {
    const wiring = bootstrap.match(
      /const authCredentialRecovery = createAuthCredentialRecovery\(\{([\s\S]*?)\n\}\);/,
    )?.[1];
    expect(wiring).toBeDefined();
    expect(wiring).toContain("enabled: (process.platform === 'darwin' || process.platform === 'win32') && app.isPackaged");
    expect(wiring).toContain('authManager.needsCredentialProcessRecovery()');
    expect(wiring).not.toContain('safeStorage');
    expect(wiring).toContain('authManager.isAuthFlowBusy()');
    expect(wiring).toContain('hasUpdateRelaunchBusyActivity');
    expect(wiring).toContain('evaluateRelaunchBusyActivity(readRelaunchActivitySources())');
    expect(wiring).toContain('app.relaunch({ args })');
    expect(wiring).toContain('app.quit()');
  });

  it.each([
    { rejects: false, versionLaunchPending: false },
    { rejects: false, versionLaunchPending: true },
    { rejects: true, versionLaunchPending: false },
    { rejects: true, versionLaunchPending: true },
  ].flatMap(row => [false, true].map(hostClientMode => ({ ...row, hostClientMode }))))(
    'preserves recovery owner and outcome: rejects=$rejects, pending=$versionLaunchPending, client=$hostClientMode',
    async ({ rejects, versionLaunchPending, hostClientMode }) => {
      const start = bootstrap.indexOf("ipcMain.handle('auth:initialize',");
      const end = bootstrap.indexOf("ipcMain.handle('auth:get-login-state',", start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const compiled = transpileModule(bootstrap.slice(start, end), {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText;
      let handler!: () => Promise<unknown>;
      const outcome = rejects ? new Error('owner teardown failed') : { isAuthenticated: false };
      const request = vi.fn();
      const recordStartupResult = vi.fn();
      const getAuthState = vi.fn(() => outcome);
      const refresh = vi.fn();
      const syncHostMirrorOwner = vi.fn();
      const deps = {
        hostClientMode,
        syncHostMirrorOwner: hostClientMode ? syncHostMirrorOwner : null,
        companyReporting: hostClientMode ? null : { refresh },
        ipcMain: {
          handle: (_channel: string, callback: typeof handler) => {
            handler = callback;
          },
        },
        authManager: {
          initialize: () => (rejects ? Promise.reject(outcome) : Promise.resolve(outcome)),
          requestStableOwnerPostCommit: vi.fn(),
          getAuthState,
        },
        authCredentialRecovery: { request },
        app: { isPackaged: true },
        isCindyVersionLaunchPending: vi.fn(() => versionLaunchPending),
        recordDesktopDevAuthStartupResult: recordStartupResult,
        noteAuthColdStartState: vi.fn(),
        noteStructuredDiagnosticsAuthSettled: vi.fn(),
      };
      new Function(...Object.keys(deps), compiled)(...Object.values(deps));
      if (rejects) await expect(handler()).rejects.toBe(outcome);
      else await expect(handler()).resolves.toBe(outcome);
      expect(request).toHaveBeenCalledTimes(hostClientMode ? 0 : 1);
      if (!rejects && hostClientMode) expect(syncHostMirrorOwner).toHaveBeenCalledExactlyOnceWith(outcome);
      else expect(syncHostMirrorOwner).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledTimes(!rejects && !hostClientMode ? 1 : 0);
      if (!rejects && versionLaunchPending) {
        expect(recordStartupResult).toHaveBeenCalledExactlyOnceWith(
          outcome,
          null,
          expect.any(Function),
        );
        expect(recordStartupResult.mock.calls[0][2]()).toBe(outcome);
        expect(getAuthState).toHaveBeenCalledTimes(1);
      } else {
        expect(recordStartupResult).not.toHaveBeenCalled();
        expect(getAuthState).not.toHaveBeenCalled();
      }
      expect(deps.noteStructuredDiagnosticsAuthSettled).toHaveBeenCalledTimes(1);
    },
  );

  it('settles structured diagnostics when a cold-start completion rejects', async () => {
    const start = bootstrap.indexOf("ipcMain.handle('auth:initialize',");
    const end = bootstrap.indexOf("ipcMain.handle('auth:get-login-state',", start);
    const compiled = transpileModule(bootstrap.slice(start, end), {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
    let handler!: () => Promise<unknown>;
    const outcome = { isAuthenticated: false };
    const settle = vi.fn();
    const coldStartFailure = new Error('cold-start owner failed');
    const deps = {
      hostClientMode: false,
      syncHostMirrorOwner: null,
      companyReporting: null,
      ipcMain: {
        handle: (_channel: string, callback: typeof handler) => {
          handler = callback;
        },
      },
      authManager: {
        initialize: (options: { onColdStartPending?: (completion: Promise<unknown>) => void }) => {
          const completion = Promise.reject(coldStartFailure);
          options.onColdStartPending?.(completion);
          return Promise.resolve(outcome);
        },
        requestStableOwnerPostCommit: vi.fn(),
        getAuthState: () => outcome,
      },
      authCredentialRecovery: { request: vi.fn() },
      app: { isPackaged: true },
      isCindyVersionLaunchPending: vi.fn(() => false),
      recordDesktopDevAuthStartupResult: vi.fn(),
      noteAuthColdStartState: vi.fn(),
      noteStructuredDiagnosticsAuthSettled: settle,
    };
    new Function(...Object.keys(deps), compiled)(...Object.values(deps));
    await expect(handler()).resolves.toBe(outcome);
    await vi.waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
  });

  it('requests recovery after resume, and removes screen listeners on quit', () => {
    expect(bootstrap).toMatch(
      /onPowerMonitorEvent\('resume', \(\) => \{\s*authCredentialRecovery\.request\(\)/,
    );
    expect(bootstrap).toMatch(
      /const stopProviderModelScreenUnlock = onPowerMonitorEvent\(\s*'unlock-screen',\s*handleProviderModelScreenUnlock,?\s*\);/,
    );
    expect(bootstrap).toMatch(
      /const stopAuthCredentialScreenLock = onPowerMonitorEvent\(\s*'lock-screen',\s*authCredentialRecovery\.onScreenLock,?\s*\);/,
    );
    expect(bootstrap).toMatch(
      /const stopAuthCredentialScreenUnlock = onPowerMonitorEvent\(\s*'unlock-screen',\s*authCredentialRecovery\.onScreenUnlock,?\s*\);/,
    );
    const quitBlock = bootstrap.match(
      /onQuit\(\s*'auth-credential-recovery',\s*\(\) => \{([\s\S]*?)\},\s*'sync',?\s*\);/,
    )?.[1];
    expect(quitBlock).toBeDefined();
    expect(quitBlock).toContain('authCredentialRecovery.dispose();');
    expect(quitBlock).toContain('stopProviderModelScreenUnlock();');
    expect(quitBlock).toContain('stopAuthCredentialScreenLock();');
    expect(quitBlock).toContain('stopAuthCredentialScreenUnlock();');
  });
});
