import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { runPersonalPackageCommand } from '../personalBuild';

const originalPlatform = process.platform;
const nativeRequire = createRequire(import.meta.url);
const nodePty = nativeRequire('node-pty') as typeof import('node-pty');
const agents = nativeRequire('node-pty/lib/windowsPtyAgent');
const { WindowsTerminal } = nativeRequire('node-pty/lib/windowsTerminal');

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function launch(connected: boolean) {
  vi.useFakeTimers();
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    destroy: vi.fn((): void => {
      if (socket.destroyed) return;
      socket.destroyed = true;
      socket.emit('close');
    }),
  });
  const agent = {
    _innerPid: connected ? 123 : 0,
    _useConptyDll: false,
    outSocket: socket,
    inSocket: { destroy: vi.fn() },
    onError: vi.fn(),
    exitCode: undefined as number | undefined,
    _$onProcessExit(code: number) { this.exitCode = code; },
    kill: vi.fn((): void => agent._$onProcessExit(1)),
  };
  vi.spyOn(agents, 'WindowsPtyAgent').mockImplementation(function (...args: unknown[]) {
    agent._useConptyDll = Boolean(args[7]);
    return agent;
  });
  vi.spyOn(nodePty, 'spawn').mockImplementation((file, args, options) => new WindowsTerminal(file, args, options));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const abort = new AbortController();
  const result = runPersonalPackageCommand('node', ['package.js'], tmpdir(), {}, abort.signal);
  if (connected) socket.emit('ready_datapipe');
  return { agent, socket, abort, result };
}

it.each([true, false])('stops a Windows build before any output (connected=%s)', async connected => {
  const { agent, socket, abort, result } = launch(connected);
  const interrupted = expect(result).rejects.toMatchObject({ code: 'interrupted' });
  abort.abort();
  if (!connected) {
    agent._innerPid = 123;
    socket.emit('ready_datapipe');
  }
  expect(agent.kill).toHaveBeenCalledOnce();
  expect(agent._useConptyDll).toBe(true);
  await interrupted;
  expect(agent.inSocket.destroy).toHaveBeenCalledOnce();
});

it('releases the input pipe when a silent Windows build exits normally', async () => {
  const { agent, socket, result } = launch(true);
  agent._$onProcessExit(0);
  socket.destroy();
  expect(agent.inSocket.destroy).toHaveBeenCalledOnce();
  await expect(result).resolves.toBeUndefined();
  expect(agent.kill).not.toHaveBeenCalled();
});
