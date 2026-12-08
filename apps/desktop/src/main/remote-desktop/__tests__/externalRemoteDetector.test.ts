import { describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_REMOTE_CONFIRM_SAMPLES,
  EXTERNAL_REMOTE_SETTLE_MS,
  ExternalRemoteSessionWatcher,
  appleScreenSharingProbe,
  detectExternalRemoteSessions,
  hasAppleScreenSharingProcess,
  hasEstablishedLocalTcpPort,
  hasRustDeskConnectionManager,
  parseNetstatTcpOutput,
  parsePsArgsOutput,
  probeMacExternalRemoteSessions,
  rustDeskProbe,
  type ExternalRemoteProviderProbe,
  type ExternalRemoteWatcherDeps,
} from '../externalRemoteDetector';
import type { ExternalRemoteProviderId } from '../../../shared/awayGuard';

describe('externalRemoteDetector parsers and probes', () => {
  it('parses macOS netstat TCP output without matching outbound connections to port 5900', () => {
    const stdout = [
      'Active Internet connections (including servers)',
      'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
      'tcp4       0      0  *.5900                 *.*                    LISTEN',
      'tcp6       0      0  *.5900                 *.*                    LISTEN',
      'tcp4       0      0  192.168.1.10.54321     192.168.1.20.5900      ESTABLISHED',
      'tcp4       0      0  192.168.1.10.5900      192.168.1.30.60122     TIME_WAIT',
      'tcp6       0      0  fe80::1%en0.5900       fe80::2%en0.51234      ESTABLISHED',
    ].join('\n');

    const entries = parseNetstatTcpOutput(stdout);
    expect(entries).toEqual([
      { proto: 'tcp4', localPort: 5900, state: 'LISTEN' },
      { proto: 'tcp6', localPort: 5900, state: 'LISTEN' },
      { proto: 'tcp4', localPort: 54321, state: 'ESTABLISHED' },
      { proto: 'tcp4', localPort: 5900, state: 'TIME_WAIT' },
      { proto: 'tcp6', localPort: 5900, state: 'ESTABLISHED' },
    ]);
    expect(hasEstablishedLocalTcpPort(entries, 5900)).toBe(true);
    expect(
      hasEstablishedLocalTcpPort(
        parseNetstatTcpOutput(
          [
            'tcp4 0 0 *.5900 *.* LISTEN',
            'tcp4 0 0 192.168.1.10.54321 192.168.1.20.5900 ESTABLISHED',
          ].join('\n'),
        ),
        5900,
      ),
    ).toBe(false);
  });

  it('detects Apple Screen Sharing and ARD only when both session process and local port 5900 are established', () => {
    const established5900 = parseNetstatTcpOutput(
      'tcp4 0 0 192.168.1.10.5900 192.168.1.30.60122 ESTABLISHED',
    );
    const listenOnly5900 = parseNetstatTcpOutput('tcp4 0 0 *.5900 *.* LISTEN');

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          '/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd',
        ],
        tcpConnections: established5900,
      }),
    ).toBe(true);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          '/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent',
        ],
        tcpConnections: established5900,
      }),
    ).toBe(true);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          '/System/Library/CoreServices/RemoteManagement/AppleVNCServer.bundle/Contents/MacOS/AppleVNCServer',
        ],
        tcpConnections: established5900,
      }),
    ).toBe(true);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          '/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd',
        ],
        tcpConnections: listenOnly5900,
      }),
    ).toBe(false);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          '/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/MacOS/ARDAgent',
          '/System/Library/CoreServices/RemoteManagement/ScreenSharingLiveActivityAgent.app/Contents/MacOS/ScreenSharingLiveActivityAgent',
          '/usr/bin/ssh -L 5900:127.0.0.1:5900 host',
          '/usr/bin/grep screensharingd',
        ],
        tcpConnections: established5900,
      }),
    ).toBe(false);

    expect(
      hasAppleScreenSharingProcess([
        '/usr/bin/grep screensharingd',
        '/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/MacOS/ARDAgent',
      ]),
    ).toBe(false);
  });

  it('detects RustDesk incoming connection manager without matching idle server or local windows', () => {
    expect(
      rustDeskProbe.detect({
        processes: ['/Applications/RustDesk.app/Contents/MacOS/RustDesk --cm'],
        tcpConnections: [],
      }),
    ).toBe(true);

    expect(
      hasRustDeskConnectionManager([
        '/Users/test user/Applications/RustDesk.app/Contents/MacOS/RustDesk --cm --extra',
      ]),
    ).toBe(true);

    expect(
      rustDeskProbe.detect({
        processes: [
          '/Applications/RustDesk.app/Contents/MacOS/service',
          '/Applications/RustDesk.app/Contents/MacOS/RustDesk --server',
          '/Applications/RustDesk.app/Contents/MacOS/RustDesk --tray',
          '/Applications/RustDesk.app/Contents/MacOS/RustDesk',
          '/Applications/RustDesk.app/Contents/MacOS/RustDesk --connect 123456',
          '/usr/bin/grep RustDesk --cm',
        ],
        tcpConnections: [],
      }),
    ).toBe(false);
  });

  it('supports probing macOS commands with injected runner and custom extensible probes', async () => {
    const runCommand = vi.fn(async (file: string) => {
      if (file === '/bin/ps') {
        return [
          '/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd',
          '/Applications/RustDesk.app/Contents/MacOS/RustDesk --cm',
        ].join('\n');
      }
      return 'tcp4 0 0 10.0.0.2.5900 10.0.0.9.55555 ESTABLISHED\n';
    });

    await expect(probeMacExternalRemoteSessions(runCommand)).resolves.toEqual([
      'apple-screen-sharing',
      'rustdesk',
    ]);
    expect(runCommand).toHaveBeenCalledWith('/bin/ps', ['-axo', 'args=']);
    expect(runCommand).toHaveBeenCalledWith('/usr/sbin/netstat', ['-an', '-p', 'tcp']);

    const customProbe: ExternalRemoteProviderProbe = {
      id: 'rustdesk',
      detect: (ctx) => ctx.processes.includes('custom-marker'),
    };
    expect(
      detectExternalRemoteSessions(
        { processes: parsePsArgsOutput('  custom-marker \n\n'), tcpConnections: [] },
        [customProbe],
      ),
    ).toEqual(['rustdesk']);
  });
});

describe('ExternalRemoteSessionWatcher', () => {
  function setup(overrides: Partial<ExternalRemoteWatcherDeps> = {}) {
    const state = {
      now: 10_000,
      enabled: true,
      locked: false,
      cindyRemote: false,
      sinceOwner: Number.POSITIVE_INFINITY as number | null,
      providers: [] as ExternalRemoteProviderId[],
      probeError: null as Error | null,
      coverError: null as Error | null,
    };
    const probe = vi.fn(async () => {
      if (state.probeError) throw state.probeError;
      return [...state.providers];
    });
    const cover = vi.fn(async () => {
      if (state.coverError) throw state.coverError;
    });
    const onCoverFailure = vi.fn();
    const logs: string[] = [];
    const watcher = new ExternalRemoteSessionWatcher({
      enabled: () => state.enabled,
      screenLocked: () => state.locked,
      cindyRemoteActive: () => state.cindyRemote,
      msSinceOwnerInput: () => state.sinceOwner,
      probe,
      cover,
      onCoverFailure,
      now: () => state.now,
      log: (event) => logs.push(event),
      ...overrides,
    });
    const step = async (ms = 2_000) => {
      state.now += ms;
      await watcher.tick();
    };
    const confirmActive = async (providers: ExternalRemoteProviderId[] = ['apple-screen-sharing']) => {
      state.providers = providers;
      for (let i = 0; i < EXTERNAL_REMOTE_CONFIRM_SAMPLES; i++) await step();
    };
    return { state, watcher, probe, cover, onCoverFailure, logs, step, confirmActive };
  }

  it('never probes or triggers while disabled or during normal idle local usage', async () => {
    const { state, probe, cover, step } = setup();
    state.enabled = false;
    await step();
    await step();
    expect(probe).not.toHaveBeenCalled();

    state.enabled = true;
    await step();
    await step();
    await step(10_000);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(cover).not.toHaveBeenCalled();
  });

  it('ignores transient single-sample connections below confirmation threshold', async () => {
    const { state, cover, step } = setup();
    state.providers = ['apple-screen-sharing'];
    await step();
    state.providers = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS + 1_000);
    expect(cover).not.toHaveBeenCalled();
  });

  it('triggers cover once on confirmed active -> disconnected edge after settle delay', async () => {
    const { state, watcher, cover, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing']);
    expect(watcher.activeProviders).toEqual(['apple-screen-sharing']);

    state.providers = [];
    await step(2_000);
    expect(cover).not.toHaveBeenCalled();

    state.sinceOwner = EXTERNAL_REMOTE_SETTLE_MS;
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).toHaveBeenCalledTimes(1);

    await step(EXTERNAL_REMOTE_SETTLE_MS + 2_000);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('skips cover on local input within the first second after disconnect or idle drop, while covering after pre-disconnect remote input', async () => {
    const firstSecondCase = setup();
    await firstSecondCase.confirmActive(['apple-screen-sharing']);
    firstSecondCase.state.providers = [];
    firstSecondCase.state.sinceOwner = 0;
    await firstSecondCase.step(2_000);
    firstSecondCase.state.sinceOwner = 1_000;
    await firstSecondCase.step(2_000);
    firstSecondCase.state.sinceOwner = 3_000;
    await firstSecondCase.step(2_000);
    expect(firstSecondCase.cover).not.toHaveBeenCalled();

    const singleSettleClickCase = setup();
    await singleSettleClickCase.confirmActive(['apple-screen-sharing']);
    singleSettleClickCase.state.providers = [];
    singleSettleClickCase.state.sinceOwner = 0;
    await singleSettleClickCase.step(2_000);
    singleSettleClickCase.state.sinceOwner = 2_000;
    await singleSettleClickCase.step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(singleSettleClickCase.cover).not.toHaveBeenCalled();

    const jitterClickCase = setup();
    await jitterClickCase.confirmActive(['apple-screen-sharing']);
    jitterClickCase.state.providers = [];
    jitterClickCase.state.sinceOwner = 0;
    await jitterClickCase.step(2_000);
    jitterClickCase.state.sinceOwner = 1_000;
    await jitterClickCase.step(1_970);
    jitterClickCase.state.sinceOwner = 3_000;
    await jitterClickCase.step(1_990);
    expect(jitterClickCase.cover).not.toHaveBeenCalled();

    const jitterPreDisconnectCase = setup();
    await jitterPreDisconnectCase.confirmActive(['apple-screen-sharing']);
    jitterPreDisconnectCase.state.providers = [];
    jitterPreDisconnectCase.state.sinceOwner = 1_000;
    await jitterPreDisconnectCase.step(2_000);
    jitterPreDisconnectCase.state.sinceOwner = 2_000;
    await jitterPreDisconnectCase.step(1_970);
    jitterPreDisconnectCase.state.sinceOwner = 4_000;
    await jitterPreDisconnectCase.step(1_990);
    expect(jitterPreDisconnectCase.cover).toHaveBeenCalledTimes(1);

    const idleDropCase = setup();
    await idleDropCase.confirmActive(['rustdesk']);
    idleDropCase.state.providers = [];
    idleDropCase.state.sinceOwner = 8_000;
    await idleDropCase.step(2_000);
    idleDropCase.state.sinceOwner = 4_000;
    await idleDropCase.step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(idleDropCase.cover).not.toHaveBeenCalled();

    const preDisconnectRemoteInputCase = setup();
    await preDisconnectRemoteInputCase.confirmActive(['rustdesk']);
    preDisconnectRemoteInputCase.state.providers = [];
    preDisconnectRemoteInputCase.state.sinceOwner = 0;
    await preDisconnectRemoteInputCase.step(2_000);
    preDisconnectRemoteInputCase.state.sinceOwner = 2_000;
    await preDisconnectRemoteInputCase.step(2_000);
    preDisconnectRemoteInputCase.state.sinceOwner = 4_000;
    await preDisconnectRemoteInputCase.step(2_000);
    expect(preDisconnectRemoteInputCase.cover).toHaveBeenCalledTimes(1);
  });

  it('still covers when owner idle time cannot be read (null)', async () => {
    const { state, cover, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing']);
    state.providers = [];
    state.sinceOwner = null;
    await step(2_000);
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('cancels pending disconnect on quick reconnect and covers after the subsequent real disconnect', async () => {
    const { state, cover, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing']);

    state.providers = [];
    await step(1_000);
    state.providers = ['apple-screen-sharing'];
    await step(1_000);
    expect(cover).not.toHaveBeenCalled();

    state.providers = [];
    await step(1_000);
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('does not cover when system is locked, locks during settle, or Cindy remote desktop is active', async () => {
    const lockedCase = setup();
    await lockedCase.confirmActive();
    lockedCase.state.locked = true;
    lockedCase.state.providers = [];
    await lockedCase.step();
    await lockedCase.step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(lockedCase.cover).not.toHaveBeenCalled();

    const lockDuringSettle = setup();
    await lockDuringSettle.confirmActive();
    lockDuringSettle.state.providers = [];
    await lockDuringSettle.step();
    lockDuringSettle.watcher.screenLockedNow();
    await lockDuringSettle.step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(lockDuringSettle.cover).not.toHaveBeenCalled();

    const lockThenQuickUnlock = setup();
    await lockThenQuickUnlock.confirmActive(['apple-screen-sharing']);
    lockThenQuickUnlock.watcher.screenLockedNow();
    expect(lockThenQuickUnlock.watcher.activeProviders).toEqual([]);
    lockThenQuickUnlock.state.providers = [];
    await lockThenQuickUnlock.step(2_000);
    await lockThenQuickUnlock.step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(lockThenQuickUnlock.cover).not.toHaveBeenCalled();

    let resolveInFlightProbe!: (providers: ExternalRemoteProviderId[]) => void;
    const staleProbeOnLock = setup({
      probe: () =>
        new Promise((resolve) => {
          resolveInFlightProbe = resolve;
        }),
      confirmSamples: 1,
    });
    const inFlight = staleProbeOnLock.watcher.tick();
    staleProbeOnLock.watcher.screenLockedNow();
    resolveInFlightProbe(['apple-screen-sharing']);
    await inFlight;
    expect(staleProbeOnLock.watcher.activeProviders).toEqual([]);

    const cindyActiveCase = setup();
    await cindyActiveCase.confirmActive();
    cindyActiveCase.state.cindyRemote = true;
    cindyActiveCase.state.providers = [];
    await cindyActiveCase.step();
    await cindyActiveCase.step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cindyActiveCase.cover).not.toHaveBeenCalled();
  });

  it('waits until all external remote providers disconnect before covering', async () => {
    const { state, cover, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing', 'rustdesk']);

    state.providers = ['rustdesk'];
    await step(EXTERNAL_REMOTE_SETTLE_MS + 2_000);
    expect(cover).not.toHaveBeenCalled();

    state.providers = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('never treats probe errors as a disconnect and forwards cover failures cleanly', async () => {
    const { state, cover, onCoverFailure, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing']);

    state.probeError = new Error('netstat timeout');
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS + 2_000);
    expect(cover).not.toHaveBeenCalled();

    state.probeError = null;
    state.providers = [];
    state.coverError = new Error('DESKTOP_ACCESSIBILITY_REQUIRED');
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).toHaveBeenCalledTimes(1);
    expect(onCoverFailure).toHaveBeenCalledTimes(1);
    expect((onCoverFailure.mock.calls[0]?.[0] as Error).message).toBe(
      'DESKTOP_ACCESSIBILITY_REQUIRED',
    );
  });

  it('clears pending disconnect if disabled before settle expires', async () => {
    const { state, cover, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing']);
    state.providers = [];
    await step();
    state.enabled = false;
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    state.enabled = true;
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).not.toHaveBeenCalled();
  });
});
