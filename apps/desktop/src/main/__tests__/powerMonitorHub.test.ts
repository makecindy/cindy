import { EventEmitter } from 'node:events';
import { powerMonitor } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn(async () => ({ stdout: 'unlocked', stderr: '' })));
const loggerErrorSpy = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...child, execFile: Object.assign(vi.fn(), { [promisify.custom]: execFileMock }) };
});
vi.mock('../logger.js', async (original) => {
  const actual = await original<typeof import('../logger.js')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const base = actual.createLogger(scope);
      if (scope !== 'power-monitor-hub') return base;
      return { ...base, error: loggerErrorSpy };
    },
  };
});

import {
  installMacFullscreenDesyncRecovery,
  type MacFullscreenRecoveryWindow,
} from '../macFullscreenRecovery';
import {
  isDesktopScreenLocked,
  resetDesktopInputGuardStateForTests,
  seedDesktopScreenLocked,
} from '../mcp-integrations/computer.desktop';
import {
  createSharedPowerMonitorAdapter,
  onPowerMonitorEvent,
  type PowerMonitorEventName,
  type PowerMonitorEventSource,
} from '../powerMonitorHub';
import { installPowerEventDiagnostics } from '../powerWakeDiagnostics';
import { disposeMacLockObserver, readDesktopLockState } from '../remote-desktop/inputHost';
import { installVoiceInputPowerRelease } from '../voice-input/powerReleaseNotifier';

function createFakeMacWindow() {
  const emitter = new EventEmitter();
  const win = Object.assign(emitter, {
    isDestroyed: () => false,
    isFullScreen: () => false,
    isSimpleFullScreen: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    setFullScreen: vi.fn(),
  }) as unknown as MacFullscreenRecoveryWindow;
  return { emitter, win };
}

describe('shared powerMonitor event hub', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    disposeMacLockObserver();
    resetDesktopInputGuardStateForTests();
    powerMonitor.removeAllListeners();
    loggerErrorSpy.mockReset();
    vi.restoreAllMocks();
  });

  it('keeps native powerMonitor listenerCount <= 1 per event across independent main-process modules', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });

    const diagLogger = { info: vi.fn(), warn: vi.fn() };
    const voiceBroadcast = vi.fn();
    const fullscreenWindow = createFakeMacWindow();
    const screenEmitter = new EventEmitter();
    const appEmitter = new EventEmitter();

    const stopDiag = installPowerEventDiagnostics({
      powerMonitor,
      now: () => 1_000,
      logger: diagLogger,
    });
    const stopVoice = installVoiceInputPowerRelease({
      powerMonitor,
      broadcast: voiceBroadcast,
      logger: { debug: vi.fn() },
    });
    const stopFullscreen = installMacFullscreenDesyncRecovery(fullscreenWindow.win, {
      platform: 'darwin',
      powerMonitor,
      screen: {
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
        on: (event, listener) => screenEmitter.on(event, listener),
        removeListener: (event, listener) => screenEmitter.removeListener(event, listener),
      },
      app: {
        on: (event, listener) => appEmitter.on(event, listener),
        removeListener: (event, listener) => appEmitter.removeListener(event, listener),
      },
    });

    seedDesktopScreenLocked(false);
    await readDesktopLockState();

    expect(powerMonitor.listenerCount('unlock-screen')).toBe(1);
    expect(powerMonitor.listenerCount('lock-screen')).toBe(1);
    expect(powerMonitor.listenerCount('resume')).toBe(1);
    expect(powerMonitor.listenerCount('suspend')).toBe(1);
    expect(powerMonitor.listenerCount('user-did-become-active')).toBe(1);
    expect(powerMonitor.listenerCount('user-did-resign-active')).toBe(1);

    powerMonitor.emit('lock-screen');
    expect(diagLogger.info).toHaveBeenCalledWith('screen locked');
    expect(voiceBroadcast).toHaveBeenCalledTimes(1);
    expect(isDesktopScreenLocked()).toBe(true);

    powerMonitor.emit('unlock-screen');
    expect(diagLogger.info).toHaveBeenCalledWith('screen unlocked');
    expect(isDesktopScreenLocked()).toBe(false);

    stopDiag();
    stopVoice();
    stopFullscreen();
    disposeMacLockObserver();

    // Only computer.desktop remains subscribed to lock-screen / unlock-screen;
    // all other events have detached completely back to 0 native listeners.
    expect(powerMonitor.listenerCount('resume')).toBe(0);
    expect(powerMonitor.listenerCount('suspend')).toBe(0);
    expect(powerMonitor.listenerCount('user-did-become-active')).toBe(0);
    expect(powerMonitor.listenerCount('user-did-resign-active')).toBe(0);
    expect(powerMonitor.listenerCount('lock-screen')).toBe(1);
    expect(powerMonitor.listenerCount('unlock-screen')).toBe(1);
  });

  it('supports >10 subscribers per event without MaxListenersExceededWarning and detaches to 0 on full disposal', async () => {
    const emitter = new EventEmitter();
    expect(emitter.getMaxListeners()).toBe(10);

    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      const events: PowerMonitorEventName[] = [
        'unlock-screen',
        'lock-screen',
        'resume',
        'suspend',
      ];
      const counts = new Map<PowerMonitorEventName, number>();
      const stops: Array<() => void> = [];

      for (const event of events) {
        counts.set(event, 0);
        for (let i = 0; i < 15; i++) {
          stops.push(
            onPowerMonitorEvent(
              event,
              () => {
                counts.set(event, (counts.get(event) ?? 0) + 1);
              },
              { source: emitter },
            ),
          );
        }
        expect(emitter.listenerCount(event)).toBe(1);
      }

      // Node delivers EventEmitter MaxListenersExceededWarning asynchronously via nextTick.
      await new Promise<void>((resolve) => process.nextTick(resolve));

      for (const event of events) {
        emitter.emit(event);
        expect(counts.get(event)).toBe(15);
      }

      // Calling dispose twice must be idempotent and never throw.
      for (const stop of stops) {
        stop();
        stop();
      }

      for (const event of events) {
        expect(emitter.listenerCount(event)).toBe(0);
      }

      expect(warnings.filter((w) => w.name === 'MaxListenersExceededWarning')).toHaveLength(0);
    } finally {
      process.removeListener('warning', onWarning);
    }
  });

  it('treats duplicate subscriptions of the same callback independently', () => {
    const emitter = new EventEmitter();
    const calls: number[] = [];
    const sharedFn = () => {
      calls.push(1);
    };

    const stopFirst = onPowerMonitorEvent('unlock-screen', sharedFn, { source: emitter });
    const stopSecond = onPowerMonitorEvent('unlock-screen', sharedFn, { source: emitter });
    expect(emitter.listenerCount('unlock-screen')).toBe(1);

    emitter.emit('unlock-screen');
    expect(calls).toHaveLength(2);

    // Disposing the first registration (even twice) must leave the second active.
    stopFirst();
    stopFirst();
    expect(emitter.listenerCount('unlock-screen')).toBe(1);

    emitter.emit('unlock-screen');
    expect(calls).toHaveLength(3);

    stopSecond();
    expect(emitter.listenerCount('unlock-screen')).toBe(0);

    emitter.emit('unlock-screen');
    expect(calls).toHaveLength(3);
  });

  it('isolates throwing subscribers so remaining subscribers still execute', () => {
    const emitter = new EventEmitter();
    const order: string[] = [];
    const reported: Array<{ event: PowerMonitorEventName; message: string }> = [];

    const stop1 = onPowerMonitorEvent('unlock-screen', () => order.push('first'), {
      source: emitter,
    });
    const stop2 = onPowerMonitorEvent(
      'unlock-screen',
      () => {
        order.push('throwing');
        throw new Error('subscriber boom');
      },
      {
        source: emitter,
        onError: (err, event) => {
          reported.push({ event, message: err instanceof Error ? err.message : String(err) });
        },
      },
    );
    const stop3 = onPowerMonitorEvent('unlock-screen', () => order.push('third'), {
      source: emitter,
    });

    expect(() => emitter.emit('unlock-screen')).not.toThrow();
    expect(order).toEqual(['first', 'throwing', 'third']);
    expect(reported).toEqual([{ event: 'unlock-screen', message: 'subscriber boom' }]);

    stop1();
    stop2();
    stop3();
    expect(emitter.listenerCount('unlock-screen')).toBe(0);
  });

  it('continues dispatching even if onError or the default logger throws', () => {
    const emitter = new EventEmitter();
    const order: string[] = [];
    const subscriberError = new Error('subscriber boom');
    const reporterError = new Error('reporter boom');

    const stop1 = onPowerMonitorEvent(
      'resume',
      () => {
        order.push('throwing-with-bad-reporter');
        throw subscriberError;
      },
      {
        source: emitter,
        onError: () => {
          throw reporterError;
        },
      },
    );
    const stop2 = onPowerMonitorEvent('resume', () => order.push('after-bad-reporter'), {
      source: emitter,
    });

    expect(() => emitter.emit('resume')).not.toThrow();
    expect(order).toEqual(['throwing-with-bad-reporter', 'after-bad-reporter']);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      "powerMonitor 'resume' error reporter failed",
      { error: subscriberError, reportError: reporterError },
    );

    stop1();
    stop2();

    // Also verify default logger throwing falls back to console.error without aborting dispatch.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loggerError = new Error('logger boom');
    loggerErrorSpy.mockImplementationOnce(() => {
      throw loggerError;
    });
    const order2: string[] = [];
    const stop3 = onPowerMonitorEvent(
      'resume',
      () => {
        order2.push('throwing-default-logger');
        throw subscriberError;
      },
      { source: emitter },
    );
    const stop4 = onPowerMonitorEvent('resume', () => order2.push('after-bad-logger'), {
      source: emitter,
    });

    expect(() => emitter.emit('resume')).not.toThrow();
    expect(order2).toEqual(['throwing-default-logger', 'after-bad-logger']);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "[power-monitor-hub] 'resume' listener failed and logger threw",
      subscriberError,
      loggerError,
    );

    stop3();
    stop4();
    expect(emitter.listenerCount('resume')).toBe(0);
  });

  it('handles mid-dispatch unsubscribe and subscribe safely without invoking disposed or late listeners', () => {
    const emitter = new EventEmitter();
    const order: string[] = [];
    let stopSecond!: () => void;
    const lateStops: Array<() => void> = [];

    const stopFirst = onPowerMonitorEvent(
      'resume',
      () => {
        order.push('first');
        stopSecond();
        lateStops.push(
          onPowerMonitorEvent('resume', () => order.push('late'), { source: emitter }),
        );
      },
      { source: emitter },
    );
    stopSecond = onPowerMonitorEvent('resume', () => order.push('second'), { source: emitter });

    emitter.emit('resume');
    expect(order).toEqual(['first']);
    expect(emitter.listenerCount('resume')).toBe(1);

    stopFirst();
    emitter.emit('resume');
    expect(order).toEqual(['first', 'late']);

    for (const stop of lateStops) stop();
    expect(emitter.listenerCount('resume')).toBe(0);
  });

  it('provides an EventEmitter-compatible shared adapter that shares one native listener with direct subscribers', () => {
    const emitter = new EventEmitter();
    const adapter = createSharedPowerMonitorAdapter({ source: emitter });
    const events: string[] = [];

    const directStop = onPowerMonitorEvent('lock-screen', () => events.push('direct'), {
      source: emitter,
    });
    const onLock = () => events.push('adapter');
    adapter.on('lock-screen', onLock);
    adapter.on('lock-screen', onLock);

    expect(emitter.listenerCount('lock-screen')).toBe(1);
    emitter.emit('lock-screen');
    expect(events).toEqual(['direct', 'adapter', 'adapter']);

    adapter.removeListener('lock-screen', onLock);
    emitter.emit('lock-screen');
    expect(events).toEqual(['direct', 'adapter', 'adapter', 'direct', 'adapter']);

    adapter.off('lock-screen', onLock);
    directStop();
    expect(emitter.listenerCount('lock-screen')).toBe(0);
  });

  it('recovers cleanly after an external removeAllListeners() without leaking stale subscribers', () => {
    const emitter = new EventEmitter();
    const stale = vi.fn();
    const fresh = vi.fn();

    const stopStale = onPowerMonitorEvent('lock-screen', stale, { source: emitter });
    expect(emitter.listenerCount('lock-screen')).toBe(1);

    // Simulates test teardown wiping the EventEmitter directly.
    emitter.removeAllListeners();
    expect(emitter.listenerCount('lock-screen')).toBe(0);

    const stopFresh = onPowerMonitorEvent('lock-screen', fresh, { source: emitter });
    expect(emitter.listenerCount('lock-screen')).toBe(1);

    // Disposing the pre-reset handle must not detach the post-reset listener.
    stopStale();
    expect(emitter.listenerCount('lock-screen')).toBe(1);

    emitter.emit('lock-screen');
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenCalledTimes(1);

    stopFresh();
    expect(emitter.listenerCount('lock-screen')).toBe(0);
  });

  it('does not cache a zombie channel if source.on throws on first attach and handles null sources', () => {
    let shouldThrow = true;
    const listeners = new Map<string, () => void>();
    const flakySource: PowerMonitorEventSource = {
      on(event, listener) {
        if (shouldThrow) throw new Error('powerMonitor not ready');
        listeners.set(event, listener);
      },
      removeListener(event) {
        listeners.delete(event);
      },
    };

    expect(() =>
      onPowerMonitorEvent('suspend', () => {}, { source: flakySource }),
    ).toThrow('powerMonitor not ready');

    shouldThrow = false;
    const fired = vi.fn();
    const stop = onPowerMonitorEvent('suspend', fired, { source: flakySource });
    listeners.get('suspend')?.();
    expect(fired).toHaveBeenCalledTimes(1);

    stop();
    expect(listeners.size).toBe(0);

    const noopStop = onPowerMonitorEvent('suspend', vi.fn(), { source: null });
    expect(() => noopStop()).not.toThrow();
  });
});
