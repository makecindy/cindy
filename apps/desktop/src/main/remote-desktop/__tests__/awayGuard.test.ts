import { describe, expect, it, vi } from 'vitest';
import {
  AWAY_GUARD_PREVIEW_MS,
  AWAY_GUARD_RETRY_MS,
  AwayGuardController,
  consoleSessionLocked,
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
    const realMacLocked =
      '      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kSCSecuritySessionID"=100020,"kCGSSessionSystemSafeBoot"=No,"kCGSessionLoginDoneKey"=Yes,"kCGSSessionIDKey"=257,"kCGSSessionUserNameKey"="alice","kCGSSessionGroupIDKey"=20,"CGSSessionUniqueSessionUUID"="4B56C507-5A3E-4E90-89AA-A2F3E54EDC97","CGSSessionScreenLockedTime"=1797192008,"kCGSessionLongUserNameKey"="alice","CGSSessionScreenIsLocked"=Yes,"kCGSSessionAuditIDKey"=100020,"kCGSSessionSecureInputPID"=624,"kCGSSessionLoginwindowSafeLogin"=No,"kCGSSessionUserIDKey"=501})';
    expect(consoleSessionLocked(realMacLocked, 501)).toBe(true);
    expect(consoleSessionLocked(realMacLocked.replace(',"CGSSessionScreenIsLocked"=Yes', ''), 501)).toBe(false);
  });

  it('releases display-awake immediately when screenLockedNow arrives during an in-flight lockCover', async () => {
    let finishLock!: () => void;
    const { state, guard } = setup({
      lockAndHideMasks: () => new Promise<void>((resolve) => {
        finishLock = resolve;
      }),
    });
    await guard.activate();
    expect(state.awake).toBe(true);
    const locking = guard.lockCover('lock-key');
    await Promise.resolve();
    guard.screenLockedNow();
    expect(state.awake).toBe(false);
    finishLock();
    await locking;
    expect(guard.masked).toBe(false);
  });

  it('skips showMasks when screenLockedNow cancels a queued show() and allows an immediate replacement cover', async () => {
    const first = setup();
    const cancelled = first.guard.coverRemoteExit();
    expect(first.guard.masked).toBe(true);
    first.guard.screenLockedNow();
    expect(first.guard.masked).toBe(false);
    await expect(cancelled).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(first.state.events).toEqual(['hide']);

    const resolvers: Array<() => void> = [];
    const second = setup({
      showMasks: () =>
        new Promise<void>((resolve) => {
          resolvers.push(() => {
            second.state.events.push('show');
            resolve();
          });
        }),
    });
    second.state.enabled = false;
    const dropped = second.guard.activate();
    second.guard.screenLockedNow();
    const replacement = second.guard.coverRemoteExit();
    await expect(dropped).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(resolvers).toHaveLength(1);
    resolvers[0]();
    await expect(replacement).resolves.toBeUndefined();
    expect(second.guard.inputShielded).toBe(true);
    expect(second.state.events).toEqual(['hide', 'show']);
    expect(second.state.awake).toBe(true);
    await second.away(AWAY_GUARD_PREVIEW_MS + AWAY_MS);
    expect(second.guard.inputShielded).toBe(true);
    expect(second.state.awake).toBe(true);

    const third = setup();
    third.state.enabled = false;
    const droppedSync = third.guard.coverRemoteExit();
    third.guard.screenLockedNow();
    const replacementSync = third.guard.coverRemoteExit();
    await expect(droppedSync).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    await expect(replacementSync).resolves.toBeUndefined();
    expect(third.guard.inputShielded).toBe(true);
    expect(third.state.events).toEqual(['hide', 'show']);
    expect(third.state.awake).toBe(true);
  });

  it('ignores a stale showMasks() rejection after screenLockedNow cancels evaluate() and a replacement cover starts', async () => {
    let rejectStale!: (error: Error) => void;
    let resolveReplacement!: () => void;
    let calls = 0;
    const notifyFailure = vi.fn();
    const { state, guard, away } = setup({
      notifyFailure,
      showMasks: () => {
        calls++;
        if (calls === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejectStale = reject;
          });
        }
        return new Promise<void>((resolve) => {
          resolveReplacement = () => {
            state.events.push('show');
            resolve();
          };
        });
      },
    });

    const staleTick = away(AWAY_MS);
    await Promise.resolve();
    await Promise.resolve();
    expect(rejectStale).toBeDefined();

    guard.screenLockedNow();
    const replacement = guard.coverRemoteExit();
    await Promise.resolve();
    await Promise.resolve();
    expect(resolveReplacement).toBeDefined();

    rejectStale(new Error('DESKTOP_ACCESSIBILITY_REQUIRED'));
    await staleTick;
    expect(guard.masked).toBe(true);
    expect(notifyFailure).not.toHaveBeenCalled();

    resolveReplacement();
    await expect(replacement).resolves.toBeUndefined();
    expect(guard.inputShielded).toBe(true);
    expect(state.awake).toBe(true);
    expect(state.events).toEqual(['hide', 'show']);
    expect(notifyFailure).not.toHaveBeenCalled();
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
