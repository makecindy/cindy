import { createGhostProductionCallbacks } from '../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { PluginRetirement } from '../cindy-brain/pluginRetirement.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

describe('Ghost account-boundary teardown ordering', () => {
  afterEach(() => vi.useRealTimers());
  it.each(['success', 'revoke', 'timeout', 'both'] as const)('reports actual retirement outcome after production account cleanup: %s', async mode => {
    vi.useFakeTimers();
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'old', revision: 'r1' }), invalidate() {},
      timeoutMs: 5, revoke: async () => { if (mode === 'revoke' || mode === 'both') throw Error('exit unconfirmed'); } });
    const old = gate.begin('plugin');
    if (mode !== 'timeout') old.release();
    const events: string[] = [];
    const { interruptGhostCallsForAccountBoundary } = createGhostProductionCallbacks<{
      interruptGhostCallsForAccountBoundary(): Promise<void>;
    }>({ functions: ['interruptGhostCallsForAccountBoundary'] })({
      pluginRetirement: gate, log: { warn() {} }, clearCardActionPending() {}, taskEventIndex: { replace() {} },
      setTaskChangeListener() {}, managerSingleton: null, revokePluginAppServers: async () => { events.push('servers'); },
      pluginDownloads: { abortAll() {} }, cancelActiveGhostOauthFlow() {}, getBotAuthorizationService: () => null,
      getGhostSetupInteractionBridge: () => null, getGhostGrantConfirmBridge: () => null,
      getGhostConfirmDialogBridge: () => null, getGhostFormDialogBridge: () => null, modelPickerSingleton: null,
      getForgeOidcInstallConfirmBridge: () => null, installConsentWindowBridge: { cancelAll() {} },
      abortAllGhostInstallConsentPrompts() {}, runtimeSingleton: null, fsSlotSingleton: null, networkSlotSingleton: null,
      resetNodeRuntimeBrokerForAccountBoundary() { events.push('broker'); },
      liveScreenHostSingleton: { clearAll() { events.push('liveScreens'); } },
      pluginDeviceSync: { reset() {} },
      pluginLiveScreenViews: { endAll() {} }, getGhostLibrarySlot: () => ({ disposeAll: async () => {} }),
      panelGuestRegistrySingleton: null, libraryExtraDirSync: null, getGhostSetupCoordinator: () => ({
        waitForActionsIdle: async () => { events.push('cleanup'); if (mode === 'both') throw Error('cleanup failed'); },
      }),
    });
    const { teardownGhostProjectionBoundary } = createGhostProductionCallbacks<{
      teardownGhostProjectionBoundary(reason: string): Promise<void>;
    }>({ source: new URL('../bootstrap-electron.ts', import.meta.url), variables: ['AUTH_BOUNDARY_WAIT_TIMEOUT_MS'],
      functions: ['withAuthBoundaryTimeout', 'teardownGhostProjectionBoundary'],
    })({ PLUGIN_RETIREMENT_TIMEOUT_MS: 15_000, interruptGhostCallsForAccountBoundary,
      waitForGhostMutations: async () => { events.push('leases'); }, suspendAllGhosts: async () => { events.push('suspend'); },
      authBoundaryLog: { error() {} } });
    const result = teardownGhostProjectionBoundary('switch').then(() => null, error => error as Error);
    await vi.advanceTimersByTimeAsync(5);
    const error = await result;
    expect(events).toEqual(['servers', 'broker', 'liveScreens', 'cleanup', 'leases', 'suspend']);
    if (mode === 'success') expect(error).toBeNull();
    else {
      const messages = (value: unknown): string[] => value instanceof AggregateError
        ? [value.message, ...value.errors.flatMap(messages)] : [String(value)];
      expect(messages(error)).toContain('PLUGIN_ACCOUNT_RETIREMENT_FAILED');
      if (mode === 'both') expect(messages(error)).toContain('Error: cleanup failed');
      old.release();
      expect(gate.admit('plugin')).not.toBeNull();
    }
  });

  it.each([11_000, 14_500])('allows a %s ms plugin drain plus cleanup before handing over', async drainMs => {
    vi.useFakeTimers();
    let finish!: () => void;
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'old', revision: 'r1' }), invalidate() {}, revoke: async () => {} });
    const operation = gate.begin('plugin');
    const events: string[] = [];
    const { teardownGhostProjectionBoundary } = createGhostProductionCallbacks<{
      teardownGhostProjectionBoundary(reason: string): Promise<void>;
    }>({ source: new URL('../bootstrap-electron.ts', import.meta.url),
      variables: ['AUTH_BOUNDARY_WAIT_TIMEOUT_MS'], functions: ['withAuthBoundaryTimeout', 'teardownGhostProjectionBoundary'],
    })({
      PLUGIN_RETIREMENT_TIMEOUT_MS: 15_000,
      interruptGhostCallsForAccountBoundary: async () => {
        await gate.retireAllForAccountBoundary();
        await new Promise<void>(resolve => { finish = resolve; }); events.push('clean');
      },
      waitForGhostMutations: async () => { events.push('leases'); },
      suspendAllGhosts: async () => { events.push('suspend'); }, authBoundaryLog: { error() {} },
    });
    const closing = teardownGhostProjectionBoundary('switch').then(() => 'done', () => 'failed');
    await vi.advanceTimersByTimeAsync(drainMs);
    expect(operation.current()).toBe(false);
    operation.release(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_000); finish();
    expect(await closing).toBe('done');
    expect(events).toEqual(['clean', 'leases', 'suspend']);
  });

  it('still bounds plugin cleanup after the full retirement and cleanup budget', async () => {
    vi.useFakeTimers();
    const suspend = vi.fn(async () => {});
    const { teardownGhostProjectionBoundary } = createGhostProductionCallbacks<{
      teardownGhostProjectionBoundary(reason: string): Promise<void>;
    }>({ source: new URL('../bootstrap-electron.ts', import.meta.url),
      variables: ['AUTH_BOUNDARY_WAIT_TIMEOUT_MS'], functions: ['withAuthBoundaryTimeout', 'teardownGhostProjectionBoundary'],
    })({ PLUGIN_RETIREMENT_TIMEOUT_MS: 15_000,
      interruptGhostCallsForAccountBoundary: () => new Promise<void>(() => {}),
      waitForGhostMutations: async () => {}, suspendAllGhosts: suspend, authBoundaryLog: { error() {} } });
    const closing = teardownGhostProjectionBoundary('switch').then(() => 'done', () => 'failed');
    await vi.advanceTimersByTimeAsync(24_999);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await closing).toBe('failed');
    expect(suspend).toHaveBeenCalledOnce();
  });

  const bootstrap = readFileSync(
    resolve(__dirname, '../bootstrap-electron.ts'),
    'utf8',
  ).replace(/\r\n?/g, '\n');
  const ghostIndex = readFileSync(
    resolve(__dirname, '../cindy-brain/index.ts'),
    'utf8',
  ).replace(/\r\n?/g, '\n');

  it('interrupts long setup, grant, and pipe waits before draining owner leases', () => {
    const start = bootstrap.indexOf(
      'async function teardownGhostProjectionBoundary(reason: string): Promise<void> {',
    );
    const end = bootstrap.indexOf('\n}\n', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = bootstrap.slice(start, end);

    const interrupt = body.search(
      /await\s+run\(\s*'interruptGhostCallsForAccountBoundary'\s*,\s*\(\s*\)\s*=>\s*withAuthBoundaryTimeout\(\s*'interrupt Ghost calls'\s*,\s*interruptGhostCallsForAccountBoundary\s*,\s*PLUGIN_RETIREMENT_TIMEOUT_MS\s*\+\s*AUTH_BOUNDARY_WAIT_TIMEOUT_MS\s*\)\s*,?\s*\)\s*;/,
    );
    const wait = body.search(
      /await\s+run\(\s*'waitForGhostMutations'\s*,\s*\(\s*\)\s*=>\s*withAuthBoundaryTimeout\(\s*'wait for Ghost mutations'\s*,\s*waitForGhostMutations\s*,?\s*\)\s*,?\s*\)\s*;/,
    );
    const suspend = body.search(/await\s+run\(\s*'suspendAllGhosts'\s*,\s*suspendAllGhosts\s*,?\s*\)\s*;/);

    expect(interrupt).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(-1);
    expect(suspend).toBeGreaterThan(-1);
    expect(interrupt).toBeLessThan(wait);
    expect(wait).toBeLessThan(suspend);
  });

  it.each(['interruptGhostCallsForAccountBoundary', 'suspendAllGhosts'])('awaits plugin page teardown in %s', name => {
    const start = ghostIndex.indexOf(`export async function ${name}(): Promise<void> {`);
    const end = ghostIndex.indexOf('\n}', start);
    expect(start).toBeGreaterThan(-1);
    expect(ghostIndex.slice(start, end)).toMatch(/await\s+revokePluginAppServers\(\);/);
  });

  it('replaces the terminal Node broker after an owner boundary', () => {
    const helperStart = ghostIndex.indexOf(
      'function resetNodeRuntimeBrokerForAccountBoundary(): void {',
    );
    const helperEnd = ghostIndex.indexOf('\n}', helperStart);
    const helper = ghostIndex.slice(helperStart, helperEnd);

    expect(helperStart).toBeGreaterThan(-1);
    expect(helper).toContain('broker.destroyAll();');
    expect(helper).toContain('nodeRuntimeBrokerSingleton = null;');
    expect(ghostIndex).toContain('resetNodeRuntimeBrokerForAccountBoundary();');
  });
});
