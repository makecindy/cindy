import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { configuredHttpServers, type ConfiguredHttpServer } from './execServerDiscovery';

const READ_TIMEOUT_MS = 5_000;
const CONFIG_PATHS = [['mcp_servers']];

interface HttpServersInput {
  codexPath: string;
  cwd: string;
  log?: { warn(message: string): void };
}

const taskServers = new Map<string, Promise<ConfiguredHttpServer[]>>();

export function httpServersRequest(id: string, cwd: string): Record<string, unknown> {
  return {
    id, method: 'environmentConfig/read',
    params: { cwd: pathToFileURL(cwd).href, configPaths: CONFIG_PATHS, requirementsPaths: CONFIG_PATHS },
  };
}

function readHttpServers({ codexPath, cwd }: HttpServersInput): Promise<ConfiguredHttpServer[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(codexPath, ['exec-server', '--listen', 'stdio://'], {
      cwd, env: process.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const unavailable = () => finish(() => reject(new Error('MCP configuration unavailable')));
    const timer = setTimeout(unavailable, READ_TIMEOUT_MS);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      child.kill();
      settle();
    };
    child.on('error', unavailable);
    child.on('close', unavailable);
    child.stdin.on('error', unavailable);
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const reply = JSON.parse(line) as { id?: unknown; result?: unknown };
        if (reply.id === 'initialize') {
          send({ method: 'initialized', params: {} });
          send(httpServersRequest('servers', cwd));
        } else if (reply.id === 'servers') {
          const servers = configuredHttpServers(reply.result);
          finish(() => resolve(servers));
        }
      } catch {
        unavailable();
      }
    });
    send({ id: 'initialize', method: 'initialize', params: { clientName: 'cindy', clientVersion: '1' } });
  });
}

export function httpServersForTask(sessionId: string, input: HttpServersInput): Promise<ConfiguredHttpServer[]> {
  let servers = taskServers.get(sessionId);
  if (!servers) {
    servers = readHttpServers(input).catch(() => {
      input.log?.warn('remote agent: MCP configuration could not be read when the task started');
      return [];
    });
    taskServers.set(sessionId, servers);
  }
  return servers;
}
