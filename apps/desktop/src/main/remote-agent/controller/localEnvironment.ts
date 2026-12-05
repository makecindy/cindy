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
    if (server.remote) {
      // 外部 HTTP MCP：请求头真值从本机 env 映射取(与本机 Pi 的 bridge 扩展同一口径)。
      const headers: Record<string, string> = {};
      for (const [name, envName] of Object.entries(server.remote.headerEnvVars)) {
        const value = extra?.mcpEnv?.[envName];
        if (typeof value === 'string') headers[name] = value;
      }
      targets.set(server.name, { url: server.url, headers });
    } else {
      targets.set(server.name, { url: server.url, headers: bridge.token ? { authorization: `Bearer ${bridge.token}` } : {}, localBridge: true });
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
): Promise<void> {
  // 记忆在本机：对方只用这里给的索引快照，工具读写也回到本机记忆库。
  if (opts.makerMemoryEnabled === true) {
    const memoryScopeProjectDir = opts.workspaceKind === 'dialogue' ? undefined : opts.projectDir;
    const scopeKey = opts.makerMemoryScopeKey
      ?? await resolveMemoryScopeKey(
        opts.workingDir,
        undefined,
        memoryScopeProjectDir ? { projectDir: memoryScopeProjectDir } : undefined,
      );
    requireCurrent();
    opts.makerMemoryScopeKey = scopeKey;
    try {
      const manager = readManager();
      opts.makerMemoryProjectDir ??= manager?.getProjectMemoryDirectory(scopeKey);
      if (opts.makerMemoryProjectDir || opts.makerMemoryIndexSnapshot === undefined) {
        const memory = await loadMemoryContext({
          manager, scopeKey, snapshot: opts.makerMemoryIndexSnapshot,
          projectDirectory: opts.makerMemoryProjectDir,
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
