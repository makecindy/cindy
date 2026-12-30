import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MacModifierShortcutListener } from '../MacModifierShortcutListener.js';

const mocks = vi.hoisted(() => {
  const pendingCompilations: Array<(error?: Error) => void> = [];
  const execFile = vi.fn((
    _file: string,
    _args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    pendingCompilations.push((error?: Error) => callback(error ?? null, '', ''));
  });
  const kill = vi.fn();
  const spawnedChildren: Array<Map<string, (...args: unknown[]) => void>> = [];
  const stdoutDataHandlers: Array<(chunk: string) => void> = [];
  const spawn = vi.fn(() => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    spawnedChildren.push(handlers);
    return {
      kill,
      killed: false,
      stdout: {
        setEncoding: vi.fn(),
        on: vi.fn((event: string, callback: (chunk: string) => void) => {
          if (event === 'data') stdoutDataHandlers.push(callback);
        }),
      },
      stderr: { setEncoding: vi.fn(), on: vi.fn() },
      on: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
        handlers.set(event, callback);
      }),
    };
  });
  return { pendingCompilations, execFile, spawn, kill, spawnedChildren, stdoutDataHandlers };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => '/tmp/cindy-listener-race-test'),
    getAppPath: vi.fn(() => '/tmp/cindy-listener-race-test/app'),
  },
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  execFile: mocks.execFile,
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn((target: string) => !String(target).endsWith('xdt-macos-modifier-shortcut-listener')),
    statSync: vi.fn(() => ({ mtimeMs: 0 })),
    mkdirSync: vi.fn(),
    chmodSync: vi.fn(),
  },
}));

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('MacModifierShortcutListener start race', () => {
  beforeEach(() => {
    mocks.pendingCompilations.length = 0;
    mocks.execFile.mockClear();
    mocks.spawn.mockClear();
    mocks.kill.mockClear();
    mocks.spawnedChildren.length = 0;
    mocks.stdoutDataHandlers.length = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('does not spawn a helper when the start is stopped while the dev helper is still compiling', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });

    const starting = listener.startKeyCapture();
    await flush();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.pendingCompilations).toHaveLength(1);

    listener.stop();

    mocks.pendingCompilations[0]();
    const result = await starting;

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false });
  });

  it('announces release of a registered hotkey when its helper exits after stop', async () => {
    const onReleased = vi.fn();
    const listener = new MacModifierShortcutListener({
      registeredHotKey: true, onTrigger: vi.fn(), onRegisteredHotKeyReleased: onReleased,
    });
    const starting = listener.setShortcut({
      code: 'KeyU', key: 'u', modifiers: { ctrl: true, alt: true, shift: false, meta: false, fn: false },
    });
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    mocks.stdoutDataHandlers[0]('{"type":"ready"}\n');
    await expect(starting).resolves.toMatchObject({ ok: true });
    listener.stop();
    expect(onReleased).not.toHaveBeenCalled();
    mocks.spawnedChildren[0].get('exit')?.(null, 'SIGTERM');
    expect(onReleased).toHaveBeenCalledOnce();
  });

  it('only spawns for the latest start when two starts overlap', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = listener.startKeyCapture();
      await flush();
      const second = listener.startKeyCapture();
      await flush();
      expect(mocks.pendingCompilations).toHaveLength(2);

      mocks.pendingCompilations[0]();
      await expect(first).resolves.toMatchObject({ ok: false });
      expect(mocks.spawn).not.toHaveBeenCalled();

      mocks.pendingCompilations[1]();
      await flush();
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');
      await expect(second).resolves.toMatchObject({ ok: true });

      vi.advanceTimersByTime(1_500);
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally {
      try {
        listener.stop();
        mocks.spawnedChildren[0]?.get('exit')?.(null, 'SIGTERM');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('reports a superseded start when the spawned helper is killed by stop before it reports ready', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });

    const starting = listener.startKeyCapture();
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.spawnedChildren).toHaveLength(1);

    listener.stop();
    expect(mocks.kill).toHaveBeenCalled();

    mocks.spawnedChildren[0].get('exit')?.(null, 'SIGTERM');

    await expect(starting).resolves.toMatchObject({ ok: false, superseded: true });
  });

  it('reports a superseded start when a killed helper reports ready late', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });

    const starting = listener.startKeyCapture();
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    listener.stop();

    mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');

    await expect(starting).resolves.toMatchObject({ ok: false, superseded: true });
    expect(listener.isReady()).toBe(false);
  });

  it('does not accept a spawned-but-not-ready capture child as a working listener', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });

    const capture = listener.startKeyCapture();
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(listener.isRunning()).toBe(true);
    expect(listener.isReady()).toBe(false);

    listener.releaseShortcutKeepingCapture();

    const setting = listener.setShortcut({
      trigger: 'modifier',
      code: 'AltRight',
      key: 'Alt',
      modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
    } as never);

    mocks.spawnedChildren[0].get('exit')?.(3, null);

    await expect(setting).resolves.toMatchObject({ ok: false });
    await expect(capture).resolves.toMatchObject({ ok: false });
  });

  it('accepts the preserved capture child once the in-flight start reports ready', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });

    const capture = listener.startKeyCapture();
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    listener.releaseShortcutKeepingCapture();

    const setting = listener.setShortcut({
      trigger: 'modifier',
      code: 'AltRight',
      key: 'Alt',
      modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
    } as never);

    mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');

    await expect(setting).resolves.toMatchObject({ ok: true });
    await expect(capture).resolves.toMatchObject({ ok: true });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    listener.stop();
    mocks.spawnedChildren[0].get('exit')?.(null, 'SIGTERM');
  });

  it('reports a superseded start when the dev helper compilation fails after the start was stopped', async () => {
    const listener = new MacModifierShortcutListener({ onTrigger: vi.fn() });

    const starting = listener.startKeyCapture();
    await flush();
    listener.stop();

    mocks.pendingCompilations[0](new Error('swiftc failed'));

    await expect(starting).resolves.toMatchObject({ ok: false, superseded: true });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('maps bare function-key snapshots to start/tap and releases an active press on helper exit', async () => {
    const onTrigger = vi.fn();
    const listener = new MacModifierShortcutListener({ onTrigger });
    const shortcut = {
      trigger: 'keyboard',
      code: 'F24',
      key: 'F24',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    } as const;

    const starting = listener.setShortcut(shortcut);
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');
    await expect(starting).resolves.toMatchObject({ ok: true });

    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":[]}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'tap']);

    onTrigger.mockClear();
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24","ShiftLeft"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":[]}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);

    onTrigger.mockClear();
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["ShiftLeft"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["ShiftLeft","Function:F24"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24"]}\n');
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":[]}\n');
    expect(onTrigger).not.toHaveBeenCalled();

    onTrigger.mockClear();
    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24"]}\n');
    mocks.spawnedChildren[0].get('exit')?.(1, null);
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    listener.stop();
  });

  it('registers Option+Space without monitoring and handles repeat, tap and hold releases', async () => {
    const onTrigger = vi.fn();
    const listener = new MacModifierShortcutListener({ registeredHotKey: true, onTrigger });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const starting = listener.setShortcut({
        code: 'Space', key: ' ',
        modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false },
      });
      await flush();
      mocks.pendingCompilations[0]();
      await flush();
      expect(mocks.spawn).toHaveBeenCalledWith(expect.any(String), ['--hotkey', '49', '2048'], { stdio: ['pipe', 'pipe', 'pipe'] });
      const emit = (payload: object) => mocks.stdoutDataHandlers[0](JSON.stringify(payload) + '\n');
      emit({ type: 'ready' });
      await expect(starting).resolves.toEqual({ ok: true });
      emit({ type: 'hotkey', down: true });
      emit({ type: 'hotkey', down: false });
      emit({ type: 'hotkey', down: true });
      emit({ type: 'hotkey', down: false, cancelled: true });
      emit({ type: 'hotkey', down: true });
      vi.advanceTimersByTime(450);
      emit({ type: 'hotkey', down: true });
      emit({ type: 'hotkey', down: false });
      emit({ type: 'hotkey', down: true });
      vi.advanceTimersByTime(500);
      emit({ type: 'hotkey', down: false, cancelled: true });
      emit({ type: 'hotkey', down: false });
      expect(onTrigger.mock.calls.flat()).toEqual(['start', 'tap', 'start', 'end', 'start', 'end', 'start', 'end']);
    } finally {
      listener.stop();
      vi.useRealTimers();
    }
  });

  it('ends a held function key once and replaces the helper on a system release', async () => {
    const onTrigger = vi.fn();
    const listener = new MacModifierShortcutListener({ onTrigger });
    const shortcut = {
      trigger: 'keyboard',
      code: 'F24',
      key: 'F24',
      modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
    } as const;

    const starting = listener.setShortcut(shortcut);
    await flush();
    mocks.pendingCompilations[0]();
    await flush();
    mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');
    await expect(starting).resolves.toMatchObject({ ok: true });

    mocks.stdoutDataHandlers[0]?.('{"type":"keys","keys":["Function:F24"]}\n');
    listener.releaseActiveTrigger();

    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    expect(mocks.kill).toHaveBeenCalledTimes(1);
    await flush();
    expect(mocks.pendingCompilations).toHaveLength(2);
    mocks.pendingCompilations[1]();
    await flush();
    expect(mocks.spawnedChildren).toHaveLength(2);
    mocks.stdoutDataHandlers[1]?.('{"type":"ready"}\n');
    await flush();
    expect(listener.isReady()).toBe(true);

    mocks.spawnedChildren[0].get('exit')?.(null, 'SIGTERM');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    expect(mocks.pendingCompilations).toHaveLength(2);
    listener.stop();
  });

  it.each([
    { code: 'MetaRight', key: 'Meta', modifiers: { meta: true, ctrl: false, alt: false, shift: false, fn: false } },
    { code: 'AltLeft', key: 'Alt', modifiers: { meta: false, ctrl: false, alt: true, shift: false, fn: false } },
    { code: 'ControlLeft', key: 'Control', modifiers: { meta: false, ctrl: true, alt: false, shift: false, fn: false } },
    { code: 'Fn', key: 'Fn', modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: true } },
  ] as const)(
    'cancels single-modifier $code immediately when another key is pressed before release',
    async ({ code, key, modifiers }) => {
      const onTrigger = vi.fn();
      const listener = new MacModifierShortcutListener({ onTrigger });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const starting = listener.setShortcut({
          trigger: 'modifier',
          code,
          key,
          modifiers,
        });
        await flush();
        mocks.pendingCompilations[0]();
        await flush();
        mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');
        await expect(starting).resolves.toMatchObject({ ok: true });

        const emitKeys = (keys: string[]) =>
          mocks.stdoutDataHandlers[0]?.(`${JSON.stringify({ type: 'keys', keys })}\n`);

        emitKeys([code]);
        expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start']);

        emitKeys([code, 'KeyCode:8']);
        expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'cancel']);

        emitKeys([code]);
        emitKeys([code, 'KeyCode:9']);
        emitKeys([code]);
        emitKeys([]);
        expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'cancel']);

        onTrigger.mockClear();
        emitKeys([code]);
        emitKeys([code, 'KeyCode:8']);
        emitKeys(['KeyCode:8']);
        emitKeys([]);
        expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'cancel']);

        onTrigger.mockClear();
        emitKeys([code]);
        emitKeys([]);
        expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'tap']);

        onTrigger.mockClear();
        emitKeys([code]);
        vi.advanceTimersByTime(500);
        emitKeys([]);
        expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
      } finally {
        listener.stop();
        vi.useRealTimers();
      }
    },
  );

  it('cancels a held single modifier when another key is pressed before or after the hold threshold', async () => {
    const onTrigger = vi.fn();
    const listener = new MacModifierShortcutListener({ onTrigger });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const starting = listener.setShortcut({
        trigger: 'modifier',
        code: 'MetaRight',
        key: 'Meta',
        modifiers: { meta: true, ctrl: false, alt: false, shift: false, fn: false },
      });
      await flush();
      mocks.pendingCompilations[0]();
      await flush();
      mocks.stdoutDataHandlers[0]?.('{"type":"ready"}\n');
      await expect(starting).resolves.toMatchObject({ ok: true });

      const emitKeys = (keys: string[]) =>
        mocks.stdoutDataHandlers[0]?.(`${JSON.stringify({ type: 'keys', keys })}\n`);

      emitKeys(['MetaRight']);
      vi.advanceTimersByTime(200);
      emitKeys(['MetaRight', 'KeyCode:8']);
      vi.advanceTimersByTime(700);
      emitKeys(['MetaRight']);
      emitKeys([]);
      expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'cancel']);

      onTrigger.mockClear();
      emitKeys(['MetaRight']);
      vi.advanceTimersByTime(500);
      emitKeys(['MetaRight', 'KeyCode:8']);
      expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'cancel']);

      emitKeys(['MetaRight']);
      emitKeys([]);
      expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'cancel']);

      onTrigger.mockClear();
      emitKeys(['MetaRight']);
      vi.advanceTimersByTime(500);
      emitKeys([]);
      expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    } finally {
      listener.stop();
      vi.useRealTimers();
    }
  });
});
