import { describe, expect, it, vi } from 'vitest';

import {
  installPowerEventDiagnostics,
  installWindowResponsivenessDiagnostics,
  type PowerMonitorLike,
  type ResponsivenessWindowLike,
} from '../powerWakeDiagnostics';
import { createSendDiagnosticPowerContext } from '../remote-agent/sendDiagnostics';

function createEmitter<E extends string>() {
  const listeners = new Map<E, Array<() => void>>();
  return {
    on(event: E, listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return this;
    },
    emit(event: E) {
      for (const cb of listeners.get(event) ?? []) cb();
    },
  };
}

describe('installPowerEventDiagnostics', () => {
  it('suspend→resume 记录睡眠时长', () => {
    const pm = createEmitter<'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'>();
    const logger = { info: vi.fn(), warn: vi.fn() };
    let nowMs = 1_000;
    installPowerEventDiagnostics({
      powerMonitor: pm as PowerMonitorLike,
      now: () => nowMs,
      logger,
    });

    pm.emit('suspend');
    nowMs += 90_000;
    pm.emit('resume');

    expect(logger.info).toHaveBeenCalledWith('system suspend');
    expect(logger.info).toHaveBeenCalledWith('system resume', { sleptMs: 90_000 });
  });

  it('没有配对 suspend 的 resume 不携带 sleptMs;再次 resume 不复用旧起点', () => {
    const pm = createEmitter<'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'>();
    const logger = { info: vi.fn(), warn: vi.fn() };
    let nowMs = 0;
    installPowerEventDiagnostics({
      powerMonitor: pm as PowerMonitorLike,
      now: () => nowMs,
      logger,
    });

    pm.emit('resume');
    expect(logger.info).toHaveBeenCalledWith('system resume', {});

    pm.emit('suspend');
    nowMs += 10_000;
    pm.emit('resume');
    logger.info.mockClear();
    nowMs += 5_000;
    pm.emit('resume');
    expect(logger.info).toHaveBeenCalledWith('system resume', {});
  });

  it('tracks the existing suspend and resume events and the signals after each wake', () => {
    const pm = createEmitter<'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'>();
    const context = createSendDiagnosticPowerContext();
    expect(context.snapshot(0)).toMatchObject({ powerState: 'unobserved' });
    context.start();
    let now = 100;
    installPowerEventDiagnostics({
      powerMonitor: pm, now: () => now, onPowerEvent: context.notePower, logger: { info: vi.fn(), warn: vi.fn() },
    });
    pm.emit('suspend');
    expect(context.snapshot(130)).toMatchObject({ powerState: 'suspended', sinceSuspendMs: 30 });
    now = 200;
    pm.emit('resume');
    expect(context.snapshot(225)).toMatchObject({
      powerState: 'awake', sinceSuspendMs: 125, sinceResumeMs: 25,
      networkChangedSinceResume: false, relayOnlineSinceResume: false,
    });
    context.noteConnectivity('network-changed');
    expect(context.snapshot(230)).toMatchObject({ networkChangedSinceResume: true, relayOnlineSinceResume: false });
    context.noteConnectivity('relay-online');
    expect(context.snapshot(231)).toMatchObject({ networkChangedSinceResume: true, relayOnlineSinceResume: true });
    now = 250;
    pm.emit('resume');
    expect(context.snapshot(256)).toMatchObject({
      sinceSuspendMs: 156, sinceResumeMs: 6, networkChangedSinceResume: false, relayOnlineSinceResume: false,
    });
  });

  it('keeps native power event reporting when the send diagnostic observer throws', () => {
    const pm = createEmitter<'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'>();
    const logger = { info: vi.fn(), warn: vi.fn() };
    const observer = vi.fn(() => { throw new Error('diagnostics unavailable'); });
    let now = 100;
    installPowerEventDiagnostics({ powerMonitor: pm, now: () => now, logger, onPowerEvent: observer });
    pm.emit('suspend');
    now = 250;
    pm.emit('resume');
    expect(logger.info.mock.calls).toEqual([['system suspend'], ['system resume', { sleptMs: 150 }]]);
    expect(observer.mock.calls).toEqual([['suspend', 100], ['resume', 250]]);
  });

  it('lock/unlock 事件各记一条', () => {
    const pm = createEmitter<'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'>();
    const logger = { info: vi.fn(), warn: vi.fn() };
    installPowerEventDiagnostics({ powerMonitor: pm as PowerMonitorLike, logger });

    pm.emit('lock-screen');
    pm.emit('unlock-screen');
    expect(logger.info).toHaveBeenCalledWith('screen locked');
    expect(logger.info).toHaveBeenCalledWith('screen unlocked');
  });
});

describe('installWindowResponsivenessDiagnostics', () => {
  function createWindow() {
    const emitter = createEmitter<'unresponsive' | 'responsive'>();
    let destroyed = false;
    const win: ResponsivenessWindowLike & { emit: (e: 'unresponsive' | 'responsive') => void; destroy: () => void } = {
      on: (event, listener) => emitter.on(event, listener),
      isDestroyed: () => destroyed,
      emit: (e) => emitter.emit(e),
      destroy: () => {
        destroyed = true;
      },
    };
    return win;
  }

  it('unresponsive 记 ERROR,responsive 记恢复并带卡死时长', () => {
    const win = createWindow();
    const logger = { error: vi.fn(), info: vi.fn() };
    let nowMs = 0;
    installWindowResponsivenessDiagnostics(win, { label: 'main', now: () => nowMs, logger });

    win.emit('unresponsive');
    nowMs += 7_500;
    win.emit('responsive');

    expect(logger.error).toHaveBeenCalledWith('window unresponsive: label=main');
    expect(logger.info).toHaveBeenCalledWith('window responsive again: label=main stuckMs=7500');
  });

  it('没有配对 unresponsive 的 responsive 不带 stuckMs', () => {
    const win = createWindow();
    const logger = { error: vi.fn(), info: vi.fn() };
    installWindowResponsivenessDiagnostics(win, { label: 'main', logger });

    win.emit('responsive');
    expect(logger.info).toHaveBeenCalledWith('window responsive again: label=main');
  });

  it('窗口已销毁时不再记日志', () => {
    const win = createWindow();
    const logger = { error: vi.fn(), info: vi.fn() };
    installWindowResponsivenessDiagnostics(win, { label: 'main', logger });

    win.destroy();
    win.emit('unresponsive');
    win.emit('responsive');
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });
});
