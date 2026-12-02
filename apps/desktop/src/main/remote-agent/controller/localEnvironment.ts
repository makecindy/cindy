import fsp from 'node:fs/promises';
import path from 'node:path';
import type { PiExtraSpawnConfig } from '@cindy/maker-core';
import type { LocalMcpTarget } from './router.js';

export function mcpTargets(extra: PiExtraSpawnConfig | null): Map<string, LocalMcpTarget> {
  const targets = new Map<string, LocalMcpTarget>();
  const bridge = extra?.mcpBridge;
  if (!bridge) return targets;
  for (const server of bridge.servers) {
    if (server.remote) {
      // 外部 HTTP MCP：请求头真值从本机 env 映射取(与本机 Pi 的 bridge 扩展同一口径)。
      const headers: Record<string, string> = {};
      for (const [name, envName] of Object.entries(server.remote.headerEnvVars)) {
        const value = extra?.mcpEnv?.[envName];
        if (typeof value === 'string') headers[name] = value;
      }
      targets.set(server.name, { url: server.url, headers });
    } else {
      targets.set(server.name, { url: server.url, headers: bridge.token ? { authorization: `Bearer ${bridge.token}` } : {} });
    }
  }
  return targets;
}

export async function isGitRepo(workingDir: string): Promise<boolean> {
  let dir = path.resolve(workingDir);
  for (let i = 0; i < 64; i += 1) {
    try {
      await fsp.stat(path.join(dir, '.git'));
      return true;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  }
  return false;
}
