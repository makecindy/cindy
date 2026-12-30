import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNativeOtaRequestCoordinator, type NativeOtaBridge } from './nativeOtaRequestCoordinator';
import type { OtaCheckResult, OtaFetchResult, OtaRequestClient } from './otaRequestCoordinator';
import { runStartupOtaUpdate, type StartupOtaDeps, type StartupOtaOutcome } from './startupOtaUpdate';

function harness() {
  const events: string[] = [];
  const bridge: NativeOtaBridge = {
    cindySelfHostOtaCapabilities: vi.fn(() => ({ version: 1, runtimeVersion: 'native-r1',
      updateUrl: 'https://native.example.invalid/manifest', available: true })),
    cindyBeginSelfHostOtaRequest: vi.fn((channel) => { events.push('begin:' + channel); return 'token'; }),
    cindyFinishSelfHostOtaRequest: vi.fn(() => { events.push('finish'); }),
  };
  const client = {
    checkForUpdateAsync: vi.fn(async (): Promise<OtaCheckResult> => ({ isAvailable: true, manifest: { id: 'u2' } })),
    fetchUpdateAsync: vi.fn(async (): Promise<OtaFetchResult> => ({ isNew: true, manifest: { id: 'u2' } })),
    reloadAsync: vi.fn(async () => { events.push('reload'); }),
  };
  return { events, bridge, client, coordinator: createNativeOtaRequestCoordinator(bridge, client) };
}
const options = { channel: 'beta' as const, currentUpdateId: 'u1', runtimeVersion: 'native-r1' };

function startupDeps(client: OtaRequestClient): StartupOtaDeps {
  return {
    enabled: true,
    configureUpdateUrl: () => undefined,
    checkForUpdateAsync: client.checkForUpdateAsync,
    fetchUpdateAsync: client.fetchUpdateAsync,
    reloadAsync: client.reloadAsync,
    isEmergencyLaunch: () => false,
    currentUpdateId: () => 'u1',
    isReloadBlocked: async () => false,
    recordReload: async () => undefined,
  };
}
afterEach(() => vi.useRealTimers());

describe('native self-host OTA scheduling', () => {
  it('uses the native contract and closes its request before destroying the JS runtime', async () => {
    const h = harness();
    await h.coordinator.run(options, async (client) => {
      await client.checkForUpdateAsync();
      await client.fetchUpdateAsync();
      await client.reloadAsync();
    });
    expect(h.events).toEqual(['begin:beta', 'finish', 'reload']);
  });

  it.each([
    { version: 2 }, { available: false }, { runtimeVersion: 'other-runtime' }, { updateUrl: '' },
  ])('fails closed for a mismatched native contract: %j', async (override) => {
    const h = harness();
    const capability = h.bridge.cindySelfHostOtaCapabilities();
    vi.mocked(h.bridge.cindySelfHostOtaCapabilities).mockReturnValue({ ...capability, ...override });
    await expect(h.coordinator.run(options, (client) => client.checkForUpdateAsync()))
      .rejects.toThrow('native-ota-contract-unavailable');
    expect(h.bridge.cindyBeginSelfHostOtaRequest).not.toHaveBeenCalled();
    expect(h.client.checkForUpdateAsync).not.toHaveBeenCalled();
  });

  it('restores after no update or an operation failure', async () => {
    const h = harness();
    await h.coordinator.run(options, async () => false);
    await expect(h.coordinator.run(options, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    await h.coordinator.run(options, async () => undefined);
    expect(h.events).toEqual(['begin:beta', 'finish', 'begin:beta', 'finish', 'begin:beta', 'finish']);
  });

  it('keeps the queue locked until a timed-out native download really settles', async () => {
    vi.useFakeTimers();
    const h = harness();
    let resolveDownload!: (value: { isNew: boolean; manifest: { id: string } }) => void;
    h.client.fetchUpdateAsync.mockImplementationOnce(() => new Promise((resolve) => { resolveDownload = resolve; }));
    const first = h.coordinator.run({ ...options, fetchTimeoutMs: 5 }, (client) => client.fetchUpdateAsync());
    const rejected = expect(first).rejects.toThrow('ota-request-timeout');
    await vi.advanceTimersByTimeAsync(5);
    await rejected;
    const second = h.coordinator.run({ ...options, channel: 'canary' }, async () => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.events).toEqual(['begin:beta']);
    resolveDownload({ isNew: true, manifest: { id: 'u2' } });
    expect(await second).toBe(true);
    expect(h.events).toEqual(['begin:beta', 'finish', 'begin:canary', 'finish']);
  });

  it('does not reload the currently running update even when native reports it as new', async () => {
    const h = harness();
    h.client.checkForUpdateAsync.mockResolvedValue({ isAvailable: true, manifest: { id: 'U1' } });
    h.client.fetchUpdateAsync.mockResolvedValue({ isNew: true, manifest: { id: 'U1' } });
    await h.coordinator.run(options, async (client) => {
      expect((await client.checkForUpdateAsync()).isAvailable).toBe(false);
      expect((await client.fetchUpdateAsync()).isNew).toBe(false);
    });
    expect(h.client.reloadAsync).not.toHaveBeenCalled();
  });

  it('does not hide native restoration failures on a normally completed request', async () => {
    const h = harness();
    vi.mocked(h.bridge.cindyFinishSelfHostOtaRequest).mockImplementation(() => { throw new Error('disk-full'); });
    await expect(h.coordinator.run(options, async () => true)).rejects.toThrow('disk-full');
  });

  it('returns startup check timeout at 2.5s while keeping queued requests behind the 40s native check', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.checkForUpdateAsync.mockImplementationOnce(
      () => new Promise((resolve) => {
        setTimeout(() => resolve({ isAvailable: true, manifest: { id: 'u2' } }), 40_000);
      }),
    );

    let outcome: StartupOtaOutcome | null = null;
    const first = h.coordinator
      .run(options, (client) => runStartupOtaUpdate(startupDeps(client)))
      .then((value) => { outcome = value; return value; });

    await vi.advanceTimersByTimeAsync(2_500);
    expect(outcome).toBe('error');
    expect(await first).toBe('error');
    expect(h.events).toEqual(['begin:beta']);

    const queued = h.coordinator.run({ ...options, channel: 'canary' }, async () => 'done');
    await vi.advanceTimersByTimeAsync(37_499);
    expect(h.events).toEqual(['begin:beta']);

    await vi.advanceTimersByTimeAsync(1);
    expect(await queued).toBe('done');
    expect(h.events).toEqual(['begin:beta', 'finish', 'begin:canary', 'finish']);
  });

  it('returns startup fetch timeout at 8.5s while keeping queued requests behind the 90s native fetch', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.checkForUpdateAsync.mockImplementationOnce(
      () => new Promise((resolve) => {
        setTimeout(() => resolve({ isAvailable: true, manifest: { id: 'u2' } }), 500);
      }),
    );
    h.client.fetchUpdateAsync.mockImplementationOnce(
      () => new Promise((resolve) => {
        setTimeout(() => resolve({ isNew: true, manifest: { id: 'u2' } }), 90_000);
      }),
    );

    let outcome: StartupOtaOutcome | null = null;
    const first = h.coordinator
      .run(options, (client) => runStartupOtaUpdate(startupDeps(client)))
      .then((value) => { outcome = value; return value; });

    await vi.advanceTimersByTimeAsync(8_500);
    expect(outcome).toBe('error');
    expect(await first).toBe('error');
    expect(h.events).toEqual(['begin:beta']);

    const queued = h.coordinator.run({ ...options, channel: 'canary' }, async () => 'done');
    await vi.advanceTimersByTimeAsync(81_999);
    expect(h.events).toEqual(['begin:beta']);

    await vi.advanceTimersByTimeAsync(1);
    expect(await queued).toBe('done');
    expect(h.events).toEqual(['begin:beta', 'finish', 'begin:canary', 'finish']);
  });

  it('completes normally and surfaces native finish failures once tracked requests settle', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.checkForUpdateAsync.mockImplementationOnce(
      () => new Promise((resolve) => {
        setTimeout(() => resolve({ isAvailable: false }), 500);
      }),
    );

    const fast = h.coordinator.run(options, (client) => runStartupOtaUpdate(startupDeps(client)));
    await vi.advanceTimersByTimeAsync(500);
    expect(await fast).toBe('up-to-date');
    expect(h.events).toEqual(['begin:beta', 'finish']);

    h.client.checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: false });
    vi.mocked(h.bridge.cindyFinishSelfHostOtaRequest).mockImplementationOnce(() => {
      throw new Error('disk-full');
    });
    await expect(
      h.coordinator.run(options, (client) => runStartupOtaUpdate(startupDeps(client))),
    ).rejects.toThrow('disk-full');
  });
});
