import { and, eq, isNull } from 'drizzle-orm';
import type { AgentKind, Maker, McpProvider } from '@cindy/maker-core';
import type { BotModelRoute } from '../../../../desktop/src/shared/botModelChain.js';
import type { McpTransport } from '../../../../desktop/src/shared/customMcp.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { assertMemberFence, memberWriter } from '../../../../desktop/src/main/device-link/memberWriteFence.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { readBotProfileProjection } from '../../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { readText } from '../../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { botProfiles, botSessionLinks, sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { buildBotMcpCatalog } from '../../../../desktop/src/main/maker-host/botMcpCatalog.js';
import { isBotToolsetProviderAvailable } from '../../../../desktop/src/main/maker-host/botToolsetAvailability.js';
import { createPluginRegistry } from '../../../../desktop/src/main/maker-host/plugins/index.js';
import { BOT_BASELINE_PLUGIN_IDS } from '../../../../desktop/src/main/maker-host/plugins/types.js';
import { resolveBotCanonicalSession } from '../../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import type { BotCapabilityUpdate } from '../../../../desktop/src/main/maker-ipc/botCapabilityService.js';
import { createBotPermissionSync } from '../../../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { captureBotResourceRoot } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostCompanionProfileWriter, type HostCompanionProfilePorts } from '../companion-local.js';

export interface BotProfileUpdateCallScope {
  readonly signal: AbortSignal;
  assertDeliveryCurrent(): void;
  assertWritable(): void;
  registerReplyCheck?(check: () => boolean): void;
}

export interface HostCustomMcpCatalogPort {
  getBuiltinMcpServerNames(): readonly string[];
  listRuntimeGenerations(): Promise<readonly { id: string; transport: McpTransport; updatedAt: number }[]>;
}

export interface BotProfileUpdateCorePorts extends Omit<HostCompanionProfilePorts, 'onChanged'> {
  getMaker(): Pick<Maker, 'getSession' | 'closeSession' | 'listAgentSkills'> | null;
  getCustomMcp(): HostCustomMcpCatalogPort | null;
  getMcpProviders(): readonly McpProvider[];
  isTurnRunning(sessionId: string): boolean;
  broadcastSessionPatched(sessionId: string, patch: Record<string, unknown>): void;
  refreshCompanionResources?(sessionId: string): void;
  onChanged(botId: string, change: 'created' | 'updated'): void;
}

type CapabilityKind = 'skill' | 'mcp' | 'toolset';

const CAPABILITY_FIELDS: Record<CapabilityKind, string> = {
  skill: 'skills',
  mcp: 'mcpServers',
  toolset: 'toolsets',
};

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function harnessToAgentKind(harness: string | undefined | null): AgentKind | null {
  if (harness === 'claude' || harness === 'claude-code') return 'claude-code';
  if (harness === 'codex') return 'codex';
  if (harness === 'pi' || harness === 'acp') return 'pi';
  return null;
}

export function createBotProfileUpdateCore(ports: BotProfileUpdateCorePorts) {
  return {
    async update(raw: unknown, scope: BotProfileUpdateCallScope, expectedVersion?: number) {
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      if (body.retryInvitation !== undefined) {
        throwIpcError('INVALID_PARAMS', 'Use local-db:bots:retry-invitation to retry an invitation');
      }
      const botId = readText(body.id, 'botId', 128, true);
      const session = getActiveAppSession();
      const ownerId = session.dataOwnerId;
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!ownerId || !dbSnapshot || dbSnapshot.userId !== ownerId || isAppSessionBoundaryPending()) {
        throwIpcError('OWNER_CHANGED', 'Active account required');
      }
      const ownerDir = ownerScopedPath(ports.profileDir, ownerId);
      const profileHome = botProfileDir(ownerDir, botId);
      const checkPath = captureBotResourceRoot(ports.profileDir);

      const deliver = () => {
        scope.signal.throwIfAborted();
        scope.assertDeliveryCurrent();
        if (isAppSessionBoundaryPending()) {
          throwIpcError('OWNER_CHANGED', 'Account session is switching');
        }
        const latest = getActiveAppSession();
        if (latest.mode !== session.mode || latest.dataOwnerId !== ownerId || latest.generation !== session.generation) {
          throwIpcError('OWNER_CHANGED', 'Active account changed');
        }
        if (getCurrentDbClientSnapshot() !== dbSnapshot) {
          throwIpcError('OWNER_CHANGED', 'Active database changed');
        }
        checkPath(ownerDir);
        checkPath(profileHome);
      };

      const admitWrite = () => {
        deliver();
        scope.assertWritable();
      };

      admitWrite();
      scope.registerReplyCheck?.(() => {
        try {
          deliver();
          return true;
        } catch {
          return false;
        }
      });

      return withBotProfileLocks([botId], async () => {
        admitWrite();
        let committed = false;
        const activeCheck = () => (committed ? deliver() : admitWrite());
        const owner = { client: dbSnapshot.client, userDataDir: ownerDir, assertCurrent: activeCheck };

        async function validateAdditions(update: BotCapabilityUpdate): Promise<void> {
          const additions = (Object.keys(CAPABILITY_FIELDS) as CapabilityKind[]).map(kind => {
            const field = CAPABILITY_FIELDS[kind];
            const prev = new Set(stringList(update.previous[field]));
            return { kind, ids: stringList(update.next[field]).filter(id => !prev.has(id)) };
          }).filter(entry => entry.ids.length > 0);
          if (additions.length === 0) return;

          const rejectCapability = (): never => {
            throwIpcError('PRECONDITION_FAILED', '所选能力已不可用或伙伴状态已变化，请刷新后重试');
          };

          try {
            admitWrite();
            if (!update.canonicalSessionId) rejectCapability();
            const [row] = await dbSnapshot!.client.drizzle
              .select({
                botId: botSessionLinks.botId,
                workingDir: sessions.workingDir,
                agentKind: sessions.agentKind,
                remoteHostId: sessions.remoteHostId,
                status: sessions.status,
                profileStatus: botProfiles.status,
              })
              .from(botSessionLinks)
              .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
              .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
              .where(and(
                eq(botSessionLinks.sessionId, update.canonicalSessionId!),
                eq(botSessionLinks.role, 'canonical'),
                isNull(botSessionLinks.archivedAt),
              ))
              .limit(1);
            admitWrite();
            if (!row || row.botId !== update.botId || row.status !== 'active'
              || (row.profileStatus !== 'active' && row.profileStatus !== 'paused')) {
              rejectCapability();
            }

            const modelChain = await ports.readEffectiveBotModelChain(update.next);
            admitWrite();
            const agentKind = harnessToAgentKind(modelChain[0]?.harness) ?? harnessToAgentKind(row!.agentKind);
            if (!agentKind) rejectCapability();
            const workingDir = row!.workingDir ?? '';
            const remoteHostId = row!.remoteHostId ?? null;

            for (const { kind, ids } of additions) {
              admitWrite();
              if (kind === 'skill') {
                const maker = ports.getMaker();
                if (!maker) rejectCapability();
                const listed = await maker!.listAgentSkills(agentKind!, {
                  workingDir,
                  ...(remoteHostId ? { remoteHostId } : {}),
                  forceReload: true,
                });
                admitWrite();
                const available = new Set(listed.skills
                  .filter(skill => skill.enabled !== false && skill.runtimeStatus !== 'failed')
                  .map(skill => skill.name));
                if (ids.some(id => !available.has(id))) rejectCapability();
              } else if (kind === 'mcp') {
                const customMcp = ports.getCustomMcp();
                if (!customMcp) rejectCapability();
                const customServers = await customMcp!.listRuntimeGenerations();
                admitWrite();
                const runtimeCatalog = buildBotMcpCatalog({
                  agentKind: agentKind!,
                  remoteHostId,
                  providers: ports.getMcpProviders(),
                  builtinNames: customMcp!.getBuiltinMcpServerNames(),
                  customServers,
                });
                const available = new Set<string>();
                const customIds = new Set(customServers.map(entry => entry.id));
                for (const entry of runtimeCatalog) {
                  if (entry.source === 'custom' && entry.available !== false && customIds.has(entry.name)) {
                    available.add(entry.name);
                  } else if (entry.source === 'harness' && entry.available !== false) {
                    available.add(entry.name);
                  }
                }
                if (ids.some(id => !available.has(id))) rejectCapability();
              } else {
                const registry = createPluginRegistry();
                const providers = ports.getMcpProviders();
                const available = new Set<string>();
                for (const plugin of registry.getPlugins()) {
                  if (BOT_BASELINE_PLUGIN_IDS.has(plugin.id)) continue;
                  const state = await registry.getEnableState(plugin.id, workingDir);
                  admitWrite();
                  if (state.effectiveEnabled && isBotToolsetProviderAvailable(providers, {
                    botId: update.botId,
                    workingDir,
                    agentKind: agentKind!,
                    remoteHostId,
                    toolsetId: plugin.id,
                  })) {
                    available.add(plugin.id);
                  }
                }
                if (ids.some(id => !available.has(id))) rejectCapability();
              }
            }
            admitWrite();
          } catch (error) {
            admitWrite();
            if (error instanceof Error && error.message.startsWith('[PRECONDITION_FAILED]')) throw error;
            rejectCapability();
          }
        }

        const canContinueWriting = () => {
          deliver();
          try {
            admitWrite();
            return true;
          } catch {
            deliver();
            return false;
          }
        };

        const permissionSync = createBotPermissionSync({
          getMakerIfReady: () => ports.getMaker() as Parameters<typeof createBotPermissionSync>[0]['getMakerIfReady'] extends () => infer R ? R : never,
          broadcastSessionPatched: (sessionId, patch) => {
            deliver();
            ports.broadcastSessionPatched(sessionId, patch);
          },
        }, {
          guard: () => admitWrite(),
          reconcile(client, sessionId, check) {
            if (client !== dbSnapshot.client || !client.withMemberDatabase) {
              throwIpcError('PRECONDITION_FAILED', 'Companion database unavailable');
            }
            return client.withMemberDatabase(handle => handle.transaction(() => {
              check();
              admitWrite();
              const fence = memberWriter.getStore();
              if (fence) assertMemberFence(handle, fence);
              const saved = tx(handle, { name: 'bots.reconcileLanePermission', args: { sessionId } }) as
                { mode: string | null; changed: boolean; canonicalSessionId?: string };
              admitWrite();
              return saved;
            }).immediate());
          },
        });

        const baseWriter = createHostCompanionProfileWriter({
          profileDir: ports.profileDir,
          readEffectiveBotModelChain: async config => {
            const chain = await ports.readEffectiveBotModelChain(config);
            activeCheck();
            return chain;
          },
          validateTaskModel: async (route: BotModelRoute) => {
            admitWrite();
            const ok = await ports.validateTaskModel(route);
            admitWrite();
            return ok;
          },
          closeSession: async id => {
            deliver();
            await ports.closeSession(id);
            deliver();
          },
          onProjectAliasesChanged: () => {
            deliver();
            ports.onProjectAliasesChanged();
          },
          log: ports.log,
          captureOwner: () => owner,
          async readProfile(client, id) {
            committed = true;
            deliver();
            const [row] = await client.drizzle.select().from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
            deliver();
            if (!row) throwIpcError('NOT_FOUND', 'Bot 不存在');
            const canonical = await resolveBotCanonicalSession(id, client);
            deliver();
            const projected = await readBotProfileProjection(owner, row, canonical.sessionId, null, {
              isTurnRunning: ports.isTurnRunning,
              readTopicActivity: async () => new Map(),
              readModelChain: config => ports.readEffectiveBotModelChain(config),
            });
            deliver();
            const projectedSessions = projected.sessions.map(({ threadLinkArchived: _archived, ...item }) => item);
            return { ...projected, sessions: projectedSessions };
          },
          onChanged(id: string) {
            committed = true;
            deliver();
            ports.onChanged(id, 'updated');
          },
        });

        const changesPermissions = body.capabilities != null && typeof body.capabilities === 'object'
          && !Array.isArray(body.capabilities)
          && Object.prototype.hasOwnProperty.call(body.capabilities, 'permissions');

        const result = await baseWriter.updateBotProfile(raw, expectedVersion, validateAdditions);
        committed = true;
        deliver();
        if (changesPermissions && canContinueWriting()) {
          try {
            await permissionSync.syncBotPermissionsByBotId(botId, result?.canonicalSessionId);
          } catch (error) {
            if (canContinueWriting()) throw error;
          }
          deliver();
        }
        if (result?.canonicalSessionId) {
          ports.refreshCompanionResources?.(result.canonicalSessionId);
        }
        deliver();
        return result;
      });
    },
  };
}
