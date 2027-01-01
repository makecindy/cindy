import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  loadMemoryContext, resolveMemoryScopeKey,
  type Logger, type MakerMemoryManager, type PiExtraSpawnConfig, type StartSessionOptions,
} from '@cindy/maker-core';
import type { LocalMcpTarget } from './router.js';

export function mcpTargets(extra: PiExtraSpawnConfig | null): Map<string, LocalMcpTarget> {
  const targets = new Map<string, LocalMcpTarget>();
  const bridge = extra?.mcpBridge;
  if (!bridge) return targets;
  for (const server of bridge.servers) {
    const startupTimeoutMs = server.startupTimeoutMs ?? server.remote?.startupTimeoutMs;
    const timeout = typeof startupTimeoutMs === 'number' && Number.isInteger(startupTimeoutMs)
      && startupTimeoutMs > 0 && startupTimeoutMs <= 60_000 ? { startupTimeoutMs } : {};
    if (server.remote) {
      const headers: Record<string, string> = {};
      for (const [name, envName] of Object.entries(server.remote.headerEnvVars)) {
        const value = extra?.mcpEnv?.[envName];
        if (typeof value === 'string') headers[name] = value;
      }
      targets.set(server.name, { url: server.url, headers, ...timeout });
    } else {
      targets.set(server.name, { url: server.url, headers: bridge.token ? { authorization: `Bearer ${bridge.token}` } : {}, localBridge: true, ...timeout });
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

export async function prepareRemoteMemorySnapshot(
  opts: StartSessionOptions,
  readManager: () => MakerMemoryManager | undefined,
  requireCurrent: () => void,
  log: Pick<Logger, 'warn'>,
  options?: { projectOnly?: boolean },
): Promise<void> {
  if (opts.makerMemoryEnabled === true) {
    const scopeKey = opts.makerMemoryScopeKey ?? await resolveMemoryScopeKey(opts.workingDir, undefined);
    requireCurrent();
    opts.makerMemoryScopeKey = scopeKey;
    try {
      const manager = readManager();
      opts.makerMemoryProjectDir ??= manager?.getProjectMemoryDirectory(scopeKey);
      if (opts.makerMemoryProjectDir || opts.makerMemoryIndexSnapshot === undefined) {
        const memory = await loadMemoryContext({
          manager, scopeKey, snapshot: opts.makerMemoryIndexSnapshot,
          projectDirectory: opts.makerMemoryProjectDir,
          ...(options?.projectOnly ? { projectOnly: true } : {}),
        });
        requireCurrent();
        opts.makerMemoryIndexSnapshot = memory.index;
      }
    } catch (error) {
      requireCurrent();
      log.warn('remote agent: memory index unavailable; starting without it', { error: String(error) });
      opts.makerMemoryIndexSnapshot = '';
    }
  }
}
