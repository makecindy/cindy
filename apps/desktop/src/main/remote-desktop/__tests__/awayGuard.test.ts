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
  const away = async (ms: number) => {
    state.now += ms;
    state.sinceOwner = Number.POSITIVE_INFINITY;
    await guard.tick();
  };
  return { state, guard, away };
}

describe('AwayGuardController', () => {
  it('drops the cover as soon as the system locks, even if unlocked before the next tick', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    expect(guard.masked).toBe(true);
    guard.screenLockedNow();
    expect(guard.masked).toBe(false);
    expect(state.events).toEqual(['show', 'hide']);
    expect(state.awake).toBe(false);
    await away(1_000);
    expect(guard.masked).toBe(false);
  });

  it('keeps automatic masks in place when display demand drops, then reacquires the display for work', async () => {
    let demand = false;
    const { state, away, guard } = setup({ needsDisplay: () => demand });
    await away(AWAY_MS);
    expect(state.awake).toBe(false);
    expect(guard.masked).toBe(true);
    demand = true;
    await away(1000);
    expect(state.awake).toBe(true);
    demand = false;
    await away(1000);
    expect(state.awake).toBe(false);
    expect(state.events).toEqual(['show']);
  });

  it('keeps the display awake and covers after absence without a demand source', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS - 1_000);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);
    await away(AWAY_MS * 3);
    expect(state.awake).toBe(true);
    expect(guard.masked).toBe(true);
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
    state.enabled = true;
    await away(1_000);
    expect(state.awake).toBe(true);
    state.enabled = false;
    await away(1_000);
    expect(state.awake).toBe(false);
    state.locked = true;
    await guard.tick();
    expect(state.events).toEqual(['show', 'hide']);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
  });

  it('stays covered and awake while nothing is running', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    await away(60 * 60_000);
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(true);
    expect(guard.masked).toBe(true);
  });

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
    await away(AWAY_MS_RETRY_PROBE);
    expect(state.awake).toBe(false);
    state.showFails = false;
    await away(AWAY_MS_RETRY_PROBE);
    expect(state.events).toEqual(['show']);
  });

  it('does not cover again right after the owner unlocks while work continues', async () => {
    const { state, guard, away } = setup();
    await away(AWAY_MS);
    guard.masksEnded();
    state.locked = true;
    await away(30 * 60_000);
    expect(state.awake).toBe(false);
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

  it.each([false, true])(
    'keeps a manual cover past the preview limit without changing the preference (auto-away %s)',
    async (enabled) => {
      const { state, guard, away } = setup();
      state.enabled = enabled;
      await guard.activate();
      await guard.activate();
      await away(AWAY_GUARD_PREVIEW_MS * 3);
      expect(state.events).toEqual(['show']);
      expect(guard.inputShielded).toBe(true);
      expect(state.awake).toBe(true);
      expect(state.enabled).toBe(enabled);
      guard.masksEnded();
      await guard.tick();
      expect(state.awake).toBe(enabled);
      expect(guard.masked).toBe(false);
    },
  );

  it('does not manually cover a locked screen and releases the display if covering fails', async () => {
    const { state, guard } = setup();
    state.locked = true;
    await guard.activate();
    expect(state.events).toEqual([]);
    state.locked = false;
    state.showFails = true;
    await expect(guard.activate()).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(state.awake).toBe(false);
    expect(guard.masked).toBe(false);
  });

  it('extends a manual cover to a display added while covered', async () => {
    const { state, guard } = setup();
    state.enabled = false;
    await guard.activate();
    await guard.displaysChanged();
    expect(state.events).toEqual(['show', 'extend']);
    expect(guard.inputShielded).toBe(true);
  });

  it('drops a manual cover as soon as the system locks and does not re-cover with auto-away off', async () => {
    const { state, guard, away } = setup();
    state.enabled = false;
    await guard.activate();
    expect(guard.inputShielded).toBe(true);
    guard.screenLockedNow();
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
    await away(AWAY_MS * 3);
    expect(guard.masked).toBe(false);
  });

  it('locks a shown cover on request and reports when there is no cover to lock', async () => {
    const { state, guard } = setup();
    expect(await guard.lockCover('lock-key')).toBe(false);
    expect(state.events).toEqual([]);
    await guard.activate();
    expect(await guard.lockCover('lock-key')).toBe(true);
    expect(state.events).toEqual(['show', 'lock']);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
  });

  it('waits for a cover that is still appearing before locking it', async () => {
    let reveal = () => {};
    const shown = new Promise<void>((resolve) => { reveal = resolve; });
    const { state, guard } = setup({
      showMasks: async () => {
        await shown;
        state.events.push('show');
      },
    });
    const covering = guard.activate();
    const locking = guard.lockCover('lock-key');
    reveal();
    await covering;
    expect(await locking).toBe(true);
    expect(state.events).toEqual(['show', 'lock']);
  });

  it('keeps remote exit covered and the display awake with automatic protection off until the system locks', async () => {
    const { state, guard, away } = setup();
    state.enabled = false;
    await guard.coverRemoteExit();
    expect(state.awake).toBe(true);
    await away(AWAY_GUARD_PREVIEW_MS + AWAY_MS);
    expect(state.events).toEqual(['show']);
    expect(state.awake).toBe(true);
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
    expect(state.awake).toBe(true);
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
    expect(consoleSessionLocked(ioreg(user(5010, ',"CGSSessionScreenIsLocked"=Yes'), user(501, '')), 501)).toBe(false);
    expect(consoleSessionLocked(ioreg('{"kCGSSessionOnConsoleKey"=No,"kCGSSessionUserIDKey"=501}'), 501)).toBe(true);
    expect(consoleSessionLocked(ioreg(user(502, '')), 501)).toBeNull();
  });

  it('defers automatic cover during external display-sleep assertions and restarts the countdown afterward', async () => {
    let external = true;
    const probe = vi.fn(async () => external);
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: probe,
    });
    state.now = AWAY_GUARD_ASSERTION_CHECK_MS - 1_000;
    state.sinceOwner = 1_000;
    await guard.tick();
    expect(probe).not.toHaveBeenCalled();

    await away(AWAY_MS - 10_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(state.events).toEqual([]);
    expect(state.awake).toBe(true);

    external = false;
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);

    await away(AWAY_MS - 1_000);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);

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
    await away(AWAY_MS - 2_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(state.events).toEqual([]);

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
      failed = true;
      await away(AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual([]);
      await away(AWAY_MS - AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual(['show']);
      expect(guard.masked).toBe(true);
    },
  );

  it.each(['throw', 'null'] as const)(
    'retains active assertion state across a transient failed probe (%s) so confirmed false still restarts the full countdown',
    async (failureMode) => {
      let step: 'active' | 'fail' | 'ended' = 'active';
      const { state, guard, away } = setup({
        externalDisplaySleepPrevented: async () => {
          if (step === 'active') return true;
          if (step === 'fail') {
            if (failureMode === 'throw') throw new Error('pmset timeout');
            return null;
          }
          return false;
        },
      });
      await away(AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual([]);
      step = 'fail';
      await away(AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual([]);
      step = 'ended';
      await away(AWAY_GUARD_ASSERTION_CHECK_MS);
      expect(state.events).toEqual([]);
      await away(AWAY_MS - 1_000);
      expect(state.events).toEqual([]);
      await away(1_000);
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
    const pendingResumed = away(AWAY_MS);
    state.now += 2_000;
    state.sinceOwner = 100;
    resolveProbe(false);
    await pendingResumed;
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(true);

    const pendingUnknown = away(AWAY_MS);
    state.now += 2_000;
    state.sinceOwner = null;
    resolveProbe(true);
    await pendingUnknown;
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
  });

  it('records a first positive assertion even when post-probe owner input is transiently unreadable', async () => {
    let resolveProbe!: (value: boolean) => void;
    let mode: 'pending' | 'ended' = 'pending';
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: () => {
        if (mode === 'ended') return false;
        return new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        });
      },
    });
    const inFlight = away(AWAY_MS);
    state.now += 1_000;
    state.sinceOwner = null;
    resolveProbe(true);
    await inFlight;
    expect(state.awake).toBe(false);
    expect(state.events).toEqual([]);

    mode = 'ended';
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual([]);
    await away(AWAY_MS - 1_000);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);
  });

  it('preserves active assertion state when post-probe owner input is unreadable alongside a failed probe', async () => {
    let resolveProbe!: (value: boolean | null) => void;
    let mode: 'active' | 'pending' | 'ended' = 'active';
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: () => {
        if (mode === 'active') return true;
        if (mode === 'ended') return false;
        return new Promise<boolean | null>((resolve) => {
          resolveProbe = resolve;
        });
      },
    });
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(state.events).toEqual([]);

    mode = 'pending';
    const inFlight = away(AWAY_GUARD_ASSERTION_CHECK_MS);
    state.now += 1_000;
    state.sinceOwner = null;
    resolveProbe(null);
    await inFlight;
    expect(state.awake).toBe(false);
    expect(state.events).toEqual([]);

    mode = 'ended';
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual([]);
    await away(AWAY_MS - 1_000);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);
  });

  it('keeps updating external assertion baseline during cover retry backoff without holding the display awake', async () => {
    let external = false;
    const probe = vi.fn(async () => external);
    const { state, guard, away } = setup({
      externalDisplaySleepPrevented: probe,
    });
    state.showFails = true;
    await away(AWAY_MS);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);

    state.showFails = false;
    external = true;
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(state.awake).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);

    await away(2_000);
    expect(state.awake).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);

    external = false;
    await away(AWAY_GUARD_ASSERTION_CHECK_MS);
    expect(state.awake).toBe(false);
    expect(probe).toHaveBeenCalledTimes(3);

    await away(AWAY_GUARD_RETRY_MS);
    expect(state.events).toEqual([]);
    expect(guard.masked).toBe(false);
    expect(state.awake).toBe(true);

    await away(AWAY_MS - AWAY_GUARD_RETRY_MS - 1_000);
    expect(state.events).toEqual([]);
    await away(1_000);
    expect(state.events).toEqual(['show']);
    expect(guard.masked).toBe(true);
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
