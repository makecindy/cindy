import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getBrowserControlState } from '../_generated/extension/src/browser-control-state.js';
import {
  isChromeCdpReady,
  isChromeReachable,
} from '../_generated/extension/src/browser/chrome.js';
import { startBrowserControlServiceFromConfig } from '../_generated/extension/src/browser/control-service.js';
import { resolveProfile } from '../_generated/extension/src/browser/config.js';
import { createBrowserControlRuntime } from '../runtime.js';
import type { BrowserControlRequest } from '../types.js';
import { setBrowserRuntimeConfig } from '../shim/runtime-config-snapshot.js';

vi.mock('../_generated/extension/src/browser/chrome.js', async (original) => ({
  ...await original<typeof import('../_generated/extension/src/browser/chrome.js')>(),
  isChromeCdpReady: vi.fn(async () => true),
  isChromeReachable: vi.fn(async () => true),
}));

const profileName = 'IsolatedChrome';
const port = 41231;

async function registerHandoff() {
  const runtime = createBrowserControlRuntime({
    config: { browser: {
      enabled: true,
      defaultProfile: profileName,
      profiles: { [profileName]: { cdpPort: port, color: '#ff6600' } },
    } },
  });
  const state = await startBrowserControlServiceFromConfig();
  const profile = state && resolveProfile(state.resolved, profileName);
  if (!state || !profile) throw new Error('isolated profile is missing');

  const verify = vi.fn(async () => false);
  const close = vi.fn(async () => false);
  const windowsHandoff = { listener: { pid: 6321, createdAt: 1 }, verify, close };
  state.profiles.set(profile.name, {
    profile,
    running: {
      pid: windowsHandoff.listener.pid,
      exe: { kind: 'chrome', path: '/isolated/chrome.exe' },
      userDataDir: '/isolated/profile',
      cdpPort: port,
      startedAt: 1,
      proc: { exitCode: 0, signalCode: null } as ChildProcess,
      windowsHandoff,
    },
  });
  return { runtime, verify, close };
}

afterEach(() => {
  getBrowserControlState()?.profiles.clear();
  vi.clearAllMocks();
});

describe('Windows Chrome handoff ownership', () => {
  it.each<BrowserControlRequest>([
    { action: 'tabs' },
    { action: 'focus', targetId: 'fixture-tab' },
    { action: 'close', targetId: 'fixture-tab' },
    { action: 'open', url: 'about:blank' },
    { action: 'status' },
    { action: 'doctor' },
    { action: 'profiles' },
    { action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'Cindy.begin' } },
    { action: 'recipeCommand', targetId: 'fixture-tab', recipeCommand: { method: 'DOM.getDocument' } },
  ])('rejects $action before CDP access when the registered owner cannot be verified', async (request) => {
    const { runtime, verify, close } = await registerHandoff();

    await expect(runtime.call(request)).resolves.toMatchObject({
      ok: false, status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(verify).toHaveBeenCalledOnce();
    expect(isChromeCdpReady).not.toHaveBeenCalled();
    expect(isChromeReachable).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('keeps the handoff revoked even after ownership observations return', async () => {
    const { runtime, verify, close } = await registerHandoff();
    await expect(runtime.call({ action: 'status' })).resolves.toMatchObject({ ok: false, status: 409 });

    verify.mockResolvedValue(true);
    await expect(runtime.call({ action: 'start' })).resolves.toMatchObject({ ok: false, status: 409 });
    expect(verify).toHaveBeenCalledOnce();
    expect(isChromeCdpReady).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('revokes the old listener when the configured profile moves to another CDP endpoint', async () => {
    const { runtime, verify } = await registerHandoff();
    verify.mockResolvedValue(true);
    setBrowserRuntimeConfig({ browser: {
      enabled: true,
      defaultProfile: profileName,
      profiles: { [profileName]: { cdpPort: port + 1, color: '#ff6600' } },
    } });

    await expect(runtime.call({ action: 'tabs' })).resolves.toMatchObject({ ok: false, status: 409 });
    expect(verify).not.toHaveBeenCalled();
    expect(isChromeCdpReady).not.toHaveBeenCalled();
  });
});
