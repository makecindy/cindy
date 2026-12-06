/**
 * 测试价值
 * - 生产入口与可观察结果：AwayGuardController.tick / masksEnded / displaysChanged；
 *   观察是否保持屏幕常亮、何时盖遮罩、结束时是否先真锁屏。
 * - 规则依据：用户 2026-11-06 要求「要么没锁，要么锁了解不开」都不能发生；Codex
 *   Locked use 解锁后被立即锁回的回归。
 * - 现有覆盖缺口：新模块，远程桌面 controller 测试不覆盖离开时的遮罩生命周期。
 * - 最小失败输入：用户解锁后仍有任务运行（不应立即重新遮罩）；遮罩建立失败（必须放弃常亮）；
 *   PR #9190 review：遮罩建立中接入显示器、建立中放行 Agent 输入、锁屏失败、远程会话撤罩；
 *   在已锁屏时启动（2026-11-06 实测：没有锁屏事件，测试版在锁屏后面一直常亮）；
 *   2026-12-05 用户决定：只有本机有人碰隐私屏才锁屏，关闭设置、接入显示器不再强制锁屏；
 *   Issue #15997：macOS 外部应用持有防显示器休眠断言（NoDisplaySleepAssertion /
 *   PreventUserIdleDisplaySleep，排除 Cindy 自身与系统内部断言）时暂缓自动盖屏并在断言
 *   结束后重新计离开时长，同时不影响 preview() / coverRemoteExit() 与已盖屏保护。
 * - tier：unit，内存 fake，无 Electron / 原生进程。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AWAY_GUARD_ASSERTION_CHECK_MS,
  AWAY_GUARD_PREVIEW_MS,
  AWAY_GUARD_RETRY_MS,
  AwayGuardController,
  consoleSessionLocked,
  parseExternalDisplaySleepAssertion,
  parseWindowsDisplayOffMs,
  type AwayGuardDeps,
} from '../awayGuard';
import { DisplayDemand, SCHEDULE_LEAD_MS, SCHEDULE_REFRESH_MS } from '../displayDemand';

const AWAY_MS = 5 * 60_000;
/** Two of these pass the retry window; one does not. */
const AWAY_MS_RETRY_PROBE = AWAY_GUARD_RETRY_MS / 2 + 1;

function setup(overrides: Partial<AwayGuardDeps> = {}) {
  const state = {
    now: 0,
    enabled: true,
    locked: false,
    sinceOwner: 0 as number | null,
    awake: false,
    events: [] as string[],
    showFails: false,
    lockFails: false,
    extendFails: false,
  };
  const deps: AwayGuardDeps = {
    enabled: () => state.enabled,
    screenLocked: () => state.locked,
    msSinceOwnerInput: () => state.sinceOwner,
    awayAfterMs: () => AWAY_MS,
    keepDisplayAwake: (awake) => {
      state.awake = awake;
    },
    showMasks: async () => {
      if (state.showFails) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      state.events.push('show');
    },
    coverNewDisplays: async () => {
      if (state.extendFails) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      state.events.push('extend');
    },
    lockAndHideMasks: async () => {
      state.events.push('lock');
      if (state.lockFails) throw new Error('DESKTOP_LOCK_FAILED');
      state.locked = true;
    },
    hideMasks: () => {
      state.events.push('hide');
    },
    now: () => state.now,
    notifyFailure: () => {},
    log: () => {},
    ...overrides,
  };
  const guard = new AwayGuardController(deps);
  /** Advance time with the owner away and the newest input being the Agent's. */
  const away = async (ms: number) => {
    state.now += ms;
    state.sinceOwner = Number.POSITIVE_INFINITY;
    await guard.tick();
  };
  return { state, guard, away };
}

describe('AwayGuardController', () => {
  // Real-device test 2026-11-14: the owner pressed the Touch ID key on the black cover
  // (which locks the Mac) and unlocked 1.6 s later, before the next tick; the cover was
  // still there and needed another touch, lock and unlock. A system lock now drops it.
  it('drops the cover as soon as the system locks, even if unlocked before the next tick', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    expect(guard.masked).toBe(true);
    guard.screenLockedNow();
    expect(guard.masked).toBe(false);
    expect(state.events).toEqual(['show', 'hide']);
    expect(state.awake).toBe(false);
    // Back from the unlock: absence starts again, no immediate re-cover.
    await away(1_000);
    expect(guard.masked).toBe(false);
  });

  // User decision 2026-12-01 (docs/product-rules/privacy-screen.md): while the privacy
  // screen is enabled, keep the display awake and cover after absence even with no task
  // running so the OS never auto-locks; remote exit covers stay awake until a lock too.
  it('keeps the display awake and covers after absence even with no task running', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS - 1_000);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);
    // Long idle after covering still keeps the display awake and covered.
    await away(AWAY_MS * 3);
    expect(state.awake).toBe(true);
    expect(guard.masked).toBe(true);
    // A remote exit cover also stays awake until the system locks.
    await guard.coverRemoteExit();
    await away(AWAY_MS);
    expect(state.awake).toBe(true);
    expect(guard.masked).toBe(true);
  });
  it('keeps the display awake while on and covers only after the chosen away time', async () => {
    const { state, guard, away } = setup();
    await guard.tick();
    expect(state.awake).toBe(true);
    await away(AWAY_MS - 1_000);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);
    expect(state.awake).toBe(true);
  });

  // User decision 2026-12-05 (docs/product-rules/privacy-screen.md): only someone touching
  // the privacy screen locks. Turning the setting off used to lock before the masks went;
  // now the system's own sleep and lock take over and the cover waits for them (unit).
  it('hands the display back to the system when turned off, covered until it locks', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    state.enabled = false;
    await guard.tick();
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(false);
    expect(guard.inputShielded).toBe(true);
    await away(AWAY_MS * 3);
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(false);
    // Turned on again: the display is held awake once more, the same cover stays.
    state.enabled = true;
    await away(1_000);
    expect(state.awake).toBe(true);
    state.enabled = false;
    await away(1_000);
    expect(state.awake).toBe(false);
    // The system locks by itself: the cover goes, nothing was locked by Cindy.
    state.locked = true;
    await guard.tick();
    expect(state.events).toEqual(['show', 'hide']);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
  });

  it('stays covered and awake while nothing is running', async () => {
    // 2026-11-06: tasks sent from a phone later must not find a locked screen.
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    await away(60 * 60_000);
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(true);
    expect(guard.masked).toBe(true);
  });

  // Unit: background denial previously retried every minute with only a log entry.
  it('notifies once per background failure and re-arms after a successful cover', async () => {
    const notifyFailure = vi.fn();
    let denied = true;
    const { guard, away, state } = setup({
      notifyFailure,
      showMasks: async () => { if (denied) throw new Error('DESKTOP_ACCESSIBILITY_REQUIRED'); },
    });
    await away(AWAY_MS);
    await away(AWAY_GUARD_RETRY_MS);
    expect(notifyFailure.mock.calls).toEqual([['permission']]);
    expect(state.awake).toBe(false);
    denied = false;
    await away(AWAY_GUARD_RETRY_MS);
    expect(guard.inputShielded).toBe(true);
    guard.masksEnded();
    denied = true;
    await away(AWAY_MS);
    expect(notifyFailure.mock.calls).toEqual([['permission'], ['permission']]);
  });

  it('falls back to the system lock when the masks cannot start', async () => {
    const { state, guard, away } = setup();
    state.showFails = true;
    await away(AWAY_MS);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
    // No retry loop: the display stays free to sleep and lock for the retry window.
    await away(AWAY_MS_RETRY_PROBE);
    expect(state.awake).toBe(false);
    state.showFails = false;
    await away(AWAY_MS_RETRY_PROBE);
    expect(state.events).toEqual(['show']);
  });

  it('does not cover again right after the owner unlocks while work continues', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    // Someone touched the Mac: the helper locked and the masks went away.
    guard.masksEnded();
    state.locked = true;
    await away(30 * 60_000);
    expect(state.awake).toBe(false);
    // The owner unlocks; the Agent keeps working without any owner input after that.
    state.locked = false;
    await away(2_000);
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(true);
    await away(AWAY_MS);
    expect(state.events).toEqual(['show', 'show']);
  });

  it('never covers while the owner is active or their activity cannot be read', async () => {
    const { state, guard } = setup();
    state.now = AWAY_MS * 2;
    state.sinceOwner = 1_000;
    await guard.tick();
    expect(state.events).toEqual([]);
    expect(state.awake).toBe(true);
    state.now += AWAY_MS * 2;
    state.sinceOwner = null;
    await guard.tick();
    expect(state.events).toEqual([]);
    expect(state.awake).toBe(false);
  });

  // 2026-12-05: a display added while covered (an external monitor waking up, a projector)
  // used to lock; it is covered too, and only a display that cannot be covered locks.
  it.each([false, true])(
    'covers a display added while covered, even while the masks are still going up (cannot cover: %s)',
    async (extendFails) => {
      let finishShow = () => {};
      const { state, guard, away } = setup();
      state.extendFails = extendFails;
      await away(AWAY_MS);
      await guard.displaysChanged();
      expect(state.events).toEqual(extendFails ? ['show', 'lock'] : ['show', 'extend']);
      expect(guard.inputShielded).toBe(!extendFails);
      const slow = setup({
        showMasks: () =>
          new Promise<void>((resolve) => {
            finishShow = resolve;
          }),
      });
      slow.state.extendFails = extendFails;
      const ticking = slow.away(AWAY_MS);
      // Masks are still loading and the helper is not consuming input yet.
      expect(slow.guard.masked).toBe(true);
      expect(slow.guard.inputShielded).toBe(false);
      await slow.guard.displaysChanged();
      expect(slow.state.events).toEqual([]);
      finishShow();
      await ticking;
      expect(slow.state.events).toEqual([extendFails ? 'lock' : 'extend']);
      expect(slow.guard.inputShielded).toBe(!extendFails);
    },
  );

  it('keeps covering through a remote desktop session', async () => {
    // A session alone does not prove anyone protects this screen (view-only, plugin screens).
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    await away(60_000);
    expect(state.events).toEqual(['show']);
    expect(guard.inputShielded).toBe(true);
  });

  it('releases the display but reports no unlock when the lock cannot be confirmed', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    state.lockFails = true;
    state.extendFails = true;
    await guard.displaysChanged();
    expect(state.events).toEqual(['show', 'lock']);
    // The service keeps the masks up until macOS locks; the controller frees the display.
    expect(state.awake).toBe(false);
    expect(guard.masked).toBe(false);
  });

  it('previews the cover even with the setting off and no work, then uncovers when it runs out', async () => {
    const { state, guard } = setup();
    state.enabled = false;
    await guard.preview();
    await guard.tick();
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(true);
    state.now += AWAY_GUARD_PREVIEW_MS;
    await guard.tick();
    expect(state.events).toEqual(['show', 'hide']);
    expect(state.awake).toBe(false);
  });

  // 2026-11-11: remote exits must cover even with the automatic setting off.
  // Existing idle/preview tests did not cover a persistent remote-exit cover (unit).
  // Standalone vitest duration: 1.60 s on 2026-11-11.
  // 2026-12-05: with the setting off the display is not held awake: the system's own sleep
  // and lock apply behind the cover (the setting on keeps it awake, tested above).
  it('keeps remote exit covered with automatic protection off until the system locks', async () => {
    const { state, guard, away } = setup();
    state.enabled = false;
    await guard.coverRemoteExit();
    expect(state.awake).toBe(false);
    await away(AWAY_GUARD_PREVIEW_MS + AWAY_MS);
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(false);
    expect(guard.inputShielded).toBe(true);
    state.locked = true;
    await guard.tick();
    expect(state.events).toEqual(['show', 'hide']);
    expect(state.awake).toBe(false);
    state.locked = false;
    await away(AWAY_MS);
    expect(state.events).toEqual(['show', 'hide']);
  });

  it.each([false, true])('adopts a preview without its expiry, pending=%s', async (pending) => {
    let finish!: () => void;
    const show = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let shows = 0;
    const { state, guard, away } = setup({
      showMasks: async () => {
        shows++;
        await show;
      },
    });
    state.enabled = false;
    const preview = guard.preview();
    if (!pending) {
      finish();
      await preview;
    }
    const covering = guard.coverRemoteExit();
    finish();
    await Promise.all([preview, covering]);
    await away(AWAY_GUARD_PREVIEW_MS + 1);
    expect(shows).toBe(1);
    expect(guard.inputShielded).toBe(true);
    expect(state.events).toEqual([]);
    // The setting is off: the adopted cover leaves sleep and lock to the system.
    expect(state.awake).toBe(false);
  });

  it('reports a failed remote cover for the caller to lock and permits a later retry', async () => {
    const { state, guard } = setup();
    state.enabled = false;
    state.showFails = true;
    await expect(guard.coverRemoteExit()).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(guard.inputShielded).toBe(false);
    await guard.tick();
    expect(state.awake).toBe(false);
    state.showFails = false;
    await guard.coverRemoteExit();
    expect(guard.inputShielded).toBe(true);
  });

  it('reads this user\'s lock state from the console session list', () => {
    const user = (uid: number, extra: string) =>
      `{"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionUserIDKey"=${uid}${extra}}`;
    const ioreg = (...users: string[]) => `"IOConsoleUsers" = (${users.join(',')})`;
    expect(consoleSessionLocked(ioreg(user(501, ',"CGSSessionScreenIsLocked"=Yes')), 501)).toBe(true);
    expect(consoleSessionLocked(ioreg(user(501, '')), 501)).toBe(false);
    // Another user's locked session, or a longer uid, is not this user's.
    expect(consoleSessionLocked(ioreg(user(5010, ',"CGSSessionScreenIsLocked"=Yes'), user(501, '')), 501)).toBe(false);
    // Fast user switching: this session lost the console.
    expect(consoleSessionLocked(ioreg('{"kCGSSessionOnConsoleKey"=No,"kCGSSessionUserIDKey"=501}'), 501)).toBe(true);
    expect(consoleSessionLocked(ioreg(user(502, '')), 501)).toBeNull();
  });

  // Issue #15997: defer automatic covering while another app holds a macOS display-sleep
  // assertion (video playback, presentation, meeting) and restart the away countdown once
  // the assertion ends, without affecting manual preview, remote exit, or an active cover.
  it('defers automatic cover during external display-sleep assertions and restarts the countdown afterward', async () => {
    let external = true;
    const probe = vi.fn(async () => external);
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: probe,
    });
    // Active input within the probe window does not trigger subprocess probes.
    state.now = AWAY_GUARD_ASSERTION_CHECK_MS - 1_000;
    state.sinceOwner = 1_000;
    await guard.tick();
    expect(probe).not.toHaveBeenCalled();

    // Periodic probe while idle refreshes the absence baseline while playback is active.
    await away(AWAY_MS - 10_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(state.events).toEqual([]);
    expect(state.awake).toBe(true);

    // Playback stops shortly before the next periodic probe: the first probe that sees the
    // assertion ended resets the baseline so a full away period still elapses afterward.
    external = false;
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);

    // Must not cover early (e.g. counting from the previous active poll before playback ended).
    await away(AWAY_MS - 1_000);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);

    // Once covered, an external assertion appearing later never weakens or drops the cover.
    external = true;
    await away(AWAY_MS);
    expect(state.events).toEqual(['show']);
    expect(guard.inputShielded).toBe(true);
  });

  it('probes fresh right before covering so a newly started video is not covered', async () => {
    let external = false;
    const probe = vi.fn(async () => external);
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: probe,
    });
    // Periodic probe runs shortly before the deadline and sees no assertion.
    await away(AWAY_MS - 2_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(state.events).toEqual([]);

    // Video starts 1 s before the deadline (within AWAY_GUARD_ASSERTION_CHECK_MS).
    external = true;
    await away(2_000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);
  });

  it.each(['throw', 'null'] as const)(
    'fails safe without extending the away timer when probing fails (%s) after an active assertion',
    async (failureMode) => {
      let failed = false;
      const { state, guard, away } = setup({
        externalDisplaySleepPrevented: async () => {
          if (!failed) return true;
          if (failureMode === 'throw') throw new Error('pmset timeout');
          return null;
        },
      });
      await away(AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual([]);
      // Probe fails at the next periodic interval: must NOT move ownerInputAt forward.
      failed = true;
      await away(AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual([]);
      await away(AWAY_MS - AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual(['show']);
      expect(guard.masked).toBe(true);
    },
  );

  it('re-reads owner input after an in-flight probe so resumed input is not covered and unreadable input releases awake', async () => {
    let resolveProbe!: (value: boolean) => void;
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: () =>
        new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        }),
    });
    // User resumes input while the due-to-cover probe is still waiting on pmset.
    const pendingResumed = away(AWAY_MS);
    state.now += 2_000;
    state.sinceOwner = 100;
    resolveProbe(false);
    await pendingResumed;
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(true);

    // Input state becomes unreadable while a probe is in flight: fail-safe releases awake.
    const pendingUnknown = away(AWAY_MS);
    state.now += 2_000;
    state.sinceOwner = null;
    resolveProbe(true);
    await pendingUnknown;
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
  });

  it('keeps preview and remote-exit covers unaffected by external display-sleep assertions', async () => {
    const external = setup({ externalDisplaySleepPrevented: () => true });
    await external.guard.preview();
    await external.guard.tick();
    expect(external.state.events).toEqual(['show']);
    expect(external.guard.inputShielded).toBe(true);
    external.state.now += AWAY_GUARD_PREVIEW_MS;
    await external.guard.tick();
    expect(external.state.events).toEqual(['show', 'hide']);

    const remote = setup({ externalDisplaySleepPrevented: () => true });
    await remote.guard.coverRemoteExit();
    await remote.away(AWAY_MS);
    expect(remote.state.events).toEqual(['show']);
    expect(remote.guard.inputShielded).toBe(true);
  });

  it.each(['locked', 'disabled'] as const)(
    'stands down cleanly if state becomes %s while external assertion probe is in flight',
    async (transition) => {
      let resolveProbe!: (value: boolean) => void;
      const { state, guard, away } = setup({
        externalDisplaySleepPrevented: () =>
          new Promise<boolean>((resolve) => {
            resolveProbe = resolve;
          }),
      });
      const pending = away(AWAY_MS);
      expect(resolveProbe).toBeDefined();
      if (transition === 'locked') state.locked = true;
      else state.enabled = false;
      resolveProbe(false);
      await pending;
      expect(state.events).toEqual([]);
      expect(guard.masked).toBe(false);
      expect(state.awake).toBe(false);
    },
  );
});

// Issue #15997: parse macOS `pmset -g assertions` for external display-sleep preventers.
describe('parseExternalDisplaySleepAssertion', () => {
  const OWN_PIDS = [38138, 38441];
  const SYSTEM_HEADER = [
    '2026-12-06 14:50:48 +0800 ',
    'Assertion status system-wide:',
    '   PreventUserIdleDisplaySleep    1',
    '   InternalPreventDisplaySleep    1',
    '   PreventUserIdleSystemSleep     1',
    'Listed by owning process:',
  ];
  const KERNEL_FOOTER = [
    'Kernel Assertions: 0x104=USB,MAGICWAKE',
    '   id=593  level=255 0x100=MAGICWAKE creat=  mod= description=en0 owner=IOSkywalkNetworkBSDClient',
  ];
  const pmset = (...entries: string[]) => [...SYSTEM_HEADER, ...entries, ...KERNEL_FOOTER].join('\n');

  it.each([
    [
      'only Cindy main PID holding NoDisplaySleepAssertion',
      false,
      pmset('   pid 38138(Cindy): [0x000e57080001967a] 00:04:56 NoDisplaySleepAssertion named: "Electron"  '),
    ],
    [
      'Cindy Electron helper PID holding PreventUserIdleDisplaySleep',
      false,
      pmset(
        '   pid 38441(Cindy Helper (Renderer)): [0x000e57080001967b] 00:01:02 PreventUserIdleDisplaySleep named: "Video Wake Lock"  ',
      ),
    ],
    [
      'system proxy assertion Created for Cindy PID',
      false,
      pmset(
        '   pid 609(WindowServer): [0x000e57080001967c] 00:01:02 PreventUserIdleDisplaySleep named: "Proxy"',
        '\tCreated for PID: 38138.',
      ),
    ],
    [
      'Cindy plus powerd InternalPreventDisplaySleep (delayDisplayOff)',
      false,
      pmset(
        '   pid 552(powerd): [0x000e570800108991] 00:04:56 InternalPreventDisplaySleep named: "com.apple.powermanagement.delayDisplayOff"  ',
        '\tTimeout will fire in 4 secs Action=TimeoutActionTurnOff',
        '   pid 38138(Cindy): [0x000e57080001967a] 00:04:56 NoDisplaySleepAssertion named: "Electron"  ',
      ),
    ],
    [
      'powerd internal PreventUserIdleDisplaySleep without external Created for PID',
      false,
      pmset('   pid 552(powerd): [0x000e570800108992] 00:01:00 PreventUserIdleDisplaySleep named: "Internal"'),
    ],
    [
      'external apps holding only system-sleep or UserIsActive assertions',
      false,
      pmset(
        '   pid 92001(UURemote): [0x0004541100018bc8] 182:20:16 PreventUserIdleSystemSleep named: "UURemote Disable Idle System Sleep"  ',
        '   pid 609(WindowServer): [0x000e54a4000995bd] 00:00:45 UserIsActive named: ""  ',
        '   pid 748(coreaudiod): [0x000e552a0001948e] 00:12:54 PreventUserIdleSystemSleep named: "audio"  ',
        '\tCreated for PID: 65876.',
        '   pid 38138(Cindy): [0x000e3b4a0001920d] 02:03:18 NoIdleSleepAssertion named: "WebRTC has active PeerConnections"  ',
      ),
    ],
    [
      'external QQLive NoDisplaySleepAssertion alongside Cindy and powerd',
      true,
      pmset(
        '   pid 552(powerd): [0x000e570800108991] 00:04:56 InternalPreventDisplaySleep named: "com.apple.powermanagement.delayDisplayOff"  ',
        '   pid 38138(Cindy): [0x000e57080001967a] 00:04:56 NoDisplaySleepAssertion named: "Electron"  ',
        '   pid 65876(QQLive): [0x000e4c7d000594a3] 00:49:55 NoDisplaySleepAssertion named: "Describe Activity Type"  ',
      ),
    ],
    [
      'external assertion listed before Cindy assertion without Kernel Assertions footer',
      true,
      [
        ...SYSTEM_HEADER,
        '   pid 65876(QQLive): [0x000e4c7d000594a3] 00:49:55 NoDisplaySleepAssertion named: "Describe Activity Type"',
        '   pid 38138(Cindy): [0x000e57080001967a] 00:04:56 NoDisplaySleepAssertion named: "Electron"',
      ].join('\n'),
    ],
    [
      'external browser helper with nested parentheses holding PreventUserIdleDisplaySleep',
      true,
      pmset(
        '   pid 42000(Google Chrome Helper (GPU)): [0x0001a2b300010001] 00:12:34 PreventUserIdleDisplaySleep named: "Video Wake Lock"  ',
      ),
    ],
    [
      'system daemon assertion Created for external PID',
      true,
      pmset(
        '   pid 552(powerd): [0x000e570800108993] 00:01:00 PreventUserIdleDisplaySleep named: "External proxy"',
        '\tCreated for PID: 65876.',
      ),
    ],
    [
      'only system-wide summary without owning-process match',
      false,
      [...SYSTEM_HEADER, ...KERNEL_FOOTER].join('\n'),
    ],
    ['empty output (fail-safe null)', null, ''],
    ['unparseable output (fail-safe null)', null, 'pmset: error reading assertions\nPreventUserIdleDisplaySleep 1'],
  ])('%s -> %s', (_label, expected, output) => {
    expect(parseExternalDisplaySleepAssertion(output, OWN_PIDS)).toBe(expected);
  });
});

// Same rule (只在需要时常亮): running tasks or a scheduled task within the lead time need
// the screen; schedule times are read at most once a minute, and an unreadable list must
// not hold the display on.
describe('DisplayDemand', () => {
  it('needs the screen for running tasks or an imminent schedule only', async () => {
    let now = 0;
    let running = 0;
    let next: number | null | Error = 10 * 60_000;
    let reads = 0;
    const demand = new DisplayDemand({
      runningTasks: () => running,
      nextScheduledRunAt: async () => {
        reads += 1;
        if (next instanceof Error) throw next;
        return next;
      },
      now: () => now,
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    expect(demand.needed()).toBe(false);
    await settle();
    expect(demand.needed()).toBe(false);
    running = 1;
    expect(demand.needed()).toBe(true);
    running = 0;
    // Within the refresh window the stored time is reused, not re-read.
    now = SCHEDULE_REFRESH_MS - 1;
    demand.needed();
    expect(reads).toBe(1);
    now = 10 * 60_000 - SCHEDULE_LEAD_MS;
    expect(demand.needed()).toBe(true);
    await settle();
    next = new Error('db closed');
    now += SCHEDULE_REFRESH_MS;
    demand.needed();
    await settle();
    expect(demand.needed()).toBe(false);
    expect(reads).toBe(3);
  });
});

// 「跟随系统」 on Windows (2026-11-14): the away time follows the power plan's display-off
// time. powercfg labels are localized, so only the trailing AC / DC indices are read.
it.each([
  [false, 600_000],
  [true, 300_000],
])('reads the Windows display-off time (battery %s)', (onBattery, expected) => {
  const output = [
    '    Power Setting GUID: 3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e  (Bildschirm ausschalten nach)',
    '      Minimal möglicher Wert: 0x00000000',
    '      Maximal möglicher Wert: 0xffffffff',
    '      Mögliche Schritte für Einstellung: 0x00000001',
    '      Mögliche Einheiten für Einstellung: Sekunden',
    '    Aktueller Wechselstrom-Einstellungsindex: 0x00000258',
    '    Aktueller Gleichstrom-Einstellungsindex: 0x0000012c',
  ].join('\r\n');
  expect(parseWindowsDisplayOffMs(output, onBattery)).toBe(expected);
  expect(parseWindowsDisplayOffMs(output.replace('0x00000258', '0x00000000'), false)).toBe(0);
  expect(parseWindowsDisplayOffMs('', false)).toBe(0);
});
