import { describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_REMOTE_CONFIRM_SAMPLES,
  EXTERNAL_REMOTE_SETTLE_MS,
  ExternalRemoteSessionWatcher,
  appleScreenSharingProbe,
  detectExternalRemoteSessions,
  hasAppleScreenSharingProcess,
  hasRustDeskConnectionManager,
  parsePsProcesses,
  probeMacExternalRemoteSessions,
  rustDeskProbe,
  type ExternalRemoteProcess,
  type ExternalRemoteProviderProbe,
  type ExternalRemoteWatcherDeps,
} from '../externalRemoteDetector';
import type { ExternalRemoteProviderId } from '../../../shared/awayGuard';

describe('externalRemoteDetector parsers and probes', () => {
  const idle = { apple: false, appleActive: false, uu: false, yosei: false };
  const active = { ...idle, apple: true, appleActive: true };
  const connected = 'pid 91(screensharingd): [0x01] 00:00:05 PreventSystemSleep named: "Remote user is connected"';
  const user = 'pid 91(screensharingd): [0x02] 00:00:04 UserIsActive named: "Remote user active"';
  const uu = 'pid 21(UURemoteServer): [0x03] 00:00:05 PreventUserIdleDisplaySleep named: "UURemote Disable Display Sleep"';
  const yosei = 'pid 42(Yosei): [0x04] 00:00:04 PreventUserIdleDisplaySleep named: "Yosei: a device is showing this display"';
  const reachable = 'pid 42(Yosei): [0x05] 12:00:00 PreventUserIdleSystemSleep named: "Yosei: keeping this Mac reachable"';
  const snapshot = (...rows: string[]) => [
    'Assertion status system-wide:',
    'PreventSystemSleep ' + Number(rows.includes(connected)),
    'PreventUserIdleDisplaySleep ' + Number(rows.includes(uu) || rows.includes(yosei)),
    'Listed by owning process:', ...rows, 'No kernel assertions.',
  ].join('\n');
  const proc = (executable: string, args = ''): ExternalRemoteProcess => ({ executable, args });
  const psTables = (entries: readonly ExternalRemoteProcess[]) => ({
    comm: entries.map(({ executable }, index) => `${index + 100} ${executable}`).join('\n'),
    args: entries
      .map(({ executable, args }, index) => `${index + 100} ${args ? `${executable} ${args}` : executable}`)
      .join('\n'),
  });
  const runner = (
    out: string,
    entries: readonly ExternalRemoteProcess[] | { comm: string; args: string } = [proc('screensharingd')],
  ) => {
    const tables = 'comm' in entries ? entries : psTables(entries);
    return async (file: string, args: readonly string[]) => {
      if (file !== '/bin/ps') return out;
      return args[1] === 'pid=,comm=' ? tables.comm : tables.args;
    };
  };

  it('never infers a session from an outbound connection or a listening daemon', async () => {
    await expect(
      probeMacExternalRemoteSessions(runner(snapshot(), [proc('screensharingd'), proc('Screen Sharing')])),
    ).resolves.toEqual([]);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(user)))).resolves.toEqual([]);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(connected)))).resolves.toBe('apple-pending');
    await expect(probeMacExternalRemoteSessions(runner(snapshot(connected, user), [proc('ARDAgent')]))).rejects.toThrow('Unconfirmed');
  });

  it('never confuses shell argument text with RustDesk or Apple screen sharing executables', async () => {
    await expect(
      probeMacExternalRemoteSessions(
        runner(snapshot(), [
          proc('/bin/bash', '-c sleep 10; echo /Applications/RustDesk.app/Contents/MacOS/RustDesk --cm'),
          proc('/bin/bash', '-c echo /Applications/RustDesk.app/Contents/MacOS/rustdesk --cm'),
        ]),
      ),
    ).resolves.toEqual([]);
    await expect(
      probeMacExternalRemoteSessions(
        runner(snapshot(connected, user), [
          proc(
            '/bin/bash',
            '-c echo /System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd',
          ),
        ]),
      ),
    ).rejects.toThrow('Unconfirmed');
    expect(
      parsePsProcesses(
        '101 /Applications/RustDesk.app/Contents/MacOS/RustDesk',
        '101 /bin/other --cm',
      ),
    ).toEqual([proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk', '')]);
  });

  it('recognizes standalone UU, combined remote sessions and the last remaining provider', async () => {
    await expect(probeMacExternalRemoteSessions(runner(snapshot(uu)))).resolves.toEqual(['uu-remote']);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(uu, connected, user)))).resolves.toEqual(['apple-screen-sharing', 'uu-remote']);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(connected, user)))).resolves.toEqual(['apple-screen-sharing']);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(uu, connected)))).resolves.toEqual(['uu-remote']);
  });

  it('detects Yosei alongside other incoming tools without treating the resident app as a viewer', async () => {
    const yoseiProc = proc('/Applications/Yosei.app/Contents/MacOS/Yosei');
    await expect(probeMacExternalRemoteSessions(runner(snapshot(reachable), [yoseiProc]))).resolves.toEqual([]);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(reachable, yosei), [yoseiProc]))).resolves.toEqual(['yosei']);
    await expect(probeMacExternalRemoteSessions(runner(snapshot(connected, yosei)))).resolves.toEqual(['yosei']);
    await expect(
      probeMacExternalRemoteSessions(
        runner(snapshot(connected, user, uu, yosei), [
          yoseiProc,
          proc('screensharingd'),
          proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--cm'),
        ]),
      ),
    ).resolves.toEqual(['apple-screen-sharing', 'rustdesk', 'uu-remote', 'yosei']);
  });

  it('rejects missing process lists and damaged snapshots', async () => {
    await expect(probeMacExternalRemoteSessions(runner(snapshot(), []))).rejects.toThrow('Incomplete');
    await expect(probeMacExternalRemoteSessions(runner(snapshot(), { comm: '100 screensharingd', args: '' }))).rejects.toThrow('Incomplete');
    await expect(probeMacExternalRemoteSessions(runner(snapshot(), { comm: 'truncated', args: '100 screensharingd' }))).rejects.toThrow('Incomplete');
    await expect(probeMacExternalRemoteSessions(runner(snapshot(), { comm: '100 a\n100 b', args: '100 a' }))).rejects.toThrow('Incomplete');
    await expect(probeMacExternalRemoteSessions(runner(''))).rejects.toThrow('Incomplete');
    await expect(probeMacExternalRemoteSessions(runner('truncated'))).rejects.toThrow('Incomplete');
  });

  it('detects Apple on matching session processes and confirmed activity', () => {
    expect(
      appleScreenSharingProbe.detect({
        processes: [
          proc('/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd'),
        ],
        assertions: active,
      }),
    ).toBe(true);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          proc('/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent'),
        ],
        assertions: active,
      }),
    ).toBe(true);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          proc('/System/Library/CoreServices/RemoteManagement/AppleVNCServer.bundle/Contents/MacOS/AppleVNCServer'),
        ],
        assertions: active,
      }),
    ).toBe(true);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          proc('/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd'),
        ],
        assertions: idle,
      }),
    ).toBe(false);

    expect(
      appleScreenSharingProbe.detect({
        processes: [
          proc('/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/MacOS/ARDAgent'),
          proc('/System/Library/CoreServices/RemoteManagement/ScreenSharingLiveActivityAgent.app/Contents/MacOS/ScreenSharingLiveActivityAgent'),
          proc('/usr/bin/ssh', '-L 5900:127.0.0.1:5900 host'),
          proc('/usr/bin/grep', 'screensharingd'),
          proc('/bin/bash', '-c echo /System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd'),
        ],
        assertions: active,
      }),
    ).toBe(false);

    expect(
      hasAppleScreenSharingProcess([
        proc('/usr/bin/grep', 'screensharingd'),
        proc('/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/MacOS/ARDAgent'),
      ]),
    ).toBe(false);
  });

  it('detects RustDesk incoming connection manager without matching idle server or local windows', () => {
    expect(
      rustDeskProbe.detect({
        processes: [proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--cm')],
        assertions: idle,
      }),
    ).toBe(true);

    expect(
      rustDeskProbe.detect({
        processes: [proc('/Applications/RustDesk.app/Contents/MacOS/rustdesk', '--cm')],
        assertions: idle,
      }),
    ).toBe(true);

    expect(
      hasRustDeskConnectionManager([
        proc('/Users/test user/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--cm --extra'),
      ]),
    ).toBe(true);

    expect(
      hasRustDeskConnectionManager([
        proc('/Users/test user/Applications/RustDesk.app/Contents/MacOS/rustdesk', '--cm --extra'),
      ]),
    ).toBe(true);

    expect(
      rustDeskProbe.detect({
        processes: [
          proc('/Applications/RustDesk.app/Contents/MacOS/service', '--cm'),
          proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--server'),
          proc('/Applications/RustDesk.app/Contents/MacOS/rustdesk', '--server'),
          proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--tray'),
          proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk'),
          proc('/Applications/RustDesk.app/Contents/MacOS/rustdesk'),
          proc('/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--connect 123456'),
          proc('/Applications/RustDesk.app/Contents/MacOS/rustdesk-helper', '--cm'),
          proc('/usr/bin/grep', 'RustDesk --cm'),
          proc('/usr/bin/grep', 'rustdesk --cm'),
          proc('/bin/bash', '-c sleep 10; echo /Applications/RustDesk.app/Contents/MacOS/RustDesk --cm'),
        ],
        assertions: idle,
      }),
    ).toBe(false);
  });

  it('supports probing macOS commands with injected runner and custom extensible probes', async () => {
    const tables = psTables([
      proc('/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd'),
      proc('/Users/test user/Applications/RustDesk.app/Contents/MacOS/RustDesk', '--cm'),
    ]);
    const runCommand = vi.fn(async (file: string, args: readonly string[]) => {
      if (file === '/bin/ps') {
        return args[1] === 'pid=,comm=' ? tables.comm : tables.args;
      }
      return snapshot(connected, user);
    });

    await expect(probeMacExternalRemoteSessions(runCommand)).resolves.toEqual([
      'apple-screen-sharing',
      'rustdesk',
    ]);
    await expect(
      probeMacExternalRemoteSessions(
        runner(snapshot(), [proc('/Applications/RustDesk.app/Contents/MacOS/rustdesk', '--cm')]),
      ),
    ).resolves.toEqual(['rustdesk']);
    expect(runCommand).toHaveBeenCalledWith('/bin/ps', ['-axo', 'pid=,comm=']);
    expect(runCommand).toHaveBeenCalledWith('/bin/ps', ['-axo', 'pid=,args=']);
    expect(runCommand).toHaveBeenCalledWith('/usr/bin/pmset', ['-g', 'assertions']);

    const customProbe: ExternalRemoteProviderProbe = {
      id: 'rustdesk',
      detect: (ctx) => ctx.processes.some(({ executable }) => executable === 'custom-marker'),
    };
    expect(
      detectExternalRemoteSessions(
        {
          processes: parsePsProcesses('  42 custom-marker \n\n', '  42 custom-marker --flag \n') ?? [],
          assertions: idle,
        },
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

  it.each(['yosei', 'uu-remote', 'apple-screen-sharing', 'rustdesk'] as const)(
    'shields on the first confirmed %s disconnect even during keyboard or mouse activity',
    async (provider) => {
      const msSinceHidInput = vi.fn(async () => 0);
      const msSinceOwnerInput = vi.fn(() => 0);
      const { state, step, cover, confirmActive } = setup({
        protectImmediately: true, msSinceOwnerInput, msSinceHidInput,
      });
      await confirmActive([provider]);
      state.providers = [];
      await step(1);
      expect(cover).toHaveBeenCalledTimes(1);
      expect(msSinceOwnerInput).not.toHaveBeenCalled();
      expect(msSinceHidInput).not.toHaveBeenCalled();
      await step(1);
      expect(cover).toHaveBeenCalledTimes(1);
    },
  );

  it('requires a real, complete last disconnect after a display change or an interrupted probe', async () => {
    const { state, step, watcher, cover, confirmActive } = setup({ protectImmediately: true });
    await confirmActive(['uu-remote', 'yosei']);
    state.providers = ['uu-remote'];
    await watcher.displaysChanged();
    state.providers = [];
    state.probeError = new Error('incomplete');
    await step();
    expect(cover).not.toHaveBeenCalled();
    state.probeError = null;
    await watcher.displaysChanged();
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it.each(['lock', 'disable', 'cindy'] as const)('cancels an immediate cover across %s', async (change) => {
    const { state, watcher, step, cover, confirmActive } = setup({ protectImmediately: true });
    await confirmActive(['yosei']);
    state.providers = [];
    const checking = step(1);
    if (change === 'disable') state.enabled = false;
    if (change === 'lock') watcher.screenLockedNow();
    if (change === 'cindy') state.cindyRemote = true;
    await checking;
    state.enabled = true;
    state.cindyRemote = false;
    await step(4_000);
    expect(cover).not.toHaveBeenCalled();
  });

  it('coalesces display removal during a running poll and covers on the queued recheck', async () => {
    const { state, probe, watcher, cover, confirmActive } = setup({ protectImmediately: true });
    await confirmActive(['yosei']);
    const running = watcher.tick();
    state.providers = [];
    void watcher.displaysChanged();
    void watcher.displaysChanged();
    await running;
    expect(probe).toHaveBeenCalledTimes(EXTERNAL_REMOTE_CONFIRM_SAMPLES + 2);
    expect(cover).toHaveBeenCalledOnce();
  });

  it('falls back to the system lock if a cover cannot start, without reporting cover success', async () => {
    const lockOnFailure = vi.fn(async () => {});
    const { state, confirmActive, step, logs, onCoverFailure } = setup({ protectImmediately: true, lockOnFailure });
    await confirmActive(['yosei']);
    state.coverError = new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    state.providers = [];
    await step(1);
    expect(lockOnFailure).toHaveBeenCalledOnce();
    expect(onCoverFailure).toHaveBeenCalledOnce();
    expect(logs).toContain('external remote fallback locked');
    expect(logs).not.toContain('external remote disconnect covered');
  });

  it.each(['recover', 'reconnect', 'failed'] as const)(
    'checks the connection before one recovery attempt when system lock also fails (%s)',
    async (outcome) => {
      const lockOnFailure = vi.fn(async () => {
        if (outcome === 'reconnect') state.providers = ['yosei'];
        if (outcome === 'recover') state.coverError = null;
        throw new Error('DESKTOP_LOCK_FAILED');
      });
      const { state, confirmActive, step, cover, onCoverFailure } = setup({ protectImmediately: true, lockOnFailure });
      await confirmActive(['yosei']);
      state.coverError = new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      state.providers = [];
      await step(1);
      expect(lockOnFailure).toHaveBeenCalledOnce();
      expect(cover).toHaveBeenCalledTimes(outcome === 'reconnect' ? 1 : 2);
      expect(onCoverFailure).toHaveBeenCalledTimes(outcome === 'recover' ? 0 : 1);
    },
  );

  it('does not re-lock the Mac after a lock and unlock during cover startup', async () => {
    const lockOnFailure = vi.fn();
    const { state, watcher, step, confirmActive } = setup({
      protectImmediately: true, lockOnFailure,
      cover: async () => {
        watcher.screenLockedNow();
        throw new Error('DESKTOP_LEASE_EXPIRED');
      },
    });
    await confirmActive(['yosei']);
    state.providers = [];
    await step(1);
    expect(lockOnFailure).not.toHaveBeenCalled();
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

  it.each(['yosei', 'uu-remote'] as const)('waits for the last session when %s remains after overlap', async (last) => {
    const { state, confirmActive, step, cover } = setup({ msSinceHidInput: async () => 60_000 });
    await confirmActive(['uu-remote', 'yosei']);
    state.providers = [last];
    await step(EXTERNAL_REMOTE_SETTLE_MS + 1);
    await step(EXTERNAL_REMOTE_SETTLE_MS + 1);
    expect(cover).not.toHaveBeenCalled();
    state.providers = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    await step();
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('clears the active Yosei session on system lock even if the service releases its assertion later', async () => {
    const { state, confirmActive, watcher, step, cover } = setup();
    await confirmActive(['yosei']);
    state.locked = true;
    watcher.screenLockedNow();
    state.providers = [];
    await step();
    state.locked = false;
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).not.toHaveBeenCalled();
    expect(watcher.activeProviders).toEqual([]);
  });

  it('cancels the pending Yosei cover after local input before the first missing sample', async () => {
    const { state, confirmActive, step, cover } = setup({ msSinceHidInput: async () => 5_500 });
    await confirmActive(['yosei']);
    state.providers = [];
    await step(2_000);
    await step(4_000);
    expect(cover).not.toHaveBeenCalled();
  });

  it.each([
    [15_000, 15_050, true],
    [2_000, 15_050, false],
    [15_000, 10, false],
    [null, 15_050, false],
    [15_000, null, false],
    [null, null, false],
  ] as const)('verifies a Yosei session idle reset against both HID readings (%s, %s)', async (first, last, expected) => {
    const msSinceHidInput = vi.fn<() => Promise<number | null>>()
      .mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    const { state, cover, confirmActive, step } = setup({ msSinceHidInput });
    await confirmActive(['yosei']);
    state.providers = [];
    state.sinceOwner = 11_000;
    await step();
    state.sinceOwner = 0;
    await step(1_973);
    expect(cover).not.toHaveBeenCalled();
    expect(msSinceHidInput).not.toHaveBeenCalled();
    state.sinceOwner = 2_000;
    await step();
    expect(msSinceHidInput).toHaveBeenCalledTimes(2);
    await step(4_000);
    expect(cover).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it.each([
    { providers: ['yosei'], hid: false },
    { providers: ['uu-remote'], hid: true },
    { providers: ['yosei', 'uu-remote'], hid: true },
  ] satisfies { providers: ExternalRemoteProviderId[]; hid: boolean }[])(
    'keeps the session idle veto for $providers with HID available $hid',
    async ({ providers, hid }) => {
      const { state, cover, confirmActive, step } = setup(hid ? { msSinceHidInput: async () => 18_000 } : {});
      await confirmActive(providers);
      state.providers = [];
      state.sinceOwner = 11_000;
      await step();
      state.sinceOwner = 0;
      await step();
      state.sinceOwner = 2_000;
      await step();
      expect(cover).not.toHaveBeenCalled();
    },
  );

  it('never treats probe errors as a disconnect and forwards cover failures cleanly', async () => {
    const { state, cover, onCoverFailure, step, confirmActive } = setup();
    await confirmActive(['apple-screen-sharing']);

    state.probeError = new Error('process timeout');
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS + 2_000);
    expect(cover).not.toHaveBeenCalled();

    state.probeError = null;
    state.providers = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).not.toHaveBeenCalled();
    await confirmActive(['uu-remote']);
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

  it.each([
    { clickAt: 4_400, jitter: 0 },
    { clickAt: 4_400, jitter: 35 },
    { clickAt: 5_700, jitter: 0 },
    { clickAt: 6_150, jitter: 0 },
    { clickAt: 7_500, jitter: 0 },
  ])('cancels on HID input at $clickAt ms after loss at 4300 ms (jitter $jitter)', async ({ clickAt, jitter }) => {
    const { state, watcher, cover } = setup({
      msSinceHidInput: async () => state.now - clickAt,
    });
    for (const time of [2_000, 4_000, 6_000, 8_000 + jitter, 10_000 + jitter, 12_000 + jitter]) {
      state.now = time;
      state.providers = time < 4_300 ? ['apple-screen-sharing'] : [];
      state.sinceOwner = time < clickAt ? 40_000 : Math.floor((time - clickAt) / 1_000) * 1_000;
      await watcher.tick();
    }
    expect(cover).not.toHaveBeenCalled();
    expect(watcher.activeProviders).toEqual([]);
  });

  it('keeps old HID activity and a final remote input distinct from local takeover', async () => {
    const msSinceHidInput = vi.fn(async () => 8_035);
    const { state, cover, confirmActive, step } = setup({ msSinceHidInput });
    await confirmActive(['rustdesk']);
    state.providers = [];
    state.sinceOwner = 0;
    await step();
    state.sinceOwner = 2_000;
    await step(2_035);
    expect(msSinceHidInput).not.toHaveBeenCalled();
    state.sinceOwner = 4_000;
    await step();
    await step();
    expect(msSinceHidInput).toHaveBeenCalledTimes(2);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('invalidates stale session history across probe errors', async () => {
    const { state, cover, confirmActive, step } = setup({ msSinceHidInput: async () => 7_600 });
    await confirmActive();
    state.probeError = new Error('timeout');
    await step();
    state.probeError = null;
    state.providers = [];
    await step();
    await step(4_000);
    expect(cover).not.toHaveBeenCalled();
  });

  it('does not reuse a prior takeover after reconnecting during the final HID check', async () => {
    const { state, cover, confirmActive, step } = setup({
      msSinceHidInput: vi.fn().mockImplementationOnce(async () => {
        state.providers = ['rustdesk'];
        return 4_600;
      }).mockResolvedValue(10_600),
    });
    await confirmActive();
    state.providers = [];
    await step();
    await step(4_000);
    expect(cover).not.toHaveBeenCalled();
    state.providers = [];
    await step();
    await step(4_000);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it.each([null, -1, Number.NaN, Infinity, 'error'])('skips ambiguous input if HID is unavailable (%s)', async (value) => {
    const { state, cover, confirmActive, step } = setup({
      msSinceHidInput: async () => {
        if (typeof value === 'string') throw new Error('timeout');
        return value;
      },
    });
    await confirmActive();
    state.providers = [];
    state.sinceOwner = 1_000;
    await step();
    state.sinceOwner = 5_000;
    await step(4_000);
    expect(cover).not.toHaveBeenCalled();
  });

  it('still covers after a HID failure when session idle predates the last active probe', async () => {
    const { state, cover, confirmActive, step } = setup({ msSinceHidInput: async () => null });
    await confirmActive();
    state.providers = [];
    state.sinceOwner = 8_000;
    await step();
    state.sinceOwner = 12_000;
    await step(4_000);
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('does not count pending Apple logins as active or join isolated active samples across them', async () => {
    let result: 'apple-pending' | ExternalRemoteProviderId[] = 'apple-pending';
    const { step, watcher, cover } = setup({ probe: async () => result });
    await step();
    await step();
    expect(watcher.activeProviders).toEqual([]);
    result = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).not.toHaveBeenCalled();

    result = ['uu-remote'];
    await step();
    result = 'apple-pending';
    await step();
    result = ['uu-remote'];
    await step();
    expect(watcher.activeProviders).toEqual([]);
    result = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).not.toHaveBeenCalled();
  });

  it.each([false, true])('waits for an Apple login to end and settles again after UU (gap %s)', async (gap) => {
    let result: 'apple-pending' | ExternalRemoteProviderId[] = ['uu-remote'];
    const { step, cover } = setup({ probe: async () => result, msSinceHidInput: async () => 60_000 });
    await step();
    await step();
    if (gap) {
      result = [];
      await step();
    }
    result = 'apple-pending';
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS + 1);
    expect(cover).not.toHaveBeenCalled();
    result = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS - 1);
    expect(cover).not.toHaveBeenCalled();
    await step(1);
    await step();
    expect(cover).toHaveBeenCalledTimes(1);
  });

  it('preserves the last confirmed activity time across an Apple login when checking local takeover', async () => {
    let result: 'apple-pending' | ExternalRemoteProviderId[] = ['uu-remote'];
    let inputAt = 0;
    const { state, step, cover } = setup({
      probe: async () => result,
      msSinceHidInput: async () => state.now - inputAt,
    });
    await step();
    await step();
    inputAt = state.now + 500;
    result = 'apple-pending';
    await step();
    await step();
    result = [];
    await step();
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    await step();
    expect(cover).not.toHaveBeenCalled();
  });

  it.each([false, true])('rechecks HID around the final probe with owner idle unavailable (input %s)', async (input) => {
    const calls: string[] = [];
    let idle = 60_000;
    const { state, confirmActive, step, cover, probe } = setup({
      msSinceHidInput: async () => {
        calls.push('hid');
        return idle;
      },
    });
    await confirmActive(['uu-remote']);
    state.providers = [];
    state.sinceOwner = Infinity;
    await step();
    probe.mockImplementationOnce(async () => {
      calls.push('probe');
      state.now += 50;
      idle = input ? 10 : idle + 50;
      return [];
    });
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(calls).toEqual(['hid', 'probe', 'hid']);
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).toHaveBeenCalledTimes(input ? 0 : 1);
  });

  it.each(['lock', 'cindy'])('cancels on %s during the second HID sample', async (event) => {
    const msSinceHidInput = vi.fn(async () => 60_000);
    const { state, watcher, confirmActive, step, cover } = setup({ msSinceHidInput });
    await confirmActive(['uu-remote']);
    state.providers = [];
    await step();
    msSinceHidInput.mockResolvedValueOnce(60_000).mockImplementationOnce(async () => {
      if (event === 'lock') watcher.screenLockedNow();
      else state.cindyRemote = true;
      return 60_000;
    });
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(msSinceHidInput).toHaveBeenCalledTimes(2);
    state.cindyRemote = false;
    await step(EXTERNAL_REMOTE_SETTLE_MS);
    expect(cover).not.toHaveBeenCalled();
  });

  it('invalidates a pending HID check when the screen locks and unlocks', async () => {
    let finish!: (ms: number) => void;
    const { state, cover, confirmActive, step, watcher } = setup({
      msSinceHidInput: () => new Promise((resolve) => { finish = resolve; }),
    });
    await confirmActive();
    state.providers = [];
    await step();
    const checking = step(4_000);
    watcher.screenLockedNow();
    finish(45_000);
    await checking;
    await step();
    expect(cover).not.toHaveBeenCalled();
  });
});
