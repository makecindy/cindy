import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({ powerSaveBlocker: {} }));

import { KeepAwakeController, type PowerSaveBlockerBackend } from '../power-blocker';

function makeBackend() {
  const started = new Set<number>();
  let nextId = 1;
  const backend: PowerSaveBlockerBackend = {
    start: vi.fn((_type) => {
      const id = nextId++;
      started.add(id);
      return id;
    }),
    stop: vi.fn((id) => {
      started.delete(id);
    }),
    isStarted: vi.fn((id) => started.has(id)),
  };
  return { backend, started };
}

describe('KeepAwakeController', () => {
  it.each([false, true])('applies independent policies on AC and battery when AC is set to %s', (ac) => {
    const { backend } = makeBackend();
    const controller = new KeepAwakeController(backend);
    controller.apply(ac, !ac);
    expect(controller.active).toBe(ac);
    controller.setOnBattery(true);
    expect(controller.active).toBe(!ac);
    controller.setOnBattery(true);
    controller.setOnBattery(false);
    expect(controller.active).toBe(ac);
    expect(backend.start).toHaveBeenCalledTimes(ac ? 2 : 1);
    expect(backend.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps the legacy strategy on battery and preserves privacy across power changes', () => {
    const { backend } = makeBackend();
    const controller = new KeepAwakeController(backend);
    controller.setOnBattery(true);
    controller.apply(true);
    expect(controller.active).toBe(true);
    controller.setPrivacyScreen(true);
    controller.apply(true, false);
    controller.setOnBattery(false);
    controller.setOnBattery(true);
    expect(backend.start).toHaveBeenCalledTimes(1);
    expect(backend.stop).not.toHaveBeenCalled();
    controller.setPrivacyScreen(false);
    expect(controller.active).toBe(false);
  });

  it.each([false, true])('隐私屏开着时不休眠,关掉后恢复用户自己的选择(用户开着=%s)', (user) => {
    const { backend } = makeBackend();
    const c = new KeepAwakeController(backend);
    c.apply(user);
    c.setPrivacyScreen(true);
    expect(c.active).toBe(true);
    c.apply(false);
    expect(c.active).toBe(true);
    c.apply(user);
    c.setPrivacyScreen(false);
    expect(c.active).toBe(user);
    expect(backend.start).toHaveBeenCalledTimes(1);
  });
  it('apply(true) 启动一个 prevent-app-suspension blocker,重复 apply(true) 幂等', () => {
    const { backend } = makeBackend();
    const c = new KeepAwakeController(backend);

    expect(c.active).toBe(false);
    c.apply(true);
    expect(c.active).toBe(true);
    expect(backend.start).toHaveBeenCalledTimes(1);
    expect(backend.start).toHaveBeenCalledWith('prevent-app-suspension');

    c.apply(true);
    expect(backend.start).toHaveBeenCalledTimes(1);
  });

  it('apply(false) 停止 blocker;重复 apply(false) 幂等', () => {
    const { backend } = makeBackend();
    const c = new KeepAwakeController(backend);

    c.apply(true);
    c.apply(false);
    expect(c.active).toBe(false);
    expect(backend.stop).toHaveBeenCalledTimes(1);

    c.apply(false);
    expect(backend.stop).toHaveBeenCalledTimes(1);
  });

  it('off→on→off→on 循环每次都重新 start,不泄漏旧 blocker', () => {
    const { backend } = makeBackend();
    const c = new KeepAwakeController(backend);

    c.apply(true);
    c.apply(false);
    c.apply(true);
    expect(backend.start).toHaveBeenCalledTimes(2);
    expect(backend.stop).toHaveBeenCalledTimes(1);
    expect(c.active).toBe(true);
  });
});
