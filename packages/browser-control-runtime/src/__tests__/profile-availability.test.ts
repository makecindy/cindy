import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveBrowserConfig, resolveProfile } from '../_generated/extension/src/browser/config.js';
import { createProfileAvailability } from '../_generated/extension/src/browser/server-context.availability.js';
import type { ProfileRuntimeState } from '../_generated/extension/src/browser/server-context.types.js';
import type { RunningChrome } from '../_generated/extension/src/browser/chrome.js';

const chrome = vi.hoisted(() => ({
  isChromeReachable: vi.fn<() => Promise<boolean>>(),
  isChromeCdpReady: vi.fn<() => Promise<boolean>>(),
  launchOpenClawChrome: vi.fn<() => Promise<RunningChrome>>(),
  stopOpenClawChrome: vi.fn<(_running: RunningChrome) => Promise<void>>(),
  diagnoseChromeCdp: vi.fn(),
  formatChromeCdpDiagnostic: () => 'connection failed',
}));
vi.mock('../_generated/extension/src/browser/chrome.js', () => chrome);

function browser(pid: number): RunningChrome {
  return {
    pid, proc: new EventEmitter() as ChildProcess, cdpPort: 18800,
    userDataDir: 'managed', exe: { kind: 'chrome', path: 'chrome' }, startedAt: 0,
  };
}

function fixture() {
  const resolved = resolveBrowserConfig({
    defaultProfile: 'Cindy', profiles: { Cindy: { cdpPort: 18800, color: '#00D9C5' } },
  });
  const profile = resolveProfile(resolved, 'Cindy')!;
  const original = browser(101);
  const replacement = browser(102);
  const entry: ProfileRuntimeState = { profile, running: original };
  const state = { resolved, port: 0, profiles: new Map([[profile.name, entry]]) };
  chrome.launchOpenClawChrome.mockResolvedValue(replacement);
  const ops = createProfileAvailability({
    opts: { getState: () => state }, profile, state: () => state, getProfileState: () => entry,
    setProfileRunning: running => { entry.running = running; },
  });
  return { ...ops, original, replacement, entry };
}

describe('managed Chrome recovery', () => {
  beforeEach(() => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    chrome.isChromeReachable.mockResolvedValue(true);
    chrome.isChromeCdpReady.mockResolvedValue(false);
    chrome.stopOpenClawChrome.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it.each(['http', 'websocket'])('keeps one browser across a transient %s failure and concurrent requests', async failure => {
    const { ensureBrowserAvailable, original, entry } = fixture();
    if (failure === 'http') chrome.isChromeReachable.mockResolvedValueOnce(false);
    else chrome.isChromeCdpReady.mockResolvedValueOnce(false);
    chrome.isChromeCdpReady.mockResolvedValue(true);
    await Promise.all([ensureBrowserAvailable(), ensureBrowserAvailable()]);
    expect(entry.running).toBe(original);
    expect(chrome.isChromeReachable).toHaveBeenCalledTimes(1);
    expect(chrome.stopOpenClawChrome).not.toHaveBeenCalled();
    expect(chrome.launchOpenClawChrome).not.toHaveBeenCalled();
  });

  it('restarts only once after persistent failures and then reuses the replacement', async () => {
    const { ensureBrowserAvailable, original, replacement, entry } = fixture();
    chrome.isChromeCdpReady.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    await Promise.all([ensureBrowserAvailable(), ensureBrowserAvailable()]);
    await ensureBrowserAvailable();
    expect(chrome.stopOpenClawChrome).toHaveBeenCalledExactlyOnceWith(original);
    expect(chrome.launchOpenClawChrome).toHaveBeenCalledTimes(1);
    expect(entry.running).toBe(replacement);
  });

  it('leaves a successor untouched when the current browser changes during a probe', async () => {
    const { ensureBrowserAvailable, entry } = fixture();
    const successor = browser(103);
    chrome.isChromeCdpReady.mockImplementationOnce(async () => {
      entry.running = successor;
      return false;
    });
    await expect(ensureBrowserAvailable()).rejects.toThrow('changed during recovery');
    expect(entry.running).toBe(successor);
    expect(chrome.stopOpenClawChrome).not.toHaveBeenCalled();
    expect(chrome.launchOpenClawChrome).not.toHaveBeenCalled();
  });

  it('retires only its own launch if a successor takes over during startup', async () => {
    const { ensureBrowserAvailable, entry, original, replacement } = fixture();
    const successor = browser(103);
    chrome.launchOpenClawChrome.mockImplementationOnce(async () => {
      entry.running = successor;
      return replacement;
    });
    await expect(ensureBrowserAvailable()).rejects.toThrow('changed during recovery');
    expect(chrome.stopOpenClawChrome.mock.calls.map(([proc]) => proc)).toEqual([original, replacement]);
    expect(entry.running).toBe(successor);
    expect(entry.managedLaunchFailure).toBeUndefined();
  });

  it.each(['unreachable', 'diagnostic error'])('stops an unusable replacement after restart (%s)', async failure => {
    const { ensureBrowserAvailable, original, replacement, entry } = fixture();
    if (failure === 'diagnostic error') chrome.diagnoseChromeCdp.mockRejectedValueOnce(new Error(failure));
    await expect(ensureBrowserAvailable()).rejects.toThrow(
      failure === 'diagnostic error' ? failure : 'not reachable after restart',
    );
    expect(chrome.stopOpenClawChrome.mock.calls.map(([proc]) => proc)).toEqual([original, replacement]);
    expect(entry.running).toBeNull();
    expect(entry.managedLaunchFailure?.consecutiveFailures).toBe(1);
  });
});
