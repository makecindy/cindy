import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { isBotMcpServerAllowed, isolatedBotProfile, LOCAL_AGENT_CLIENT, type StartSessionOptions } from '@cindy/maker-core';

import { configuredHttpServers, type ConfiguredHttpServer } from './execServerDiscovery';

const READ_TIMEOUT_MS = 5_000;
const CONFIG_PATHS = [['mcp_servers']];

type HttpServersTask = Pick<StartSessionOptions,
  'sessionId' | 'readOnlyTools' | 'reviewMode' | 'botRuntimeProfile' | typeof LOCAL_AGENT_CLIENT>;

interface HttpServersInput {
  codexPath: string | (() => string | undefined);
  cwd: string;
  onLocalProcess?(child: ChildProcess): void;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}

type ReadStage = 'start' | 'initialize' | 'read-config';
type ReadFailureCode = 'start-failed' | 'exited' | 'timeout' | 'unreadable' | 'error-reply';

class HttpServersReadError extends Error {
  constructor(readonly stage: ReadStage, readonly code: ReadFailureCode) {
    super('MCP configuration unavailable');
  }
}

const taskServers = new Map<string, Promise<ConfiguredHttpServer[]>>();

export function httpServersRequest(id: string, cwd: string): Record<string, unknown> {
  return {
    id, method: 'environmentConfig/read',
    params: { cwd: pathToFileURL(cwd).href, configPaths: CONFIG_PATHS, requirementsPaths: CONFIG_PATHS },
  };
}

function startExecServer({ codexPath, cwd }: HttpServersInput) {
  let binary: string | undefined;
  try {
    binary = typeof codexPath === 'function' ? codexPath() : codexPath;
  } catch {
    throw new HttpServersReadError('start', 'start-failed');
  }
  if (!binary) {
    throw new HttpServersReadError('start', 'start-failed');
  }
  try {
    return spawn(binary, ['exec-server', '--listen', 'stdio://'], {
      cwd, env: process.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
  } catch {
    throw new HttpServersReadError('start', 'start-failed');
  }
}

async function readHttpServers(input: HttpServersInput): Promise<ConfiguredHttpServer[]> {
  const child = startExecServer(input);
  return new Promise((resolve, reject) => {
    let stage: ReadStage = 'initialize';
    let finished = false;
    let lines: Interface | undefined;
    const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const finish = (settle: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines?.close();
      child.stdin?.destroy();
      child.kill('SIGKILL');
      settle();
    };
    const fail = (code: ReadFailureCode, failedStage = stage) => finish(() => reject(new HttpServersReadError(failedStage, code)));
    const timer = setTimeout(() => fail('timeout'), READ_TIMEOUT_MS);
    child.on('error', () => fail('start-failed', 'start'));
    child.on('close', () => fail('exited'));
    if (!child.stdin || !child.stdout) {
      fail('start-failed', 'start');
      return;
    }
    child.stdin.on('error', () => fail('exited'));
    child.stdout.on('error', () => fail('unreadable'));
    lines = createInterface({ input: child.stdout });
    lines.on('error', () => fail('unreadable'));
    lines.on('line', (line) => {
      if (finished) return;
      try {
        const reply = JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown };
        if (reply.id !== 'initialize' && reply.id !== 'servers') return;
        if (reply.error !== undefined) {
          fail('error-reply');
        } else if (reply.id === 'initialize') {
          stage = 'read-config';
          send({ method: 'initialized', params: {} });
          send(httpServersRequest('servers', input.cwd));
        } else {
          const servers = configuredHttpServers(reply.result);
          finish(() => resolve(servers));
        }
      } catch {
        fail('unreadable');
      }
    });
    try {
      input.onLocalProcess?.(child);
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    send({ id: 'initialize', method: 'initialize', params: { clientName: 'cindy', clientVersion: '1' } });
  });
}

export async function httpServersForTask(task: HttpServersTask, input: HttpServersInput): Promise<ConfiguredHttpServer[]> {
  if (task.readOnlyTools || task.reviewMode || task[LOCAL_AGENT_CLIENT]) return [];
  const sessionId = task.sessionId!;
  let servers = taskServers.get(sessionId);
  if (!servers) {
    servers = readHttpServers(input).catch((error: unknown) => {
      const { stage, code } = error instanceof HttpServersReadError ? error : { stage: 'unknown', code: 'unexpected' };
      input.log?.warn('remote agent: MCP configuration could not be read when the task started', { sessionId, stage, code });
      return [];
    });
    taskServers.set(sessionId, servers);
  }
  const policy = isolatedBotProfile(task.botRuntimeProfile)?.mcpPolicy;
  return (await servers).filter(({ name }) => isBotMcpServerAllowed(policy, name));
}
