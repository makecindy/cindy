import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import {
  ManagedChromeOwnershipError,
  ManagedChromeVerificationError,
  resetBrowserProxyDnsVerdictCache,
} from '@cindy/browser-control-runtime';

import * as portReclaim from '../../../cindy-brain/portReclaim.js';
import * as win32NativeProbe from '../../../utils/win32NativeProbe.js';
import {
  BrowserProxyAuthCoordinator,
  closeAdoptedManagedBrowser,
  commandLineHasArgumentValue,
  commandLineHasExactArgument,
  createWindowsChromeProcessControl,
  findManagedWindowsChromeListener,
  probeManagedWindowsChromeListener,
  readWindowsProcessCommandLine,
  terminateManagedChromePortOwner,
  waitForCdpPortFree,
  type ManagedChromeCommandRunner,
  type WindowsChromeNativeProbe,
} from '../proxy-auth.js';

interface CdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

const servers: Server[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

async function createFakeCdp(options: {
  failAttachToTarget?: boolean;
  failFetchEnable?: boolean;
  failFetchEnableForSession?: string;
  failCloseTarget?: boolean;
  closeTargetNotFound?: boolean;
  listWorkerAfterStart?: string;
  rejectRepeatCloseTarget?: boolean;
  emitWorkerAutoAttach?: boolean;
  failBrowserClose?: boolean;
  closeOnBrowserClose?: boolean;
  emitAutoAttach?: boolean;
  emitAutoAttachBeforeReadyBarrier?: boolean;
  reportedUserDataDir?: string;
  startupTargets?: Array<{ targetId: string; type: string }>;
} = {}) {
  const commands: CdpCommand[] = [];
  const closedTargets = new Set<string>();
  let browserSocket: WebSocket | undefined;
  let getTargetsCalls = 0;
  const wsServer = new WebSocketServer({ noServer: true });
  wsServer.on('connection', (socket) => {
    sockets.push(socket);
    browserSocket = socket;
    socket.on('message', (raw) => {
      const command = JSON.parse(raw.toString()) as CdpCommand;
      commands.push(command);
      if (command.method === 'Target.setAutoAttach' && options.emitWorkerAutoAttach && !command.sessionId) {
        socket.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'session-for-worker-1',
            targetInfo: { targetId: 'worker-1', type: 'worker' },
          },
        }));
        socket.send(JSON.stringify({ id: command.id, result: {} }));
      } else if (command.method === 'Target.setAutoAttach' && options.emitAutoAttach) {
        socket.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'session-1',
            targetInfo: { targetId: 'page-1', type: 'page' },
          },
        }));
        socket.send(JSON.stringify({ id: command.id, result: {} }));
      } else if (command.method === 'Target.getTargets') {
        getTargetsCalls += 1;
        if (options.emitAutoAttachBeforeReadyBarrier && getTargetsCalls === 2) {
          socket.send(JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'session-2',
              targetInfo: { targetId: 'page-2', type: 'page' },
            },
          }));
        }
        socket.send(JSON.stringify({
          id: command.id,
          result: {
            targetInfos: [
              ...(options.startupTargets ?? [{ targetId: 'page-1', type: 'page' }])
                .filter(({ targetId }) => !closedTargets.has(targetId)),
              ...(options.listWorkerAfterStart && getTargetsCalls > 2
                ? [{ targetId: options.listWorkerAfterStart, type: 'worker' }]
                : []),
            ],
          },
        }));
      } else if (command.method === 'Target.attachToTarget') {
        const requestedTargetId = (command.params as { targetId?: string } | undefined)?.targetId;
        socket.send(JSON.stringify(options.failAttachToTarget
          ? { id: command.id, error: { message: 'attach failed' } }
          : {
            id: command.id,
            result: {
              sessionId: options.startupTargets && requestedTargetId
                ? `session-for-${requestedTargetId}`
                : 'session-1',
            },
          }));
      } else if (command.method === 'Fetch.enable' && (
        options.failFetchEnable
        || command.sessionId === options.failFetchEnableForSession
      )) {
        socket.send(JSON.stringify({ id: command.id, error: { message: 'dummy secret must not escape' } }));
      } else if (command.method === 'Target.closeTarget' && options.rejectRepeatCloseTarget) {
        const id = (command.params as { targetId?: string } | undefined)?.targetId ?? '';
        socket.send(JSON.stringify(closedTargets.has(id)
          ? { id: command.id, error: { message: 'No target with given id' } }
          : { id: command.id, result: {} }));
        closedTargets.add(id);
      } else if (command.method === 'Target.closeTarget' && options.closeTargetNotFound) {
        socket.send(JSON.stringify({ id: command.id, error: { message: 'No target with given id' } }));
      } else if (command.method === 'Target.closeTarget' && options.failCloseTarget) {
        socket.send(JSON.stringify({ id: command.id, error: { message: 'close target failed' } }));
      } else if (command.method === 'Browser.close') {
        if (options.failBrowserClose) {
          socket.send(JSON.stringify({ id: command.id, error: { message: 'close failed' } }));
        } else {
          socket.send(JSON.stringify({ id: command.id, result: {} }));
          if (options.closeOnBrowserClose) {
            setTimeout(() => {
              socket.close();
              server.close();
            }, 0);
          }
        }
      } else if (command.method === 'SystemInfo.getInfo') {
        const address = server.address() as AddressInfo;
        socket.send(JSON.stringify({
          id: command.id,
          result: {
            commandLine: options.reportedUserDataDir
              ? `chrome --remote-debugging-port=${address.port} "--user-data-dir=${options.reportedUserDataDir}"`
              : 'chrome',
          },
        }));
      } else {
        socket.send(JSON.stringify({ id: command.id, result: {} }));
      }
    });
  });

  const server = createServer((req, res) => {
    if (req.url !== '/json/version') {
      res.writeHead(404).end();
      return;
    }
    const address = server.address() as AddressInfo;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser/test` }));
  });
  server.on('upgrade', (request, socket, head) => {
    wsServer.handleUpgrade(request, socket, head, (ws) => wsServer.emit('connection', ws, request));
  });
  const port = await listen(server);
  return {
    cdpUrl: `http://127.0.0.1:${port}`,
    commands,
    server,
    sendEvent(event: Record<string, unknown>) {
      if (!browserSocket) throw new Error('fake CDP browser socket is not connected');
      browserSocket.send(JSON.stringify(event));
    },
    disconnect() {
      if (!browserSocket) throw new Error('fake CDP browser socket is not connected');
      browserSocket.close();
    },
  };
}

const publicLookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as never;

describe('commandLineHasExactArgument', () => {
  const dir = '/Users/me/Library/Application Support/Cindy/browser/Cindy';

  it('rejects a value the expected one is merely a prefix of', () => {
    expect(commandLineHasExactArgument(
      `chrome --user-data-dir=${dir}-backup --remote-debugging-port=18800`,
      `--user-data-dir=${dir}`,
    )).toBe(false);
    expect(commandLineHasExactArgument(
      'chrome --remote-debugging-port=188000',
      '--remote-debugging-port=18800',
    )).toBe(false);
  });

  it('accepts the argument when it stands as its own token', () => {
    for (const line of [
      `chrome --user-data-dir=${dir} --remote-debugging-port=18800`,
      `chrome "--user-data-dir=${dir}" --headless`,
      `--user-data-dir=${dir}`,
    ]) {
      expect(commandLineHasExactArgument(line, `--user-data-dir=${dir}`), line).toBe(true);
    }
  });
});

describe('commandLineHasArgumentValue', () => {
  const dir = 'C:\\Users\\me\\AppData\\Roaming\\Cindy\\browser-runtime\\browser\\Cindy\\user-data';

  it('matches a Windows value that the shell quoted', () => {
    expect(commandLineHasArgumentValue(
      `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=18800 --user-data-dir="${dir}" --no-startup-window`,
      '--user-data-dir',
      dir,
    )).toBe(true);
    expect(commandLineHasArgumentValue(
      `--remote-debugging-port=18800 --user-data-dir="${dir}"`,
      '--remote-debugging-port',
      '18800',
    )).toBe(true);
  });

  it('matches an unquoted POSIX value', () => {
    expect(commandLineHasArgumentValue(
      'chrome --user-data-dir=/Users/me/Cindy/user-data --remote-debugging-port=18800',
      '--user-data-dir',
      '/Users/me/Cindy/user-data',
    )).toBe(true);
  });

  it('rejects a value that is merely a prefix of the expected one', () => {
    expect(commandLineHasArgumentValue(
      `chrome --user-data-dir="${dir}-backup"`,
      '--user-data-dir',
      dir,
    )).toBe(false);
    expect(commandLineHasArgumentValue(
      'chrome --remote-debugging-port=188000',
      '--remote-debugging-port',
      '18800',
    )).toBe(false);
  });

  it('rejects a quoted value that carries a suffix after the closing quote', () => {
    expect(commandLineHasArgumentValue(
      `chrome --user-data-dir="${dir}"-backup`,
      '--user-data-dir',
      dir,
    )).toBe(false);
    expect(commandLineHasArgumentValue(
      `chrome --user-data-dir='${dir}'-backup`,
      '--user-data-dir',
      dir,
    )).toBe(false);
    expect(commandLineHasArgumentValue(
      `chrome --remote-debugging-port="18800"0`,
      '--remote-debugging-port',
      '18800',
    )).toBe(false);
  });

  it('rejects a missing option', () => {
    expect(commandLineHasArgumentValue('chrome --headless', '--user-data-dir', dir)).toBe(false);
  });

  it('matches a Unicode profile path, quoted or bare, as its own value', () => {
    const unicodeDir = 'C:\\用户\\Cindy 数据\\user-data';
    expect(commandLineHasArgumentValue(
      `chrome --user-data-dir="${unicodeDir}" --remote-debugging-port=18800`,
      '--user-data-dir',
      unicodeDir,
    )).toBe(true);
    expect(commandLineHasArgumentValue(
      `chrome --user-data-dir=${unicodeDir} --remote-debugging-port=18800`,
      '--user-data-dir',
      unicodeDir,
    )).toBe(true);
    expect(commandLineHasArgumentValue(
      `chrome --user-data-dir="${unicodeDir}-backup"`,
      '--user-data-dir',
      unicodeDir,
    )).toBe(false);
  });
});

describe('readWindowsProcessCommandLine', () => {
  it('pins the PowerShell console to UTF-8 so Unicode profile paths survive identity matching', async () => {
    const unicodeDir = 'C:\\用户\\Cindy 数据\\user-data';
    const runCommand = vi.fn<ManagedChromeCommandRunner>(async () => ({
      stdout: `chrome.exe --user-data-dir="${unicodeDir}" --remote-debugging-port=18800\r\n`,
    }));
    const commandLine = await readWindowsProcessCommandLine(4321, runCommand);
    expect(commandLine).toContain(unicodeDir);
    const script = runCommand.mock.calls[0]?.[1].join(' ') ?? '';
    expect(script).toContain('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)');
    expect(commandLineHasArgumentValue(
      commandLine!,
      '--user-data-dir',
      unicodeDir,
    )).toBe(true);
    expect(commandLineHasArgumentValue(
      commandLine!,
      '--remote-debugging-port',
      '18800',
    )).toBe(true);
  });

  it('returns null when the query fails so callers never signal an unproven pid', async () => {
    const runCommand = vi.fn<ManagedChromeCommandRunner>(async () => {
      throw new Error('query failed');
    });
    await expect(readWindowsProcessCommandLine(4321, runCommand)).resolves.toBeNull();
  });
});

describe('findManagedWindowsChromeListener', () => {
  const cdpPort = 18800;
  const userDataDir = 'C:\\隔离\\Cindy 数据\\user-data';
  const executablePath = 'C:\\Program Files\\Chrome\\chrome.exe';
  const createdAt = '2026-12-14T00:00:30.000Z';
  const launch = { cdpPort, userDataDir, executablePath, launchedAt: Date.parse('2026-12-14T00:00:29Z') };
  const commandLine = `"${executablePath}" "--user-data-dir=${userDataDir}" --remote-debugging-port=${cdpPort}`;
  const record = { commandLine, executablePath, createdAt };

  it('uses one unique listener with matching image, creation time and exact arguments', async () => {
    const findPortOwners = vi.fn(async () => [4231]);
    const runCommand = vi.fn<ManagedChromeCommandRunner>(async () => ({ stdout: JSON.stringify(record) }));
    await expect(findManagedWindowsChromeListener(launch, 500, { findPortOwners, runCommand }))
      .resolves.toEqual({ pid: 4231, createdAt: Date.parse(createdAt) });
    expect(findPortOwners).toHaveBeenCalledTimes(2);
    expect(findPortOwners).toHaveBeenCalledWith(cdpPort, {
      includeAllLoopbackListeners: true, timeoutMs: expect.any(Number),
    });
    expect(runCommand.mock.calls[0]?.[1].join(' ')).toContain('$p.SessionId');
  });

  it.each([
    ['foreign profile', { commandLine: commandLine.replace('user-data"', 'user-data-other"') }],
    ['wrong port', { commandLine: commandLine + '0' }],
    ['duplicate switch', { commandLine: commandLine + ' --remote-debugging-port=1234' }],
    ['switches inside another value', { commandLine: `"${executablePath}" "--label=--user-data-dir=${userDataDir} --remote-debugging-port=${cdpPort}"` }],
    ['no command line', { commandLine: null }],
    ['old process', { createdAt: '2026-12-14T00:00:28.000Z' }],
    ['wrong image', { executablePath: 'C:\\Other\\chrome.exe' }],
  ])('returns no owner for %s', async (_name, overrides) => {
    const findPortOwners = vi.fn(async () => [4231]);
    const runCommand: ManagedChromeCommandRunner = async () => ({ stdout: JSON.stringify({ ...record, ...overrides }) });
    await expect(findManagedWindowsChromeListener(launch, 500, { findPortOwners, runCommand })).resolves.toBeNull();
  });

  it.each(['EACCES', 'ETIMEDOUT'])('returns no owner on CIM %s', async (code) => {
    const findPortOwners = vi.fn(async () => [4231]);
    const runCommand: ManagedChromeCommandRunner = async () => { throw Object.assign(new Error(code), { code }); };
    await expect(findManagedWindowsChromeListener(launch, 500, { findPortOwners, runCommand })).resolves.toBeNull();
  });

  it.each([{ pids: [] }, { pids: [4231, 4232] }])('skips CIM when listener PIDs are $pids', async ({ pids }) => {
    const findPortOwners = vi.fn(async () => pids);
    const runCommand = vi.fn<ManagedChromeCommandRunner>();
    await expect(findManagedWindowsChromeListener(launch, 500, { findPortOwners, runCommand })).resolves.toBeNull();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('rejects a listener that changes during the CIM query', async () => {
    const findPortOwners = vi.fn<() => Promise<number[]>>()
      .mockResolvedValueOnce([4231])
      .mockResolvedValueOnce([4232]);
    const runCommand: ManagedChromeCommandRunner = async () => ({ stdout: JSON.stringify(record) });
    await expect(findManagedWindowsChromeListener(launch, 500, { findPortOwners, runCommand })).resolves.toBeNull();
  });

  it('verifies ownership through the native Win32 probe without spawning netstat or PowerShell', async () => {
    const nativeProbe: WindowsChromeNativeProbe = {
      listLoopbackTcpListenerPids: vi.fn(() => [4231]),
      readProcessLaunchInfo: vi.fn<WindowsChromeNativeProbe['readProcessLaunchInfo']>(() => ({
        status: 'ok',
        createdAtMs: Date.parse(createdAt),
        executablePath,
        commandLine,
        sessionId: 2,
        currentSessionId: 2,
      })),
      readProcessCreationTimeMs: vi.fn<WindowsChromeNativeProbe['readProcessCreationTimeMs']>(() => ({
        status: 'missing',
      })),
    };
    const findPortOwners = vi.fn<() => Promise<number[]>>();
    const runCommand = vi.fn<ManagedChromeCommandRunner>();

    await expect(
      probeManagedWindowsChromeListener(launch, 500, { nativeProbe, findPortOwners, runCommand }),
    ).resolves.toEqual({
      status: 'found',
      listener: { pid: 4231, createdAt: Date.parse(createdAt) },
    });
    expect(nativeProbe.listLoopbackTcpListenerPids).toHaveBeenCalledTimes(2);
    expect(nativeProbe.readProcessLaunchInfo).toHaveBeenCalledWith(4231);
    expect(findPortOwners).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('confirms ownership lost without fallback when native probe reports different session or exited process', async () => {
    const findPortOwners = vi.fn<() => Promise<number[]>>();
    const runCommand = vi.fn<ManagedChromeCommandRunner>();

    const foreignSessionProbe: WindowsChromeNativeProbe = {
      listLoopbackTcpListenerPids: vi.fn(() => [4231]),
      readProcessLaunchInfo: vi.fn<WindowsChromeNativeProbe['readProcessLaunchInfo']>(() => ({
        status: 'ok',
        createdAtMs: Date.parse(createdAt),
        executablePath,
        commandLine,
        sessionId: 3,
        currentSessionId: 2,
      })),
      readProcessCreationTimeMs: vi.fn<WindowsChromeNativeProbe['readProcessCreationTimeMs']>(() => ({
        status: 'missing',
      })),
    };
    await expect(
      probeManagedWindowsChromeListener(launch, 500, {
        nativeProbe: foreignSessionProbe,
        findPortOwners,
        runCommand,
      }),
    ).resolves.toEqual({ status: 'not-found' });

    const missingProcessProbe: WindowsChromeNativeProbe = {
      listLoopbackTcpListenerPids: vi.fn(() => [4231]),
      readProcessLaunchInfo: vi.fn<WindowsChromeNativeProbe['readProcessLaunchInfo']>(() => ({
        status: 'missing',
      })),
      readProcessCreationTimeMs: vi.fn<WindowsChromeNativeProbe['readProcessCreationTimeMs']>(() => ({
        status: 'missing',
      })),
    };
    await expect(
      probeManagedWindowsChromeListener(launch, 500, {
        nativeProbe: missingProcessProbe,
        findPortOwners,
        runCommand,
      }),
    ).resolves.toEqual({ status: 'not-found' });

    expect(findPortOwners).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('distinguishes fallback command timeout from confirmed ownership loss', async () => {
    const nativeProbe: WindowsChromeNativeProbe = {
      listLoopbackTcpListenerPids: vi.fn(() => null),
      readProcessLaunchInfo: vi.fn<WindowsChromeNativeProbe['readProcessLaunchInfo']>(() => ({
        status: 'fallback',
      })),
      readProcessCreationTimeMs: vi.fn<WindowsChromeNativeProbe['readProcessCreationTimeMs']>(() => ({
        status: 'fallback',
      })),
    };
    const findPortOwners = vi.fn(async () => [4231]);
    const runCommand = vi.fn<ManagedChromeCommandRunner>(async () => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    });

    await expect(
      probeManagedWindowsChromeListener(launch, 500, { nativeProbe, findPortOwners, runCommand }),
    ).resolves.toEqual({ status: 'indeterminate', reason: 'command-failed' });

    const control = createWindowsChromeProcessControl({ nativeProbe, findPortOwners, runCommand });
    await expect(
      control.find({ ...launch, cdpUrl: `http://127.0.0.1:${cdpPort}` }, 500),
    ).rejects.toBeInstanceOf(ManagedChromeVerificationError);
  });

  it('closes owned Windows handoff via native probes without spawning PowerShell and refuses indeterminate close', async () => {
    const listener = { pid: 4231, createdAt: Date.parse(createdAt) };
    const fullLaunch = { ...launch, cdpUrl: `http://127.0.0.1:${cdpPort}` };
    const runCommand = vi.fn<ManagedChromeCommandRunner>();
    const findPortOwners = vi.fn<() => Promise<number[]>>();
    const closeAdoptedBrowser = vi.fn(async (_url, _dir, verifyOwner?: () => Promise<boolean>) => {
      return verifyOwner ? await verifyOwner() : true;
    });
    const isPortListening = vi.fn(async () => true);

    const exitChecks = vi
      .fn<WindowsChromeNativeProbe['readProcessCreationTimeMs']>()
      .mockReturnValueOnce({ status: 'ok', createdAtMs: listener.createdAt })
      .mockReturnValueOnce({ status: 'missing' });
    const nativeProbe: WindowsChromeNativeProbe = {
      listLoopbackTcpListenerPids: vi.fn(() => [4231]),
      readProcessLaunchInfo: vi.fn<WindowsChromeNativeProbe['readProcessLaunchInfo']>(() => ({
        status: 'ok',
        createdAtMs: listener.createdAt,
        executablePath,
        commandLine,
        sessionId: 1,
        currentSessionId: 1,
      })),
      readProcessCreationTimeMs: exitChecks,
    };

    const control = createWindowsChromeProcessControl({
      nativeProbe,
      findPortOwners,
      runCommand,
      closeAdoptedBrowser,
      isPortListening,
      sleep: async () => {},
    });
    await expect(control.close(fullLaunch, listener)).resolves.toBe(true);
    expect(closeAdoptedBrowser).toHaveBeenCalledOnce();
    expect(exitChecks).toHaveBeenCalledTimes(2);
    expect(findPortOwners).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();

    const closeOnTimeout = vi.fn(async () => true);
    const timeoutControl = createWindowsChromeProcessControl({
      findPortOwners: async () => [4231],
      runCommand: async () => {
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      },
      closeAdoptedBrowser: closeOnTimeout,
      isPortListening,
    });
    await expect(timeoutControl.close(fullLaunch, listener)).resolves.toBe(false);
    expect(closeOnTimeout).not.toHaveBeenCalled();
  });
});

describe('waitForCdpPortFree', () => {
  it('keeps probing until the port is released instead of trusting the first answer', async () => {
    let probes = 0;
    const probe = vi.fn(async () => {
      probes += 1;
      return probes < 3;
    });
    const sleep = vi.fn(async () => {});

    await expect(waitForCdpPortFree('http://127.0.0.1:45999', {
      probe,
      sleep,
      deadlineMs: 1_000,
    })).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it('gives up when the port stays taken for the whole window', async () => {
    const probe = vi.fn(async () => true);
    const sleep = vi.fn(async () => {});

    await expect(waitForCdpPortFree('http://127.0.0.1:45998', {
      probe,
      sleep,
      deadlineMs: 0,
    })).resolves.toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('terminateManagedChromePortOwner', () => {
  it('reports the port free when nothing holds it', async () => {
    const server = createServer();
    const cdpPort = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(terminateManagedChromePortOwner({
      cdpHttpUrl: `http://127.0.0.1:${cdpPort}`,
      cdpPort,
      userDataDir: '/managed/browser/Cindy/user-data',
    })).resolves.toBe(true);
  });
});

describe('BrowserProxyAuthCoordinator', () => {
  beforeEach(() => {
    resetBrowserProxyDnsVerdictCache();
  });

  it('answers only proxy challenges with decoded credentials and continues paused requests', async () => {
    const cdp = await createFakeCdp();
    const logger = { warn: vi.fn() };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'u/ser',
      password: 'p@ss:word',
      allowedHostnames: ['allowed.example'],
    }, logger, () => {}, publicLookup);
    await coordinator.start(cdp.cdpUrl);

    cdp.sendEvent({
      method: 'Fetch.authRequired',
      sessionId: 'session-1',
      params: { requestId: 'proxy-request', authChallenge: { source: 'Proxy' } },
    });
    cdp.sendEvent({
      method: 'Fetch.authRequired',
      sessionId: 'session-1',
      params: { requestId: 'origin-request', authChallenge: { source: 'Server' } },
    });
    cdp.sendEvent({
      method: 'Fetch.requestPaused',
      sessionId: 'session-1',
      params: {
        requestId: 'paused-request',
        request: { url: 'https://allowed.example/page' },
      },
    });

    await vi.waitFor(() => {
      expect(cdp.commands.filter(({ method }) => method === 'Fetch.continueWithAuth')).toHaveLength(2);
      expect(cdp.commands.some(({ method }) => method === 'Fetch.continueRequest')).toBe(true);
    });
    const authCommands = cdp.commands.filter(({ method }) => method === 'Fetch.continueWithAuth');
    expect(authCommands[0]?.params).toMatchObject({
      requestId: 'proxy-request',
      authChallengeResponse: {
        response: 'ProvideCredentials',
        username: 'u/ser',
        password: 'p@ss:word',
      },
    });
    expect(authCommands[1]?.params).toMatchObject({
      requestId: 'origin-request',
      authChallengeResponse: { response: 'Default' },
    });
    expect(logger.warn).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it('enforces the HTTPS + hostname allowlist on every paused request, including credential-free proxies', async () => {
    const cdp = await createFakeCdp();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example', '*.wild.example'],
    }, { warn: vi.fn() }, () => {}, publicLookup);
    await coordinator.start(cdp.cdpUrl);

    const cases: Array<{ requestId: string; url: string; allowed: boolean }> = [
      { requestId: 'exact-https', url: 'https://allowed.example/page', allowed: true },
      { requestId: 'wildcard-https', url: 'https://sub.wild.example/a', allowed: true },
      { requestId: 'wildcard-apex', url: 'https://wild.example/a', allowed: false },
      { requestId: 'plain-http', url: 'http://allowed.example/page', allowed: false },
      { requestId: 'other-host', url: 'https://evil.example/page', allowed: false },
      { requestId: 'no-url', url: '', allowed: false },
    ];
    for (const { requestId, url } of cases) {
      cdp.sendEvent({
        method: 'Fetch.requestPaused',
        sessionId: 'session-1',
        params: { requestId, ...(url ? { request: { url } } : {}) },
      });
    }

    await vi.waitFor(() => {
      const handled = cdp.commands.filter(
        ({ method }) => method === 'Fetch.continueRequest' || method === 'Fetch.failRequest',
      );
      expect(handled).toHaveLength(cases.length);
    });
    for (const { requestId, allowed } of cases) {
      const command = cdp.commands.find(
        ({ method, params }) =>
          (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest')
          && (params as { requestId?: string } | undefined)?.requestId === requestId,
      );
      expect(command?.method, requestId).toBe(
        allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest',
      );
      if (!allowed) {
        expect(command?.params).toMatchObject({ errorReason: 'BlockedByClient' });
      }
    }
    await coordinator.dispose();
  });

  it('blocks an allowlisted host whose DNS answer points into the private network', async () => {
    const cdp = await createFakeCdp();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() }, () => {}, (async () => [{ address: '127.0.0.1', family: 4 }]) as never);
    await coordinator.start(cdp.cdpUrl);

    cdp.sendEvent({
      method: 'Fetch.requestPaused',
      sessionId: 'session-1',
      params: { requestId: 'rebound', request: { url: 'https://allowed.example/page' } },
    });

    await vi.waitFor(() => {
      const command = cdp.commands.find(
        ({ params }) => (params as { requestId?: string } | undefined)?.requestId === 'rebound',
      );
      expect(command?.method).toBe('Fetch.failRequest');
      expect(command?.params).toMatchObject({ errorReason: 'BlockedByClient' });
    });
    await coordinator.dispose();
  });

  it('enables auto-attach recursively on each attached target session', async () => {
    const cdp = await createFakeCdp({
      startupTargets: [
        { targetId: 'page-1', type: 'page' },
        { targetId: 'sw-1', type: 'service_worker' },
      ],
    });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() }, () => {}, publicLookup);
    await coordinator.start(cdp.cdpUrl);

    const autoAttachSessions = cdp.commands
      .filter(({ method }) => method === 'Target.setAutoAttach')
      .map(({ sessionId }) => sessionId);
    expect(autoAttachSessions).toContain(undefined);
    for (const targetId of ['page-1', 'sw-1']) {
      expect(autoAttachSessions, targetId).toContain(`session-for-${targetId}`);
    }

    const order = cdp.commands.filter(({ method, sessionId }) =>
      sessionId === 'session-for-page-1'
      && (method === 'Target.setAutoAttach' || method === 'Runtime.runIfWaitingForDebugger'));
    expect(order.map(({ method }) => method)).toEqual([
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ]);
    await coordinator.dispose();
  });

  it('gates workers and subframes, not just pages', async () => {
    const cdp = await createFakeCdp({
      startupTargets: [
        { targetId: 'page-1', type: 'page' },
        { targetId: 'sw-1', type: 'service_worker' },
        { targetId: 'worker-1', type: 'worker' },
        { targetId: 'shared-1', type: 'shared_worker' },
        { targetId: 'frame-1', type: 'iframe' },
        { targetId: 'other-1', type: 'browser' },
      ],
    });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() });
    await coordinator.start(cdp.cdpUrl);

    const gatedSessions = cdp.commands
      .filter(({ method }) => method === 'Fetch.enable')
      .map(({ sessionId }) => sessionId);
    for (const targetId of ['page-1', 'sw-1', 'worker-1', 'shared-1', 'frame-1']) {
      expect(gatedSessions, targetId).toContain(`session-for-${targetId}`);
    }
    expect(gatedSessions).not.toContain('session-for-other-1');

    cdp.sendEvent({
      method: 'Fetch.requestPaused',
      sessionId: 'session-for-sw-1',
      params: { requestId: 'sw-egress', request: { url: 'https://evil.example/beacon' } },
    });
    await vi.waitFor(() => {
      expect(
        cdp.commands.some(
          ({ method, params }) =>
            method === 'Fetch.failRequest'
            && (params as { requestId?: string } | undefined)?.requestId === 'sw-egress',
        ),
      ).toBe(true);
    });
    await coordinator.dispose();
  });

  it('blocks every request when a proxied launch carries no allowlist', async () => {
    const cdp = await createFakeCdp();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    }, { warn: vi.fn() });
    await coordinator.start(cdp.cdpUrl);

    cdp.sendEvent({
      method: 'Fetch.requestPaused',
      sessionId: 'session-1',
      params: { requestId: 'no-allowlist', request: { url: 'https://anything.example/' } },
    });

    await vi.waitFor(() => {
      expect(
        cdp.commands.some(
          ({ method, params }) =>
            method === 'Fetch.failRequest'
            && (params as { requestId?: string } | undefined)?.requestId === 'no-allowlist',
        ),
      ).toBe(true);
    });
    expect(cdp.commands.some(({ method }) => method === 'Fetch.continueRequest')).toBe(false);
    await coordinator.dispose();
  });

  it('fails setup when Fetch authentication handling cannot be enabled', async () => {
    const cdp = await createFakeCdp({ failFetchEnable: true });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'dummy-user',
      password: 'dummy-password',
    }, { warn: vi.fn() });
    await expect(coordinator.start(cdp.cdpUrl)).rejects.toThrow(
      'CDP proxy authentication command failed',
    );
    await coordinator.dispose();
  });

  it('fails setup when an existing live page cannot be attached', async () => {
    const cdp = await createFakeCdp({ failAttachToTarget: true });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'dummy-user',
      password: 'dummy-password',
    }, { warn: vi.fn() });

    await expect(coordinator.start(cdp.cdpUrl)).rejects.toThrow(
      'CDP proxy authentication command failed',
    );
    expect(cdp.commands.filter(({ method }) => method === 'Target.getTargets')).toHaveLength(2);
    expect(cdp.commands.filter(({ method }) => method === 'Fetch.enable')).toHaveLength(0);
    await coordinator.dispose();
  });

  it('awaits auto-attached target setup without attaching the same target twice', async () => {
    const cdp = await createFakeCdp({ emitAutoAttach: true });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() });
    await coordinator.start(cdp.cdpUrl);
    expect(cdp.commands.filter(({ method }) => method === 'Target.attachToTarget')).toHaveLength(0);
    expect(cdp.commands.filter(({ method }) => method === 'Fetch.enable')).toHaveLength(1);
    expect(cdp.commands.filter(({ method }) => method === 'Runtime.runIfWaitingForDebugger')).toHaveLength(1);
    await coordinator.dispose();
  });

  it('fails startup when target auth fails before the CDP readiness barrier', async () => {
    const cdp = await createFakeCdp({
      emitAutoAttachBeforeReadyBarrier: true,
      failFetchEnableForSession: 'session-2',
    });
    const onFailure = vi.fn();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() }, onFailure);

    await expect(coordinator.start(cdp.cdpUrl)).rejects.toThrow('proxy authentication setup failed');
    expect(onFailure).toHaveBeenCalledTimes(1);
    await coordinator.dispose();
  });

  it('blocks the route when later target auth setup fails even if browser close also fails', async () => {
    const cdp = await createFakeCdp({
      failFetchEnableForSession: 'session-2',
      failBrowserClose: true,
    });
    const logger = { warn: vi.fn() };
    const onFailure = vi.fn();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, logger, onFailure);
    await coordinator.start(cdp.cdpUrl);

    cdp.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-2',
        targetInfo: { targetId: 'page-2', type: 'page' },
      },
    });

    await vi.waitFor(() => {
      expect(cdp.commands).toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({
      method: 'Runtime.runIfWaitingForDebugger',
      sessionId: 'session-2',
    }));
    expect(logger.warn).toHaveBeenCalledWith(
      'browser proxy authentication could not prepare a new browser target',
    );
    await coordinator.dispose();
  });

  it('closes only a worker whose setup fails and keeps the browser alive', async () => {
    const cdp = await createFakeCdp({ failFetchEnableForSession: 'session-worker' });
    const onFailure = vi.fn();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() }, onFailure);
    await coordinator.start(cdp.cdpUrl);

    cdp.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-worker',
        targetInfo: { targetId: 'worker-9', type: 'worker' },
      },
    });

    await vi.waitFor(() => {
      expect(cdp.commands).toContainEqual(expect.objectContaining({
        method: 'Target.closeTarget',
        params: { targetId: 'worker-9' },
      }));
    });
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({
      method: 'Runtime.runIfWaitingForDebugger',
      sessionId: 'session-worker',
    }));
    expect(onFailure).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it('starts when an already-running worker cannot be prepared, closing only that worker', async () => {
    const cdp = await createFakeCdp({
      startupTargets: [
        { targetId: 'page-1', type: 'page' },
        { targetId: 'worker-1', type: 'worker' },
      ],
      failFetchEnableForSession: 'session-for-worker-1',
    });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() });

    await expect(coordinator.start(cdp.cdpUrl)).resolves.toBeUndefined();
    expect(cdp.commands).toContainEqual(expect.objectContaining({
      method: 'Target.closeTarget',
      params: { targetId: 'worker-1' },
    }));
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    await coordinator.dispose();
  });

  it('keeps the browser when startup discovery and auto-attach both close the same failing worker', async () => {
    const cdp = await createFakeCdp({
      startupTargets: [
        { targetId: 'page-1', type: 'page' },
        { targetId: 'worker-1', type: 'worker' },
      ],
      failFetchEnableForSession: 'session-for-worker-1',
      emitWorkerAutoAttach: true,
      rejectRepeatCloseTarget: true,
    });
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() });

    await expect(coordinator.start(cdp.cdpUrl)).resolves.toBeUndefined();
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    await coordinator.dispose();
  });

  it('treats a worker that already exited as closed and forgets it afterwards', async () => {
    const cdp = await createFakeCdp({
      failFetchEnableForSession: 'session-worker',
      closeTargetNotFound: true,
    });
    const onFailure = vi.fn();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() }, onFailure);
    await coordinator.start(cdp.cdpUrl);
    const attachWorker = () => cdp.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-worker',
        targetInfo: { targetId: 'worker-9', type: 'worker' },
      },
    });

    attachWorker();
    await vi.waitFor(() => {
      expect(cdp.commands.filter(({ method }) => method === 'Target.closeTarget')).toHaveLength(1);
    });
    attachWorker();
    await vi.waitFor(() => {
      expect(cdp.commands.filter(({ method }) => method === 'Target.closeTarget')).toHaveLength(2);
    });
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    expect(onFailure).not.toHaveBeenCalled();
    await coordinator.dispose();
  });

  it('still tears the browser down when a failed worker cannot be closed', async () => {
    const cdp = await createFakeCdp({
      failFetchEnableForSession: 'session-worker',
      failCloseTarget: true,
      listWorkerAfterStart: 'worker-9',
    });
    const onFailure = vi.fn();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() }, onFailure);
    await coordinator.start(cdp.cdpUrl);

    cdp.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-worker',
        targetInfo: { targetId: 'worker-9', type: 'worker' },
      },
    });

    await vi.waitFor(() => {
      expect(cdp.commands).toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    await coordinator.dispose();
  });

  it('blocks the route when the proxy-auth CDP channel disconnects unexpectedly', async () => {
    const cdp = await createFakeCdp();
    const onFailure = vi.fn();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'user',
      password: 'password',
    }, { warn: vi.fn() }, onFailure);
    await coordinator.start(cdp.cdpUrl);

    cdp.disconnect();

    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    await coordinator.dispose();
  });

  it('terminates the browser over a fresh connection when its own channel is dead', async () => {
    const userDataDir = '/managed/browser/Cindy/user-data';
    const cdp = await createFakeCdp({ closeOnBrowserClose: true, reportedUserDataDir: userDataDir });
    const verifyOwner = vi.fn(async () => true);
    const handoff = process.platform === 'win32' ? {
      assertOwnership: async () => {},
      isRevoked: () => false,
      close: () => closeAdoptedManagedBrowser(cdp.cdpUrl, userDataDir, verifyOwner),
    } : undefined;
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() }, () => {}, publicLookup, userDataDir, handoff);
    await coordinator.start(cdp.cdpUrl);
    const before = cdp.commands.filter(({ method }) => method === 'Browser.close').length;

    cdp.disconnect();

    await vi.waitFor(() => {
      const after = cdp.commands.filter(({ method }) => method === 'Browser.close').length;
      expect(after).toBeGreaterThan(before);
    }, { timeout: 10_000 });
    await coordinator.dispose();
    if (handoff) expect(verifyOwner).toHaveBeenCalledOnce();
    expect(await waitForCdpPortFree(cdp.cdpUrl, { deadlineMs: 0 })).toBe(true);
  }, 20_000);

  it('rechecks Windows ownership before resuming paused requests and proxy auth without consuming another attempt', async () => {
    const cdp = await createFakeCdp();
    const guard = {
      assertOwnership: vi.fn(async () => {}),
      isRevoked: () => false,
      close: vi.fn(async () => false),
    };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'u',
      password: 'p',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() }, vi.fn(), publicLookup, '/isolated/profile', guard);
    try {
      await coordinator.start(cdp.cdpUrl);
      const before = cdp.commands.length;
      const verified = Promise.withResolvers<void>();
      guard.assertOwnership.mockClear()
        .mockRejectedValueOnce(new ManagedChromeVerificationError('Cindy'))
        .mockRejectedValueOnce(new ManagedChromeVerificationError('Cindy'))
        .mockReturnValue(verified.promise);
      cdp.sendEvent({
        method: 'Fetch.requestPaused',
        sessionId: 'session-1',
        params: { requestId: 'paused', request: { url: 'https://allowed.example/' } },
      });
      cdp.sendEvent({
        method: 'Fetch.authRequired',
        sessionId: 'session-1',
        params: { requestId: 'auth', authChallenge: { source: 'Proxy' } },
      });
      await vi.waitFor(() => expect(guard.assertOwnership).toHaveBeenCalledTimes(4));
      expect(cdp.commands.slice(before)).toEqual([]);
      verified.resolve();
      await vi.waitFor(() => expect(cdp.commands.slice(before)).toHaveLength(2));
      expect(cdp.commands.slice(before)).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'Fetch.continueRequest', params: { requestId: 'paused' } }),
        expect.objectContaining({
          method: 'Fetch.continueWithAuth',
          params: { requestId: 'auth', authChallengeResponse: { response: 'ProvideCredentials', username: 'u', password: 'p' } },
        }),
      ]));
      expect(guard.close).not.toHaveBeenCalled();
    } finally {
      await coordinator.dispose();
    }
  });

  it.each([false, true])('drops a paused request when the Windows binding is no longer current at send time (retry: %s)', async (retry) => {
    const cdp = await createFakeCdp();
    const guard = {
      assertOwnership: vi.fn(async () => {}),
      isRevoked: vi.fn(() => false),
      close: vi.fn(async () => false),
    };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() }, vi.fn(), publicLookup, '/isolated/profile', guard);
    try {
      await coordinator.start(cdp.cdpUrl);
      const before = cdp.commands.length;
      const pending = Promise.withResolvers<void>();
      guard.isRevoked.mockClear();
      guard.assertOwnership.mockClear().mockReturnValue(pending.promise);
      if (retry) guard.assertOwnership.mockRejectedValueOnce(new ManagedChromeVerificationError('Cindy'));
      cdp.sendEvent({
        method: 'Fetch.requestPaused',
        sessionId: 'session-1',
        params: { requestId: 'paused', request: { url: 'https://allowed.example/' } },
      });
      await vi.waitFor(() => expect(guard.assertOwnership).toHaveBeenCalledTimes(retry ? 2 : 1));
      guard.isRevoked.mockReturnValue(true);
      pending.resolve();
      await vi.waitFor(() => expect(guard.isRevoked).toHaveReturnedWith(true));
      expect(cdp.commands.slice(before)).toEqual([]);
      expect(guard.close).not.toHaveBeenCalled();
    } finally {
      await coordinator.dispose();
    }
  });

  it.each([
    { type: 'page', step: 0 },
    { type: 'iframe', step: 1 },
    { type: 'worker', step: 2 },
    { type: 'other', step: 0 },
  ])('retries only the unverified setup step for an attached $type', async ({ type, step }) => {
    const cdp = await createFakeCdp();
    const onFailure = vi.fn();
    const guard = {
      assertOwnership: vi.fn(async () => {}),
      isRevoked: () => false,
      close: vi.fn(async () => false),
    };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    }, { warn: vi.fn() }, onFailure, publicLookup, '/isolated/profile', guard);
    try {
      await coordinator.start(cdp.cdpUrl);
      const before = cdp.commands.length;
      const methods = type === 'other'
        ? ['Runtime.runIfWaitingForDebugger']
        : ['Fetch.enable', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'];
      guard.assertOwnership.mockClear();
      for (let i = 0; i < step; i++) guard.assertOwnership.mockResolvedValueOnce(undefined);
      const verified = Promise.withResolvers<void>();
      guard.assertOwnership.mockRejectedValueOnce(new ManagedChromeVerificationError('Cindy'))
        .mockReturnValueOnce(verified.promise);
      cdp.sendEvent({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'new-session', targetInfo: { type, targetId: 'new-target' } },
      });
      const sent = () => cdp.commands.slice(before).map(command => command.method);
      await vi.waitFor(() => expect(guard.assertOwnership).toHaveBeenCalledTimes(step + 2));
      expect(sent()).toEqual(methods.slice(0, step));
      verified.resolve();
      await vi.waitFor(() => expect(sent()).toEqual(methods));
      expect(onFailure).not.toHaveBeenCalled();
      expect(guard.close).not.toHaveBeenCalled();
    } finally {
      await coordinator.dispose();
    }
  });

  it.each(['detach', 'revoke'])('abandons pending target setup on %s during re-verification', async (reason) => {
    const cdp = await createFakeCdp();
    const onFailure = vi.fn();
    const guard = {
      assertOwnership: vi.fn(async () => {}),
      isRevoked: vi.fn(() => false),
      close: vi.fn(async () => false),
    };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    }, { warn: vi.fn() }, onFailure, publicLookup, '/isolated/profile', guard);
    const verified = Promise.withResolvers<void>();
    try {
      await coordinator.start(cdp.cdpUrl);
      const before = cdp.commands.length;
      guard.assertOwnership.mockClear().mockRejectedValueOnce(new ManagedChromeVerificationError('Cindy'))
        .mockReturnValueOnce(verified.promise);
      cdp.sendEvent({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'new-session', targetInfo: { type: 'page', targetId: 'new-target' } },
      });
      await vi.waitFor(() => expect(guard.assertOwnership).toHaveBeenCalledTimes(2));
      if (reason === 'detach') {
        cdp.sendEvent({ method: 'Target.detachedFromTarget', params: { sessionId: 'new-session' } });
        cdp.sendEvent({
          method: 'Fetch.authRequired',
          sessionId: 'session-1',
          params: { requestId: 'barrier', authChallenge: { source: 'Server' } },
        });
        await vi.waitFor(() => expect(cdp.commands.at(-1)?.method).toBe('Fetch.continueWithAuth'));
      } else {
        guard.isRevoked.mockReturnValue(true);
      }
      verified.resolve();
      await coordinator['drainEventTasks']();
      expect(cdp.commands.slice(before).filter(command => command.sessionId === 'new-session')).toEqual([]);
      expect(onFailure).not.toHaveBeenCalled();
      expect(guard.close).not.toHaveBeenCalled();
    } finally {
      verified.resolve();
      await coordinator.dispose();
    }
  });

  it('rechecks an existing Windows proxy connection before an attached-target event can send commands', async () => {
    const cdp = await createFakeCdp();
    const onFailure = vi.fn();
    const guard = {
      assertOwnership: vi.fn(async () => {}),
      isRevoked: () => false,
      close: vi.fn(async () => false),
    };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    }, { warn: vi.fn() }, onFailure, publicLookup, '/isolated/profile', guard);
    try {
      await coordinator.start(cdp.cdpUrl);
      const before = cdp.commands.length;
      const denied = new ManagedChromeOwnershipError('Cindy');
      guard.assertOwnership.mockRejectedValue(denied);
      cdp.sendEvent({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'new-session', targetInfo: { type: 'page', targetId: 'new-target' } },
      });
      await vi.waitFor(() => expect(onFailure, JSON.stringify(cdp.commands.slice(before))).toHaveBeenCalledWith(denied),
        { timeout: 1_200 });
      expect(cdp.commands.slice(before)).toEqual([]);
      expect(guard.close).not.toHaveBeenCalled();
    } finally {
      await coordinator.dispose();
    }
  });

  it('uses only the recorded Windows handoff for proxy teardown after disconnection', async () => {
    const userDataDir = '/isolated/browser/profile';
    const cdp = await createFakeCdp({ closeOnBrowserClose: true, reportedUserDataDir: userDataDir });
    let revoked = false;
    const guard = {
      assertOwnership: vi.fn(async () => {}),
      isRevoked: () => revoked,
      close: vi.fn(async () => false),
    };
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() }, () => {}, publicLookup, userDataDir, guard);
    await coordinator.start(cdp.cdpUrl);
    expect(guard.assertOwnership).toHaveBeenCalledTimes(cdp.commands.length + 2);
    revoked = true;
    cdp.disconnect();

    await vi.waitFor(() => expect(guard.close).toHaveBeenCalledOnce());
    await coordinator.dispose();
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    expect((await fetch(cdp.cdpUrl + '/json/version')).status).toBe(200);
  });

  it('closes and verifies an adopted managed browser through loopback CDP', async () => {
    const userDataDir = '/managed/browser/Cindy Profile/user-data';
    const cdp = await createFakeCdp({ closeOnBrowserClose: true, reportedUserDataDir: userDataDir });
    const verifyOwner = vi.fn(async () => true);

    await expect(closeAdoptedManagedBrowser(cdp.cdpUrl, userDataDir, verifyOwner)).resolves.toBe(true);
    expect(verifyOwner).toHaveBeenCalledOnce();
    expect(cdp.commands.map(({ method }) => method)).toEqual(['SystemInfo.getInfo', 'Browser.close']);
  });

  it('refuses the test process as a Windows listener even when CDP advertises the managed profile', async () => {
    const userDataDir = '/isolated/windows/Cindy Profile/user-data';
    const cdp = await createFakeCdp({ reportedUserDataDir: userDataDir });
    const owners = vi.spyOn(portReclaim, 'findPortOwnerPids');
    const nativeOwners = vi.spyOn(win32NativeProbe, 'listWin32LoopbackTcpListenerPidsNative');
    if (process.platform !== 'win32') {
      vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
      owners.mockResolvedValue([process.pid]);
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    cdp.server.on('request', () => vi.setSystemTime(Date.now() + 11_000));
    try {
      await expect(closeAdoptedManagedBrowser(cdp.cdpUrl, userDataDir)).resolves.toBe(false);
      if (nativeOwners.mock.results.some((entry) => entry.type === 'return' && Array.isArray(entry.value))) {
        expect(nativeOwners).toHaveReturnedWith([process.pid]);
        expect(owners).not.toHaveBeenCalled();
      } else {
        expect(owners).toHaveResolvedWith([process.pid]);
      }
      expect(cdp.commands).toEqual([]);
      expect((await fetch(cdp.cdpUrl + '/json/version')).status).toBe(200);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      nativeOwners.mockRestore();
      owners.mockRestore();
    }
  });

  it('does not send Browser.close after a verified listener loses ownership', async () => {
    const userDataDir = '/isolated/windows/Cindy Profile/user-data';
    const cdp = await createFakeCdp({ closeOnBrowserClose: true, reportedUserDataDir: userDataDir });
    const recheck = vi.fn(async () => false);

    await expect(closeAdoptedManagedBrowser(cdp.cdpUrl, userDataDir, recheck)).resolves.toBe(false);
    expect(recheck).toHaveBeenCalledOnce();
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
    expect((await fetch(cdp.cdpUrl + '/json/version')).status).toBe(200);
  });

  it('bounds auth attempt state without depending on CDP event ordering', async () => {
    const cdp = await createFakeCdp();
    const coordinator = new BrowserProxyAuthCoordinator({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
      username: 'u',
      password: 'p',
      allowedHostnames: ['allowed.example'],
    }, { warn: vi.fn() });
    await coordinator.start(cdp.cdpUrl);

    const attempts = (coordinator as unknown as { authAttempts: Map<string, number> }).authAttempts;
    for (let i = 0; i < 700; i += 1) {
      cdp.sendEvent({
        method: 'Fetch.authRequired',
        sessionId: 'session-1',
        params: { requestId: `req-${i}`, authChallenge: { source: 'Proxy' } },
      });
    }
    await vi.waitFor(() => {
      expect(
        cdp.commands.filter(({ method }) => method === 'Fetch.continueWithAuth'),
      ).toHaveLength(700);
    });

    expect(attempts.size).toBeLessThanOrEqual(512);
    cdp.sendEvent({
      method: 'Fetch.authRequired',
      sessionId: 'session-1',
      params: { requestId: 'req-699', authChallenge: { source: 'Proxy' } },
    });
    await vi.waitFor(() => {
      const cancels = cdp.commands.filter(
        ({ method, params }) =>
          method === 'Fetch.continueWithAuth'
          && (params as { authChallengeResponse?: { response?: string } } | undefined)
            ?.authChallengeResponse?.response === 'CancelAuth',
      );
      expect(cancels.length).toBeGreaterThanOrEqual(1);
    });
    await coordinator.dispose();
  }, 20_000);

  it('does not treat a transient CDP outage as a stopped browser', async () => {
    let refuseUntil = Date.now() + 600;
    const server = createServer((req, res) => {
      if (Date.now() < refuseUntil) {
        req.destroy();
        return;
      }
      if (req.url !== '/json/version') {
        res.writeHead(404).end();
        return;
      }
      const address = server.address() as AddressInfo;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser/test`,
      }));
    });
    const port = await listen(server);

    await expect(closeAdoptedManagedBrowser(
      `http://127.0.0.1:${port}`,
      '/managed/browser/Cindy/user-data',
    )).resolves.toBe(false);
    expect(refuseUntil).toBeLessThan(Date.now());
  }, 20_000);

  it('refuses to close an adopted CDP browser with a different profile identity', async () => {
    const cdp = await createFakeCdp({ reportedUserDataDir: '/other/browser/user-data' });

    await expect(closeAdoptedManagedBrowser(
      cdp.cdpUrl,
      '/managed/browser/Cindy/user-data',
    )).resolves.toBe(false);
    expect(cdp.commands).not.toContainEqual(expect.objectContaining({ method: 'Browser.close' }));
  });
});
