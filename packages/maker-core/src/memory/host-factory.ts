import * as path from 'node:path';

import { MakerMemoryManager, type MakerMemoryManagerDeps, type SqliteFactory } from './manager.js';
import { parseBotMemoryScopeKey } from './storage.js';
import type { AgentKind } from '../types/common.js';
import type { Logger } from '../interfaces/logger.js';
import type { BaseAgent } from '../agents/base-agent.js';

export interface MemoryHostSession {
  dataOwnerId: string | null;
  generation: number;
  mode: string;
  boundaryPending: boolean;
}

export interface MakerMemoryHostContext {
  userDataDir: string;
  readSession(): MemoryHostSession;
  ownerSegment(ownerId: string): string;
  readEnabled(ownerRoot: string | null): boolean;
  sqliteFactory: SqliteFactory;
  logger: Logger;
  botMemoryDir?(ownerRoot: string, botId: string): string;
  isProjectlessScope?(scopeKey: string): boolean;
  projectMemoryDir?(scopeKey: string, ownerRoot: string): string | null;
  isOneShotRouteDisabled?(agent: AgentKind): Promise<boolean>;
  reviewOneShot?: MakerMemoryManagerDeps['reviewOneShot'];
  reviewAgentOneShot?: MakerMemoryManagerDeps['reviewAgentOneShot'];
  reviewAgent?: AgentKind;
}

export function createMakerMemoryManagerForHost(ctx: MakerMemoryHostContext): MakerMemoryManager {
  const resolveOwnerRoot = (): string | null => {
    const session = ctx.readSession();
    if (session.boundaryPending || !session.dataOwnerId) return null;
    return path.join(ctx.userDataDir, 'owners', ctx.ownerSegment(session.dataOwnerId));
  };

  const ownerScopeKey = (): string => {
    const session = ctx.readSession();
    const segment = session.dataOwnerId ? ctx.ownerSegment(session.dataOwnerId) : 'none';
    const boundary = session.boundaryPending ? ':boundary' : '';
    return `${session.mode}:${segment}:${session.generation}${boundary}`;
  };

  const initialRoot = resolveOwnerRoot();
  const manager = new MakerMemoryManager({
    basePath: initialRoot ?? ctx.userDataDir,
    resolveBasePath: resolveOwnerRoot,
    ownerScopeKey,
    reloadEnabled: () => ctx.readEnabled(resolveOwnerRoot()),
    ...(ctx.botMemoryDir || ctx.projectMemoryDir
      ? {
          resolveStorageDir: (scopeKey: string, ownerRoot: string) => {
            const botId = parseBotMemoryScopeKey(scopeKey);
            if (botId) return ctx.botMemoryDir ? ctx.botMemoryDir(ownerRoot, botId) : null;
            return ctx.projectMemoryDir?.(scopeKey, ownerRoot) ?? null;
          },
          isIndependentScope: (scopeKey: string) => {
            if (parseBotMemoryScopeKey(scopeKey) !== null) return !!ctx.botMemoryDir;
            const ownerRoot = resolveOwnerRoot();
            if (!ownerRoot || !ctx.projectMemoryDir) return false;
            try { return ctx.projectMemoryDir(scopeKey, ownerRoot) !== null; } catch { return true; }
          },
        }
      : {}),
    ...(ctx.isProjectlessScope ? { isProjectlessScope: ctx.isProjectlessScope } : {}),
    sqliteFactory: ctx.sqliteFactory,
    agents: {},
    logger: ctx.logger,
    initialEnabled: ctx.readEnabled(initialRoot),
    ...(ctx.reviewAgent ? { reviewAgent: ctx.reviewAgent } : {}),
    ...(ctx.isOneShotRouteDisabled ? { isOneShotRouteDisabled: ctx.isOneShotRouteDisabled } : {}),
    ...(ctx.reviewOneShot ? { reviewOneShot: ctx.reviewOneShot } : {}),
    ...(ctx.reviewAgentOneShot ? { reviewAgentOneShot: ctx.reviewAgentOneShot } : {}),
  });
  return manager;
}

export function attachAgentsToMakerMemory(
  manager: MakerMemoryManager,
  agents: Partial<Record<AgentKind, BaseAgent>>,
): void {
  manager.setAgents(agents);
}
