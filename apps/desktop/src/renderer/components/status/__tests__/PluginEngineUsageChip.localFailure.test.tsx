// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configurePluginHarnessRegistry,
  PLUGIN_USAGE_WORKER_FAILURE,
} from '../../../../main/cindy-brain/pluginHarnesses';
import { registerPluginEnginesIpc } from '../../../../main/maker-ipc/pluginEnginesIpc';
import { validateGhostManifest, type InstalledGhost } from '../../../../shared/ghost';
import { PLUGIN_ENGINES_INVOKE } from '../../../../shared/pluginEngines';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';

const KEY = 'dsh-plugin:dsh';

function fixtureGhost(): InstalledGhost {
  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'dsh-plugin', name: 'DSH', version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [{ id: 'dsh', name: 'DSH', protocol: 'acp', entry: 'engine.js' }],
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return {
    manifest: parsed.manifest, dir: '/plugins/dsh-plugin', enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    approvedHarnesses: ['dsh'],
  };
}

let owner = 0;
let disposeIpc: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  owner += 1;
  setDataOwnerGeneration(`plugin-chip-local-failure-${owner}`);
});

afterEach(() => {
  cleanup();
  disposeIpc?.();
  disposeIpc = undefined;
  configurePluginHarnessRegistry({
    listGhosts: () => [], isAvailable: () => false, readAvailability: () => undefined,
    uiLocale: () => 'en', spawn: vi.fn() as never,
  });
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function setupChip(readUsage: () => Promise<unknown>) {
  configurePluginHarnessRegistry({
    listGhosts: () => [fixtureGhost()],
    isAvailable: () => true,
    readAvailability: () => ({ harnesses: [{ id: 'dsh', available: true, reportsUsage: true }] }),
    uiLocale: () => 'en',
    spawn: vi.fn() as never,
    now: () => Date.now(),
    usageTiming: {
      activeThrottleMs: 0, idleThrottleMs: 0, resetMinIntervalMs: 0,
      failureBackoffInitialMs: 0, failureBackoffMaxMs: 0,
    },
    readUsage,
  });
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  disposeIpc = registerPluginEnginesIpc({
    handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown); },
    assertTrusted: () => {},
    broadcast: () => {},
    notifyRemoteChanged: () => {},
    isDeviceLinkInvoke: () => false,
    remoteUse: { read: () => ({ supported: false, enabled: false }), set: async () => ({ supported: false, enabled: false }), onChange: () => () => {} },
    settings: { read: () => ({}), update: async () => {}, onChange: () => () => {} },
    accountProviders: { refreshReports: async () => {}, list: () => [], models: () => [], sources: () => null, onChange: () => () => {} },
    currentOwnerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
    isCurrentOwner: () => true,
  });
  const usageHandler = handlers.get(PLUGIN_ENGINES_INVOKE.USAGE)!;
  const getPluginEngineUsage = vi.fn((key: string, task?: unknown) => usageHandler({}, key, task));
  vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage }, deviceLink: { invoke: getPluginEngineUsage } });
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: {
      'todaySpend.claude.windowSegment': '{{label}} {{remaining}}',
      'quotaCard.usageTitle': 'Usage',
      'providerShare.insights.updated': 'Updated {{time}}',
    } } },
  });
  const renderChip = () => render(
    <I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey={KEY} deviceId={null} running={false} />
    </I18nextProvider>,
  );
  return { getPluginEngineUsage, renderChip };
}

describe('PluginEngineUsageChip local quota worker failures', () => {
  it('shows the last successful update time when the local plugin quota worker fails', async () => {
    const updatedAt = Date.now();
    const snapshot = { updatedAt, windows: [{ label: 'Gemini', remainingPercent: 80 }] };
    let failing = false;
    const { getPluginEngineUsage, renderChip } = await setupChip(async () => (failing ? PLUGIN_USAGE_WORKER_FAILURE : snapshot));
    renderChip();
    await tick(0);
    const chipText = () => screen.getByTestId('task-usage-trigger').textContent;
    expect(chipText()).toBe('Gemini 80%');

    failing = true;
    await tick(30 * 60_100);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await tick(0);
    expect(getPluginEngineUsage).toHaveBeenCalledTimes(2);
    expect(chipText()).toContain('Gemini 80%');
    expect(chipText()).toContain('Updated ');
  });

  it('keeps the retained snapshot in a new renderer while the local quota worker fails', async () => {
    const updatedAt = Date.now();
    const snapshot = { updatedAt, windows: [{ label: 'Gemini', remainingPercent: 66 }] };
    let failing = false;
    const { getPluginEngineUsage, renderChip } = await setupChip(async () => (failing ? PLUGIN_USAGE_WORKER_FAILURE : snapshot));
    renderChip();
    await tick(0);
    expect(screen.getByTestId('task-usage-trigger').textContent).toBe('Gemini 66%');

    cleanup();
    setDataOwnerGeneration(`plugin-chip-local-failure-${owner}-cold`);
    failing = true;
    await tick(30 * 60_100);
    renderChip();
    await tick(0);
    expect(getPluginEngineUsage).toHaveBeenCalledTimes(2);
    const chipText = screen.getByTestId('task-usage-trigger').textContent;
    expect(chipText).toContain('Gemini 66%');
    expect(chipText).toContain('Updated ');
  });
});
