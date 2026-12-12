import { describe, it, expect, beforeEach, vi } from 'vitest';

const logSpies = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: logSpies.warn,
    error: vi.fn(),
    fatal: vi.fn(),
  }),
}));

import {
  setBusyProbe,
  currentBusy,
  helloBusy,
  pollBusyChange,
  resetBusyDedupe,
  __testing,
} from '../device-link/busyReporter';

beforeEach(() => {
  __testing.reset();
  logSpies.warn.mockClear();
});

describe('busyReporter', () => {
  it('无 probe → currentBusy=false', () => {
    expect(currentBusy()).toBe(false);
  });

  it('pollBusyChange:仅在与基线翻转时返回新值,否则 null(dedupe)', () => {
    let busy = false;
    setBusyProbe(() => busy);
    expect(pollBusyChange()).toBeNull();
    busy = true;
    expect(pollBusyChange()).toBe(true);
    expect(pollBusyChange()).toBeNull();
    busy = false;
    expect(pollBusyChange()).toBe(false);
  });

  it('helloBusy:返回当前 busy 并把它设成 dedupe 基线', () => {
    setBusyProbe(() => true);
    expect(helloBusy()).toBe(true);
    expect(__testing.getLastReported()).toBe(true);
  });

  it('[New-F] turn 进行中重连:hello 报 busy=true,轮询不会误判「未变化」', () => {
    let busy = true;
    setBusyProbe(() => busy);
    expect(pollBusyChange()).toBe(true);
    expect(__testing.getLastReported()).toBe(true);

    expect(helloBusy()).toBe(true);
    expect(__testing.getLastReported()).toBe(true);

    expect(pollBusyChange()).toBeNull();
    busy = false;
    expect(pollBusyChange()).toBe(false);
  });

  it('[New-F] 反向:turn 已结束时重连,hello 报 false 并同步基线,后续 busy 能正常上报', () => {
    let busy = true;
    setBusyProbe(() => busy);
    pollBusyChange();
    busy = false;

    expect(helloBusy()).toBe(false);
    expect(__testing.getLastReported()).toBe(false);

    busy = true;
    expect(pollBusyChange()).toBe(true);
  });

  it('resetBusyDedupe:基线清回 false', () => {
    setBusyProbe(() => true);
    helloBusy();
    expect(__testing.getLastReported()).toBe(true);
    resetBusyDedupe();
    expect(__testing.getLastReported()).toBe(false);
  });
});

describe('busyReporter · probe 不可用(issue #1358)', () => {
  const boundaryError = () =>
    new Error('[PRECONDITION_FAILED] App session is switching; retry after the owner boundary settles.');

  it('pollBusyChange 不外抛,返回 null(不上报)', () => {
    setBusyProbe(() => {
      throw boundaryError();
    });
    expect(() => pollBusyChange()).not.toThrow();
    expect(pollBusyChange()).toBeNull();
  });

  it('probe 抛错时基线保持不动 —— 不退化成「不忙」', () => {
    let probe: () => boolean = () => true;
    setBusyProbe(() => probe());
    expect(pollBusyChange()).toBe(true);
    expect(__testing.getLastReported()).toBe(true);

    probe = () => {
      throw boundaryError();
    };
    expect(pollBusyChange()).toBeNull();
    expect(__testing.getLastReported()).toBe(true);
  });

  it('probe 恢复后照常工作:未错过的翻转仍会上报', () => {
    let probe: () => boolean = () => {
      throw boundaryError();
    };
    setBusyProbe(() => probe());
    expect(pollBusyChange()).toBeNull();
    expect(__testing.getLastReported()).toBe(false);

    probe = () => true;
    expect(pollBusyChange()).toBe(true);
    expect(__testing.getLastReported()).toBe(true);
  });

  it('同一段连续失败只记一条 warn,probe 恢复后重新武装', () => {
    let probe: () => boolean = () => {
      throw boundaryError();
    };
    setBusyProbe(() => probe());
    pollBusyChange();
    pollBusyChange();
    pollBusyChange();
    expect(logSpies.warn).toHaveBeenCalledTimes(1);

    probe = () => true;
    expect(pollBusyChange()).toBe(true);
    probe = () => {
      throw boundaryError();
    };
    pollBusyChange();
    expect(logSpies.warn).toHaveBeenCalledTimes(2);
  });

  it('换 probe 会重置失败日志抑制 —— 新一段的首条 warn 不被上一段吃掉', () => {
    const throwing = () => {
      throw boundaryError();
    };
    setBusyProbe(throwing);
    pollBusyChange();
    expect(logSpies.warn).toHaveBeenCalledTimes(1);

    setBusyProbe(null);
    setBusyProbe(throwing);
    pollBusyChange();
    expect(logSpies.warn).toHaveBeenCalledTimes(2);
  });

  it('currentBusy / helloBusy 在 probe 不可用时按 false,且能自我纠正', () => {
    let probe: () => boolean = () => {
      throw boundaryError();
    };
    setBusyProbe(() => probe());
    expect(currentBusy()).toBe(false);
    expect(helloBusy()).toBe(false);
    expect(__testing.getLastReported()).toBe(false);

    probe = () => true;
    expect(pollBusyChange()).toBe(true);
  });
});
