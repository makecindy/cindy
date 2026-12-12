import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceInputShortcut } from '../../../shared/voiceInputData.js';

const mocks = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  const spawnedChildren: Array<{
    args: string[];
    kill: ReturnType<typeof vi.fn>;
    stdoutData: (chunk: string) => void;
    handlers: Map<string, Handler>;
  }> = [];
  const spawn = vi.fn((_binary: string, args: string[]) => {
    const handlers = new Map<string, Handler>();
    let stdoutData: (chunk: string) => void = () => {};
    const child = {
      args,
      killed: false,
      kill: vi.fn(() => {
        child.killed = true;
      }),
      stdout: {
        setEncoding: vi.fn(),
        on: vi.fn((event: string, callback: (chunk: string) => void) => {
          if (event === 'data') stdoutData = callback;
        }),
      },
      stderr: { setEncoding: vi.fn(), on: vi.fn() },
      on: vi.fn((event: string, callback: Handler) => {
        handlers.set(event, callback);
      }),
    };
    spawnedChildren.push({
      args,
      kill: child.kill,
      stdoutData: (chunk) => stdoutData(chunk),
      handlers,
    });
    return child;
  });
  const execFile = vi.fn();
  const app = {
    isPackaged: true,
    getAppPath: vi.fn(() => 'C:\\Cindy'),
  };
  return { spawn, spawnedChildren, execFile, app };
});

vi.mock('electron', () => ({
  app: mocks.app,
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
  execFile: mocks.execFile,
}));

const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const f2Shortcut: VoiceInputShortcut = {
  trigger: 'keyboard',
  code: 'F2',
  key: 'F2',
  modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false },
};

async function startReady(listener: {
  setShortcut: (shortcut: VoiceInputShortcut) => Promise<unknown>;
}): Promise<void> {
  const starting = listener.setShortcut(f2Shortcut);
  await flush();
  const child = mocks.spawnedChildren.at(-1);
  expect(child?.args).toEqual(['F2']);
  child?.stdoutData('{"type":"ready"}\n');
  await expect(starting).resolves.toMatchObject({ ok: true });
}

describe('WindowsFunctionKeyShortcutListener', () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.spawn.mockClear();
    mocks.execFile.mockReset();
    mocks.app.isPackaged = true;
    mocks.app.getAppPath.mockReset().mockReturnValue('C:\\Cindy');
    mocks.spawnedChildren.length = 0;
    Object.defineProperty(process, 'resourcesPath', {
      value: 'C:\\Cindy\\resources',
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (originalResourcesPath) {
      Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
    } else {
      Reflect.deleteProperty(process, 'resourcesPath');
    }
  });

  it('maps helper press/release messages and ignores repeated keydown', async () => {
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const onTrigger = vi.fn();
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger });
    await startReady(listener);
    const child = mocks.spawnedChildren[0];

    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"pressed","pressed":false}\n');

    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'tap']);
    listener.stop();
  });

  it('uses the configured chord and retains the tap and hold boundary', async () => {
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const onTrigger = vi.fn();
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger });
    const starting = listener.setShortcut({
      ...f2Shortcut,
      code: 'Space',
      key: ' ',
      modifiers: { ...f2Shortcut.modifiers, ctrl: true, shift: true },
    });
    await flush();
    const child = mocks.spawnedChildren[0];
    expect(child.args).toEqual(['Ctrl+Shift+Space']);
    child.stdoutData('{"type":"ready"}\n');
    await expect(starting).resolves.toEqual({ ok: true });
    vi.useFakeTimers();
    for (const duration of [449, 450]) {
      child.stdoutData('{"type":"pressed","pressed":true}\n');
      vi.advanceTimersByTime(duration);
      child.stdoutData('{"type":"pressed","pressed":true}\n');
      child.stdoutData('{"type":"pressed","pressed":false}\n');
    }
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'tap', 'start', 'end']);
    listener.stop();
  });

  it('cancels an active press when a modifier joins and waits for the real key-up', async () => {
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const onTrigger = vi.fn();
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger });
    await startReady(listener);
    const child = mocks.spawnedChildren[0];

    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"canceled"}\n');
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"pressed","pressed":false}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);

    onTrigger.mockClear();
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"canceled"}\n');
    child.stdoutData('{"type":"pressed","pressed":false}\n');
    child.stdoutData('{"type":"pressed","pressed":true}\n');
    child.stdoutData('{"type":"pressed","pressed":false}\n');
    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end', 'start', 'tap']);
    listener.stop();
  });

  it('ends a held activation and restarts the helper on a system release', async () => {
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const onTrigger = vi.fn();
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger });
    await startReady(listener);
    const first = mocks.spawnedChildren[0];
    first.stdoutData('{"type":"pressed","pressed":true}\n');

    listener.releaseActiveTrigger();
    await flush();

    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    expect(first.kill).toHaveBeenCalledTimes(1);
    expect(mocks.spawnedChildren).toHaveLength(2);
    mocks.spawnedChildren[1].stdoutData('{"type":"ready"}\n');
    await flush();
    listener.stop();
  });

  it('ends an active activation once when the helper exits unexpectedly', async () => {
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const onTrigger = vi.fn();
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger });
    await startReady(listener);
    const child = mocks.spawnedChildren[0];
    child.stdoutData('{"type":"pressed","pressed":true}\n');

    child.handlers.get('exit')?.(1, null);

    expect(onTrigger.mock.calls.map(([phase]) => phase)).toEqual(['start', 'end']);
    listener.stop();
  });

  it('reports a real start failure when the helper exits before ready', async () => {
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger: vi.fn() });
    const starting = listener.setShortcut(f2Shortcut);
    await flush();
    mocks.spawnedChildren[0].handlers.get('exit')?.(1, null);
    const result = await starting;
    expect(result).toMatchObject({ ok: false });
    expect('superseded' in result ? result.superseded : false).toBeFalsy();
    listener.stop();
  });

  it('retries a failed helper restart after a system release', async () => {
    vi.useFakeTimers();
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const listener = new WindowsFunctionKeyShortcutListener({ onTrigger: vi.fn() });
    const starting = listener.setShortcut(f2Shortcut);
    await vi.advanceTimersByTimeAsync(0);
    mocks.spawnedChildren[0].stdoutData('{"type":"ready"}\n');
    await expect(starting).resolves.toMatchObject({ ok: true });

    listener.releaseActiveTrigger();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    mocks.spawnedChildren[1].handlers.get('exit')?.(1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.spawn).toHaveBeenCalledTimes(3);
    listener.stop();
  });

  it('stops restarting after consecutive post-ready crashes before the listener is stable', async () => {
    vi.useFakeTimers();
    const { WindowsFunctionKeyShortcutListener } =
      await import('../WindowsFunctionKeyShortcutListener.js');
    const onRestartLimitReached = vi.fn();
    const listener = new WindowsFunctionKeyShortcutListener({
      onTrigger: vi.fn(),
      onRestartLimitReached,
    });
    const starting = listener.setShortcut(f2Shortcut);
    await vi.advanceTimersByTimeAsync(0);
    mocks.spawnedChildren.at(-1)?.stdoutData('{"type":"ready"}\n');
    await expect(starting).resolves.toMatchObject({ ok: true });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      mocks.spawnedChildren.at(-1)?.handlers.get('exit')?.(1, null);
      await vi.advanceTimersByTimeAsync(5_000);
      mocks.spawnedChildren.at(-1)?.stdoutData('{"type":"ready"}\n');
      await vi.advanceTimersByTimeAsync(0);
    }

    mocks.spawnedChildren.at(-1)?.handlers.get('exit')?.(1, null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.spawn).toHaveBeenCalledTimes(4);
    expect(onRestartLimitReached).toHaveBeenCalledTimes(1);
    listener.stop();
  });

  it('rebuilds the helper when any Rust source is newer than the existing binary', async () => {
    const { isDevBinaryCurrent } = await import('../WindowsFunctionKeyShortcutListener.js');
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-fkey-'));
    const srcDir = path.join(sourceRoot, 'src');
    const binary = path.join(sourceRoot, 'cindy-windows-function-key-listener.exe');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(sourceRoot, 'Cargo.toml'), '[package]\n');
    fs.writeFileSync(path.join(sourceRoot, 'Cargo.lock'), '');
    fs.writeFileSync(path.join(srcDir, 'main.rs'), '');
    fs.writeFileSync(path.join(srcDir, 'press.rs'), '');
    fs.writeFileSync(binary, '');
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now() + 60_000);
    for (const file of [
      path.join(sourceRoot, 'Cargo.toml'),
      path.join(sourceRoot, 'Cargo.lock'),
      path.join(srcDir, 'main.rs'),
      binary,
    ]) {
      fs.utimesSync(file, older, older);
    }
    fs.utimesSync(path.join(srcDir, 'press.rs'), newer, newer);

    expect(isDevBinaryCurrent(sourceRoot, binary)).toBe(false);

    fs.utimesSync(path.join(srcDir, 'press.rs'), older, older);
    expect(isDevBinaryCurrent(sourceRoot, binary)).toBe(true);
    fs.rmSync(sourceRoot, { recursive: true, force: true });
  });

  it.each([
    ['arm64', 'aarch64-pc-windows-msvc'],
    ['x64', 'x86_64-pc-windows-msvc'],
  ] as const)(
    'builds the unpackaged helper with explicit --locked --target %s and per-arch dev cache',
    async (arch, targetTriple) => {
      const {
        WindowsFunctionKeyShortcutListener,
        resolveWindowsFunctionKeyListenerDevBinaryPath,
        windowsFunctionKeyListenerCargoTarget,
      } = await import('../WindowsFunctionKeyShortcutListener.js');
      expect(windowsFunctionKeyListenerCargoTarget(arch)).toBe(targetTriple);
      expect(() => windowsFunctionKeyListenerCargoTarget('ia32')).toThrow(
        'Unsupported Windows function key listener architecture',
      );

      const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-fkey-dev-'));
      const sourceRoot = path.join(
        appRoot,
        'native',
        'voice-input',
        'windows-function-key-listener',
      );
      const otherTarget =
        arch === 'arm64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
      const otherBinary = path.join(
        sourceRoot,
        'target',
        otherTarget,
        'release',
        'cindy-windows-function-key-listener.exe',
      );
      fs.mkdirSync(path.join(sourceRoot, 'src'), { recursive: true });
      fs.mkdirSync(path.dirname(otherBinary), { recursive: true });
      fs.writeFileSync(path.join(sourceRoot, 'Cargo.toml'), '[package]\n');
      fs.writeFileSync(path.join(sourceRoot, 'Cargo.lock'), '');
      fs.writeFileSync(path.join(sourceRoot, 'src', 'main.rs'), '');
      fs.writeFileSync(otherBinary, 'other-arch');

      mocks.app.isPackaged = false;
      mocks.app.getAppPath.mockReturnValue(appRoot);
      vi.stubGlobal(
        'process',
        Object.defineProperties(Object.create(process), {
          platform: { value: 'win32' },
          arch: { value: arch },
        }),
      );
      mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
        callback(null, '', '');
      });

      const listener = new WindowsFunctionKeyShortcutListener({ onTrigger: vi.fn() });
      try {
        const starting = listener.setShortcut(f2Shortcut);
        await flush();
        expect(mocks.execFile).toHaveBeenCalledTimes(1);
        expect(mocks.execFile.mock.calls[0][1]).toEqual([
          'build',
          '--release',
          '--locked',
          '--target',
          targetTriple,
          '--manifest-path',
          path.join(sourceRoot, 'Cargo.toml'),
        ]);
        const expectedBinary = resolveWindowsFunctionKeyListenerDevBinaryPath(sourceRoot, arch);
        expect(expectedBinary).toBe(
          path.join(
            sourceRoot,
            'target',
            targetTriple,
            'release',
            'cindy-windows-function-key-listener.exe',
          ),
        );
        expect(mocks.spawn).toHaveBeenCalledWith(expectedBinary, ['F2'], expect.any(Object));
        mocks.spawnedChildren.at(-1)?.stdoutData('{"type":"ready"}\n');
        await expect(starting).resolves.toMatchObject({ ok: true });
      } finally {
        listener.stop();
        fs.rmSync(appRoot, { recursive: true, force: true });
      }
    },
  );
});
