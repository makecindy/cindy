import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import {
  createDefaultAgentIslandDisplayConfig,
  createEmptyAgentIslandPillSnapshot,
  parseAgentIslandRemoteSessions,
  type AgentIslandDisplayState,
} from '../../../shared/agentIsland.js';
import {
  applyAgentIslandEvent,
  applyAgentIslandUserPrompt,
  buildAgentIslandDisplayState,
  createAgentIslandState,
} from '../state.js';
import type { AgentIslandNativeFrame } from '../MacAgentIslandNativeHost.js';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  isPackaged: true,
  getAppPath: vi.fn(),
  getPath: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return h.isPackaged;
    },
    getAppPath: h.getAppPath,
    getPath: h.getPath,
  },
}));

vi.mock('node:child_process', () => ({
  spawn: h.spawn,
  execFile: h.execFile,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

type FakeNativeProcess = ChildProcessByStdio<Writable, Readable, Readable> & {
  emit(event: 'exit', code: number | null, signal: NodeJS.Signals | null): boolean;
  emit(event: 'error', error: Error): boolean;
};

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'resourcesPath', {
    value: '/tmp/XDMaker.app/Contents/Resources',
    configurable: true,
  });
  h.spawn.mockReset();
  h.execFile.mockReset();
  h.isPackaged = true;
  h.getAppPath.mockReset();
  h.getPath.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('MacAgentIslandNativeHost', () => {
  it('restarts the helper when it exits before ready', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    children[0].emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(host.failed).toBe(false);
  });

  it('restarts the helper when spawning emits an error before ready', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    children[0].emit('error', new Error('spawn EACCES'));
    await vi.advanceTimersByTimeAsync(999);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(host.failed).toBe(false);
  });

  it('keeps a single replacement helper when the old one exits during a quick re-enable', async () => {
    const { children, host, enable } = await createLifecycleHarness();
    await enable();
    host.suspend();
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    await enable();
    expect(children).toHaveLength(2);

    await exitChild(children[0], 'SIGTERM');
    await enable();
    expect(children).toHaveLength(2);

    await reportReady(children[1]);
    expect(host.available).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(children[1].kill).not.toHaveBeenCalled();
    expect(children).toHaveLength(2);

    host.suspend();
    expect(children[1].kill).toHaveBeenCalledTimes(1);
  });

  it('starts only one helper when toggled before the first spawn', async () => {
    const { children, host, enable } = await createLifecycleHarness();
    host.publish(createDisplayState(), createFrame());
    host.suspend();
    await enable();
    await enable();
    expect(children).toHaveLength(1);

    await reportReady(children[0]);
    expect(host.available).toBe(true);
    expect(children[0].kill).not.toHaveBeenCalled();
    host.stop();
  });

  it('force-kills only the old helper when it ignores the first signal', async () => {
    const { children, host, enable } = await createLifecycleHarness();
    await enable();
    await reportReady(children[0]);
    host.suspend();
    await enable();
    await reportReady(children[1]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(children[0].kill).toHaveBeenLastCalledWith('SIGKILL');
    await exitChild(children[0], 'SIGKILL');
    expect(host.available).toBe(true);
    expect(children[1].kill).not.toHaveBeenCalled();
    host.stop();
  });

  it('cancels forced termination once the old helper exits', async () => {
    const { children, host, enable } = await createLifecycleHarness();
    await enable();
    host.suspend();
    await exitChild(children[0], 'SIGTERM');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(children[0].kill).toHaveBeenCalledTimes(1);
  });

  it('does not let partial output from the old helper corrupt the new ready message', async () => {
    const { children, host, enable } = await createLifecycleHarness();
    await enable();
    host.suspend();
    await enable();
    (children[0].stdout as PassThrough).write('{"type":');
    await reportReady(children[1]);
    expect(host.available).toBe(true);
    host.stop();
  });

  it('does not restart a helper after being disabled during restart backoff', async () => {
    const { children, host, enable } = await createLifecycleHarness();
    await enable();
    await exitChild(children[0], 'SIGTERM');
    host.suspend();
    await enable();
    expect(children).toHaveLength(2);
    await reportReady(children[1]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(children).toHaveLength(2);
    expect(host.available).toBe(true);
    host.stop();
  });

  it('forwards the playback volume to the helper for built-in and local sounds', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const written: string[] = [];
    child.stdin.on('data', (chunk) => written.push(String(chunk)));
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    host.playSound({ type: 'builtin', id: 'startup-chime' }, 0.25);
    host.playSound({ type: 'custom', path: '/tmp/custom.wav', name: 'custom.wav' }, 1);
    await vi.advanceTimersByTimeAsync(0);
    (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);

    expect(written.join('').trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { type: 'play-sound', soundId: 'startup-chime', volume: 0.25 },
      { type: 'play-sound', soundPath: '/tmp/custom.wav', volume: 1 },
    ]);
    host.stop();
  });

  it('keeps later publishes from bypassing the scheduled restart backoff', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    children[0].emit('exit', 1, null);
    expect(host.publish({ ...createDisplayState(), updatedAt: 1 }, createFrame())).toBe(true);
    expect(host.playSound({ type: 'custom', path: '/tmp/done.wav', name: 'done.wav' })).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });

  it('restarts the helper when stdin emits an async error after ready', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    expect(host.available).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    (children[0].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.available).toBe(true);

    children[0].stdin.emit('error', new Error('write EPIPE'));
    expect(host.available).toBe(false);
    expect(children[0].kill).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(host.failed).toBe(false);
  });

  it('does not reset crash-loop attempts as soon as the helper reports ready', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    (children[0].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    children[0].emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);

    (children[1].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    children[1].emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(3);

    (children[2].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    children[2].emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(4_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(4);

    (children[3].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    children[3].emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(host.failed).toBe(true);
    expect(h.spawn).toHaveBeenCalledTimes(4);
  });

  it('forwards completion actions and rejects unknown actions', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const options = { ...createOptions(), onCompletionAction: vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('offline')) };
    const replies: string[] = [];
    child.stdin.on('data', (data) => replies.push(String(data)));
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(options);
    host.publish(createDisplayState(), createFrame());
    await vi.advanceTimersByTimeAsync(0);
    for (const action of ['mark-read', 'archive', 'delete']) {
      (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'completion-action', sessionId: 's1', action, requestId: action, completionToken: 'card-1' })}\n`);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(options.onCompletionAction.mock.calls).toEqual([['s1', 'mark-read', 'card-1'], ['s1', 'archive', 'card-1']]);
    expect(replies.map(line => JSON.parse(line)).filter(message => message.type === 'completion-action-result')).toEqual([
      { type: 'completion-action-result', requestId: 'mark-read', success: true },
      { type: 'completion-action-result', requestId: 'archive', success: false },
    ]);
    host.stop();
  });

  it('forwards permission action events from the helper', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const options = createOptions();
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(options);

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    (child.stdout as PassThrough).write(`${JSON.stringify({
      type: 'permission-action',
      requestId: 'req-1',
      action: 'allowForSession',
    })}\n`);
    await vi.advanceTimersByTimeAsync(0);

    expect(options.onPermissionAction).toHaveBeenCalledWith({
      requestId: 'req-1',
      action: 'allowForSession',
    });
  });

  it('forwards collapse events from the helper', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const options = createOptions();
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(options);

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);

    (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    (child.stdout as PassThrough).write(`${JSON.stringify({
      type: 'collapse',
      displayId: 2,
    })}\n`);
    await vi.advanceTimersByTimeAsync(0);

    expect(options.onCollapse).toHaveBeenCalledWith(2);
  });

  it('copies builtin sounds when building the dev helper', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-island-dev-assets-'));
    const appPath = path.join(tempDir, 'app');
    const userData = path.join(tempDir, 'user-data');
    const nativeDir = path.join(appPath, 'native', 'agent-island');
    fs.mkdirSync(path.join(nativeDir, 'mascots'), { recursive: true });
    fs.mkdirSync(path.join(nativeDir, 'sounds'), { recursive: true });
    fs.writeFileSync(path.join(nativeDir, 'macos-agent-island-helper.swift'), 'print("ok")\n');
    fs.writeFileSync(path.join(nativeDir, 'running-agent.gif'), 'gif');
    fs.writeFileSync(path.join(nativeDir, 'mascots', 'annie.png'), 'png');
    fs.writeFileSync(path.join(nativeDir, 'sounds', 'task-start.mp3'), 'mp3');
    h.isPackaged = false;
    h.getAppPath.mockReturnValue(appPath);
    h.getPath.mockImplementation((name: string) => {
      if (name !== 'userData') throw new Error(`unexpected getPath(${name})`);
      return userData;
    });
    h.execFile.mockImplementation((_file, args: string[], _options, callback) => {
      const outputIndex = args.indexOf('-o');
      fs.mkdirSync(path.dirname(args[outputIndex + 1]), { recursive: true });
      fs.writeFileSync(args[outputIndex + 1], 'binary');
      callback(null, '', '');
      return new EventEmitter();
    });
    h.spawn.mockImplementation(() => createFakeChild());
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    try {
      expect(host.publish(createDisplayState(), createFrame())).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(fs.existsSync(path.join(userData, 'agent-island', 'sounds', 'task-start.mp3'))).toBe(true);
      expect(fs.existsSync(path.join(userData, 'agent-island', 'mascots', 'annie.png'))).toBe(true);
      expect(fs.existsSync(path.join(userData, 'agent-island', 'running-agent.gif'))).toBe(true);
      expect(fs.existsSync(path.join(userData, 'agent-island', 'xdt-macos-agent-island-helper.sha256'))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prepares the dev helper without spawning the native process', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-island-dev-prepare-'));
    const appPath = path.join(tempDir, 'app');
    const userData = path.join(tempDir, 'user-data');
    const nativeDir = path.join(appPath, 'native', 'agent-island');
    fs.mkdirSync(path.join(nativeDir, 'mascots'), { recursive: true });
    fs.mkdirSync(path.join(nativeDir, 'sounds'), { recursive: true });
    fs.writeFileSync(path.join(nativeDir, 'macos-agent-island-helper.swift'), 'print("ok")\n');
    fs.writeFileSync(path.join(nativeDir, 'running-agent.gif'), 'gif');
    fs.writeFileSync(path.join(nativeDir, 'mascots', 'annie.png'), 'png');
    fs.writeFileSync(path.join(nativeDir, 'sounds', 'task-start.mp3'), 'mp3');
    h.isPackaged = false;
    h.getAppPath.mockReturnValue(appPath);
    h.getPath.mockImplementation((name: string) => {
      if (name !== 'userData') throw new Error(`unexpected getPath(${name})`);
      return userData;
    });
    h.execFile.mockImplementation((_file, args: string[], _options, callback) => {
      const outputIndex = args.indexOf('-o');
      fs.mkdirSync(path.dirname(args[outputIndex + 1]), { recursive: true });
      fs.writeFileSync(args[outputIndex + 1], 'binary');
      callback(null, '', '');
      return new EventEmitter();
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    try {
      host.prepare();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.execFile).toHaveBeenCalledTimes(1);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(userData, 'agent-island', 'xdt-macos-agent-island-helper'))).toBe(true);
      expect(fs.existsSync(path.join(userData, 'agent-island', 'xdt-macos-agent-island-helper.sha256'))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reuses the prepared dev helper path when starting later', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-island-dev-prewarm-'));
    const appPath = path.join(tempDir, 'app');
    const userData = path.join(tempDir, 'user-data');
    const nativeDir = path.join(appPath, 'native', 'agent-island');
    fs.mkdirSync(path.join(nativeDir, 'mascots'), { recursive: true });
    fs.mkdirSync(path.join(nativeDir, 'sounds'), { recursive: true });
    fs.writeFileSync(path.join(nativeDir, 'macos-agent-island-helper.swift'), 'print("ok")\n');
    fs.writeFileSync(path.join(nativeDir, 'running-agent.gif'), 'gif');
    fs.writeFileSync(path.join(nativeDir, 'mascots', 'annie.png'), 'png');
    fs.writeFileSync(path.join(nativeDir, 'sounds', 'task-start.mp3'), 'mp3');
    h.isPackaged = false;
    h.getAppPath.mockReturnValue(appPath);
    h.getPath.mockImplementation((name: string) => {
      if (name !== 'userData') throw new Error(`unexpected getPath(${name})`);
      return userData;
    });
    h.execFile.mockImplementation((_file, args: string[], _options, callback) => {
      const outputIndex = args.indexOf('-o');
      fs.mkdirSync(path.dirname(args[outputIndex + 1]), { recursive: true });
      fs.writeFileSync(args[outputIndex + 1], 'binary');
      callback(null, '', '');
      return new EventEmitter();
    });
    h.spawn.mockImplementation(() => createFakeChild());
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    try {
      host.prepare();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.execFile).toHaveBeenCalledTimes(1);

      expect(host.publish(createDisplayState(), createFrame())).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.execFile).toHaveBeenCalledTimes(1);
      expect(h.spawn).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rebuilds the dev helper when the source hash changed', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-island-dev-hash-'));
    const appPath = path.join(tempDir, 'app');
    const userData = path.join(tempDir, 'user-data');
    const nativeDir = path.join(appPath, 'native', 'agent-island');
    const helperDir = path.join(userData, 'agent-island');
    const sourceContent = 'print("new helper")\n';
    fs.mkdirSync(path.join(nativeDir, 'mascots'), { recursive: true });
    fs.mkdirSync(path.join(nativeDir, 'sounds'), { recursive: true });
    fs.mkdirSync(helperDir, { recursive: true });
    fs.writeFileSync(path.join(nativeDir, 'macos-agent-island-helper.swift'), sourceContent);
    fs.writeFileSync(path.join(nativeDir, 'running-agent.gif'), 'gif');
    fs.writeFileSync(path.join(nativeDir, 'mascots', 'annie.png'), 'png');
    fs.writeFileSync(path.join(nativeDir, 'sounds', 'task-start.mp3'), 'mp3');
    fs.writeFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper'), 'old binary');
    fs.writeFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper.sha256'), 'old-source-hash\n');
    h.isPackaged = false;
    h.getAppPath.mockReturnValue(appPath);
    h.getPath.mockImplementation((name: string) => {
      if (name !== 'userData') throw new Error(`unexpected getPath(${name})`);
      return userData;
    });
    h.execFile.mockImplementation((_file, args: string[], _options, callback) => {
      const outputIndex = args.indexOf('-o');
      fs.writeFileSync(args[outputIndex + 1], 'new binary');
      callback(null, '', '');
      return new EventEmitter();
    });
    h.spawn.mockImplementation(() => createFakeChild());
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    try {
      expect(host.publish(createDisplayState(), createFrame())).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.execFile).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper'), 'utf8')).toBe('new binary');
      expect(fs.readFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper.sha256'), 'utf8').trim())
        .toBe(sha256(sourceContent));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reuses the dev helper when the source hash still matches', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-island-dev-hash-'));
    const appPath = path.join(tempDir, 'app');
    const userData = path.join(tempDir, 'user-data');
    const nativeDir = path.join(appPath, 'native', 'agent-island');
    const helperDir = path.join(userData, 'agent-island');
    const sourceContent = 'print("same helper")\n';
    fs.mkdirSync(path.join(nativeDir, 'mascots'), { recursive: true });
    fs.mkdirSync(path.join(nativeDir, 'sounds'), { recursive: true });
    fs.mkdirSync(helperDir, { recursive: true });
    fs.writeFileSync(path.join(nativeDir, 'macos-agent-island-helper.swift'), sourceContent);
    fs.writeFileSync(path.join(nativeDir, 'running-agent.gif'), 'gif');
    fs.writeFileSync(path.join(nativeDir, 'mascots', 'annie.png'), 'png');
    fs.writeFileSync(path.join(nativeDir, 'sounds', 'task-start.mp3'), 'mp3');
    fs.writeFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper'), 'current binary');
    fs.writeFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper.sha256'), `${sha256(sourceContent)}\n`);
    h.isPackaged = false;
    h.getAppPath.mockReturnValue(appPath);
    h.getPath.mockImplementation((name: string) => {
      if (name !== 'userData') throw new Error(`unexpected getPath(${name})`);
      return userData;
    });
    h.spawn.mockImplementation(() => createFakeChild());
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    try {
      expect(host.publish(createDisplayState(), createFrame())).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.execFile).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(helperDir, 'xdt-macos-agent-island-helper'), 'utf8')).toBe('current binary');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('deduplicates identical compact updates whose only change is updatedAt', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const writes: string[] = [];
    child.stdin.on('data', (chunk) => writes.push(String(chunk)));
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    host.publish({ ...createDisplayState(), updatedAt: 1_000 }, createFrame());
    await vi.advanceTimersByTimeAsync(0);
    (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100);
    host.publish({ ...createDisplayState(), updatedAt: 2_500 }, createFrame());
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toHaveLength(1);

    host.publish({ ...createDisplayState(), totalCount: 1, updatedAt: 3_000 }, createFrame());
    expect(writes).toHaveLength(2);
    host.stop();
  });

  it('coalesces rapid same-mode updates and flushes urgent mode transitions immediately', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const writes: Array<{ state: AgentIslandDisplayState }> = [];
    child.stdin.on('data', (chunk) => {
      for (const line of String(chunk).trim().split('\n')) {
        if (!line) continue;
        const parsed = JSON.parse(line) as { type: string; state?: AgentIslandDisplayState };
        if (parsed.type === 'update' && parsed.state) {
          writes.push({ state: parsed.state });
        }
      }
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    host.publish({ ...createDisplayState(), totalCount: 1 }, createFrame());
    await vi.advanceTimersByTimeAsync(0);
    (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toHaveLength(1);

    host.publish({ ...createDisplayState(), totalCount: 2 }, createFrame());
    host.publish({ ...createDisplayState(), totalCount: 3 }, createFrame());
    host.publish({ ...createDisplayState(), totalCount: 4 }, createFrame());
    expect(writes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60);
    expect(writes).toHaveLength(2);
    expect(writes[1].state.totalCount).toBe(4);

    host.publish({ ...createDisplayState(), totalCount: 4, mode: 'expanded', notchStatus: 'expanded' }, createFrame());
    expect(writes).toHaveLength(3);
    expect(writes[2].state.mode).toBe('expanded');
    host.stop();
  });

  it('resets update deduplication after helper restart so the fresh helper receives full state', async () => {
    const children: FakeNativeProcess[] = [];
    const writesByChild: string[][] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      const writes: string[] = [];
      child.stdin.on('data', (chunk) => writes.push(String(chunk)));
      children.push(child);
      writesByChild.push(writes);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    host.publish(createDisplayState(), createFrame());
    await vi.advanceTimersByTimeAsync(0);
    (children[0].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(writesByChild[0]).toHaveLength(1);

    children[0].emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    (children[1].stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(writesByChild[1]).toHaveLength(1);
    host.stop();
  });

  it('keeps emoji intact at truncation boundaries and writes well-formed JSON lines for updates and sounds', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const writtenLines: string[] = [];
    child.stdin.on('data', (chunk) => writtenLines.push(String(chunk)));
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    const islandState = createAgentIslandState();
    const userPrompt = `${'a'.repeat(71)}🚀 extra user prompt`;
    const assistantText = `${'b'.repeat(279)}🚀 extra assistant text`;
    applyAgentIslandUserPrompt(islandState, { sessionId: 's-emoji', title: null, agentKind: 'codex' }, userPrompt, 1_000);
    applyAgentIslandEvent(
      islandState,
      { sessionId: 's-emoji', title: null, agentKind: 'codex' },
      { type: 'text', data: { text: assistantText } },
      1_100,
    );
    const remoteTitle = `${'c'.repeat(1023)}🚀 remote tail`;
    const parsedRemote = parseAgentIslandRemoteSessions([{
      sessionId: 'remote-1',
      deviceId: 'dev-1',
      deviceName: 'Mac Studio',
      title: remoteTitle,
      workingDir: '/tmp/work',
      workspaceKind: 'project',
      agentKind: 'codex',
      phase: 'running',
      detail: remoteTitle,
    }]);
    expect(parsedRemote?.[0]?.title).toBe(`${'c'.repeat(1023)}🚀`);
    expect(parsedRemote?.[0]?.detail).toBe(`${'c'.repeat(1023)}🚀`);

    const displayState = buildAgentIslandDisplayState(islandState, 1_200);
    const pollutedState: AgentIslandDisplayState = {
      ...displayState,
      sessions: [
        ...displayState.sessions,
        {
          ...displayState.sessions[0]!,
          sessionId: 's-raw-lone',
          title: 'Broken \ud83d title',
          detail: 'Broken \ude00 detail',
        },
      ],
    };

    host.publish(pollutedState, createFrame());
    host.playSound({ type: 'custom', path: '/tmp/sound-\ud83d.wav', name: 'sound.wav' });
    await vi.advanceTimersByTimeAsync(0);
    (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);

    const lines = writtenLines.join('').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const loneSurrogateEscape = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;
    for (const line of lines) {
      expect(line).not.toMatch(loneSurrogateEscape);
      expectAllIslandStringsWellFormed(JSON.parse(line));
    }
    const updateMessage = JSON.parse(lines[0]!) as {
      type: string;
      state: {
        pillSnapshot: { priorityCompactTitle: string };
        sessions: Array<{ sessionId: string; title: string; activityLines: Array<{ kind: string; text: string }>; detail: string }>;
      };
    };
    expect(updateMessage.type).toBe('update');
    expect(updateMessage.state.pillSnapshot.priorityCompactTitle).toBe(`${'a'.repeat(25)}...`);
    const emojiSession = updateMessage.state.sessions.find((session) => session.sessionId === 's-emoji');
    expect(emojiSession?.activityLines.some((line) => line.kind === 'user' && line.text === userPrompt)).toBe(true);
    expect(emojiSession?.activityLines.some((line) => line.kind === 'assistant' && line.text === `${'b'.repeat(279)}🚀`)).toBe(true);
    const rawLoneSession = updateMessage.state.sessions.find((session) => session.sessionId === 's-raw-lone');
    expect(rawLoneSession?.title).toBe('Broken \ufffd title');
    expect(rawLoneSession?.detail).toBe('Broken \ufffd detail');

    const soundMessage = JSON.parse(lines[1]!) as { type: string; soundPath: string };
    expect(soundMessage).toEqual({ type: 'play-sound', soundPath: '/tmp/sound-\ufffd.wav', volume: 0.58 });
    host.stop();
  });

  it('backs off and caps restarts when the helper emits pre-ready error payloads', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    expect(host.publish(createDisplayState(), createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    (children[0]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-1' })}\n`);
    expect(children[0]!.kill).toHaveBeenCalledTimes(1);
    expect(host.publish({ ...createDisplayState(), updatedAt: 1 }, createFrame())).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    children[0]!.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    expect(host.failed).toBe(false);

    (children[1]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-2' })}\n`);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(h.spawn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(3);

    (children[2]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-3' })}\n`);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(h.spawn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(4);

    (children[3]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-4' })}\n`);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(host.failed).toBe(true);
    expect(host.publish(createDisplayState(), createFrame())).toBe(false);
    expect(h.spawn).toHaveBeenCalledTimes(4);
  });

  it('cancels pre-ready error backoff on suspend/stop and ignores stale child error/exit events', async () => {
    const children: FakeNativeProcess[] = [];
    const writesByChild: string[][] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      const writes: string[] = [];
      child.stdin.on('data', (chunk) => writes.push(String(chunk)));
      children.push(child);
      writesByChild.push(writes);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    host.publish({ ...createDisplayState(), totalCount: 1 }, createFrame());
    await vi.advanceTimersByTimeAsync(0);
    (children[0]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-fail' })}\n`);

    host.suspend();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.spawn).toHaveBeenCalledTimes(1);

    host.publish({ ...createDisplayState(), totalCount: 2 }, createFrame());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(2);

    (children[0]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'late-stale' })}\n`);
    children[0]!.emit('error', new Error('late-error'));
    children[0]!.emit('exit', 1, null);
    expect(children[1]!.kill).not.toHaveBeenCalled();

    (children[1]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.available).toBe(true);
    expect(writesByChild[1]!.map((line) => JSON.parse(line).state.totalCount)).toEqual([2]);

    (children[1]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'after-ready' })}\n`);
    host.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });

  it('keeps ready helper alive on post-ready error payloads and resets attempts only after 30s healthy', async () => {
    const children: FakeNativeProcess[] = [];
    h.spawn.mockImplementation(() => {
      const child = createFakeChild();
      children.push(child);
      return child;
    });
    const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
    const host = new MacAgentIslandNativeHost(createOptions());

    host.publish(createDisplayState(), createFrame());
    await vi.advanceTimersByTimeAsync(0);
    (children[0]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-1' })}\n`);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    (children[1]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'boot-2' })}\n`);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(3);

    (children[2]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.available).toBe(true);

    (children[2]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'error', message: 'runtime-warn' })}\n`);
    expect(host.available).toBe(true);
    expect(host.failed).toBe(false);
    expect(children[2]!.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(29_999);
    children[2]!.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(h.spawn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(4);

    (children[3]!.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
    await vi.advanceTimersByTimeAsync(30_000);
    children[3]!.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.spawn).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledTimes(5);
    expect(host.failed).toBe(false);
    host.stop();
  });
});

function expectAllIslandStringsWellFormed(value: unknown): void {
  if (typeof value === 'string') {
    expect(value.isWellFormed()).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) expectAllIslandStringsWellFormed(item);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      expect(key.isWellFormed()).toBe(true);
      expectAllIslandStringsWellFormed(nested);
    }
  }
}

async function createLifecycleHarness() {
  const children: FakeNativeProcess[] = [];
  h.spawn.mockImplementation(() => {
    const child = createFakeChild();
    children.push(child);
    return child;
  });
  const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
  const host = new MacAgentIslandNativeHost(createOptions());
  const enable = async (): Promise<void> => {
    host.publish(createDisplayState(), createFrame());
    await vi.advanceTimersByTimeAsync(0);
  };
  return { children, host, enable };
}

async function reportReady(child: FakeNativeProcess): Promise<void> {
  (child.stdout as PassThrough).write(`${JSON.stringify({ type: 'ready' })}\n`);
  await vi.advanceTimersByTimeAsync(0);
}

async function exitChild(child: FakeNativeProcess, signal: NodeJS.Signals): Promise<void> {
  Object.assign(child, { signalCode: signal });
  child.emit('exit', null, signal);
  await vi.advanceTimersByTimeAsync(0);
}

function createFakeChild(): FakeNativeProcess {
  const child = new EventEmitter() as FakeNativeProcess & {
    killed: boolean;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  Object.assign(child, { exitCode: null, signalCode: null });
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

function createOptions(): ConstructorParameters<typeof import('../MacAgentIslandNativeHost.js').MacAgentIslandNativeHost>[0] {
  return {
    onPointerZones: vi.fn(),
    onExpand: vi.fn(),
    onCollapse: vi.fn(),
    onFocusSession: vi.fn(),
    onOpenSettings: vi.fn(),
    onNewMessage: vi.fn(),
    onToggleSound: vi.fn(),
    onPermissionAction: vi.fn(),
    onOutsideClick: vi.fn(),
    onLayoutDragActive: vi.fn(),
    onLayoutPreference: vi.fn(),
    onContentHeight: vi.fn(),
    onScreenMetrics: vi.fn(),
  };
}

function createDisplayState(): AgentIslandDisplayState {
  const defaults = createDefaultAgentIslandDisplayConfig();
  return {
    visible: true,
    mode: 'compact',
    displayPolicy: 'closed',
    displaySurface: 'collapsed',
    layoutMode: 'normal',
    notchStatus: 'closed',
    shadowVisible: false,
    currentSessionId: null,
    expandedDisplayId: null,
    sessions: [],
    totalCount: 0,
    pillSnapshot: createEmptyAgentIslandPillSnapshot(),
    strings: defaults.strings,
    appFocused: false,
    smartSuppressed: false,
    soundSettings: defaults.soundSettings,
    mascotSkin: defaults.mascotSkin,
    measuredContentHeight: 0,
    updatedAt: 0,
  };
}

function createFrame(): AgentIslandNativeFrame {
  return {
    displayId: 1,
    displayBounds: { x: 0, y: 0, width: 1200, height: 800 },
    x: 0,
    y: 0,
    width: 680,
    height: 580,
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

it('delivers the latest island state when the previous helper exits while re-enabling', async () => {
  const children: FakeNativeProcess[] = [];
  h.spawn.mockImplementation(() => {
    const child = createFakeChild();
    children.push(child);
    return child;
  });
  const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
  const host = new MacAgentIslandNativeHost(createOptions());
  host.publish(createDisplayState(), createFrame());
  await vi.advanceTimersByTimeAsync(0);
  host.suspend();
  host.publish(createDisplayState(), createFrame());
  await vi.advanceTimersByTimeAsync(0);
  expect(children).toHaveLength(2);
  children[0]!.emit('exit', null, 'SIGTERM');
  await vi.advanceTimersByTimeAsync(0);
  host.publish({ ...createDisplayState(), updatedAt: 42 }, createFrame());
  await vi.advanceTimersByTimeAsync(0);
  (children[1]!.stdout as PassThrough).write('{"type":"ready"}\n');
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(host.available).toBe(true);
  expect.soft(String((children[1]!.stdin as PassThrough).read())).toContain('"updatedAt":42');
  expect.soft(h.spawn).toHaveBeenCalledTimes(2);
  host.stop();
  expect(children[1]!.killed).toBe(true);
});

it('flushes native update when ACP vendorIcon changes and deduplicates identical updates', async () => {
  const child = createFakeChild();
  h.spawn.mockReturnValue(child);
  const { MacAgentIslandNativeHost } = await import('../MacAgentIslandNativeHost.js');
  const host = new MacAgentIslandNativeHost(createOptions());
  const baseState = createAgentIslandState();
  applyAgentIslandUserPrompt(
    baseState,
    { sessionId: 'acp-dedup', agentKind: 'acp', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' },
    'Run AGY',
    1_000,
  );
  const agyDisplay = buildAgentIslandDisplayState(baseState, 1_000);
  host.publish(agyDisplay, createFrame());
  await vi.advanceTimersByTimeAsync(0);
  (child.stdout as PassThrough).write('{"type":"ready"}\n');
  await vi.advanceTimersByTimeAsync(0);

  const firstPayload = String((child.stdin as PassThrough).read());
  expect(firstPayload).toContain('"vendorIcon":"antigravity"');

  host.publish({ ...agyDisplay, updatedAt: 1_500 }, createFrame());
  await vi.advanceTimersByTimeAsync(100);
  expect((child.stdin as PassThrough).read()).toBeNull();

  applyAgentIslandEvent(
    baseState,
    { sessionId: 'acp-dedup', agentKind: 'acp', providerId: 'acp-plugin:other:harness' },
    { type: 'status', data: { isRunning: true, status: 'Running' } },
    2_000,
  );
  host.publish(buildAgentIslandDisplayState(baseState, 2_000), createFrame());
  await vi.advanceTimersByTimeAsync(100);
  const secondPayload = String((child.stdin as PassThrough).read());
  expect(secondPayload).toContain('"agentKind":"acp"');
  expect(secondPayload).not.toContain('"vendorIcon":"antigravity"');

  host.stop();
});
