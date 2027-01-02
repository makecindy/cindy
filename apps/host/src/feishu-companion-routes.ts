import { and, eq, isNull } from 'drizzle-orm';
import { createBotChannelLanes, findBotChannelLaneSession } from '../../desktop/src/main/localDb/ipc/botChannelLaneCore.js';
import { createBotPermissionSync } from '../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { resolveBotCanonicalSession } from '../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { officialCompanionLane } from '../../desktop/src/main/hook-control/officialCompanionLane.js';
import { botProfiles, botSessionLinks, sessions } from '../../desktop/src/main/localDb/schema.js';
import type { createHostCompanionAssembly } from './agent/companion-assembly.js';
import type { ImCompanionRouteDeps } from '../../desktop/src/main/im/shared/imBotBindingRoute.js';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import type { Maker } from '@cindy/maker-core';
import type { BotModelRoute } from '../../desktop/src/shared/botModelChain.js';

export interface FeishuCompanionPorts {
  cardHome(id: string): Promise<{ assertCurrent(): void } | 'elsewhere' | null>;
  captureHome(id: string): Promise<{ assertCurrent(): void } | null>;
  canRun(id: string): boolean;
  ensureCanonical(id: string, check: () => void): Promise<{ sessionId: string }>;
  primaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
}
export function hostFeishuCompanionPorts(assembly: () => ReturnType<typeof createHostCompanionAssembly> | null): FeishuCompanionPorts {
  return {
    canRun: id => assembly()?.runtime()?.canRun(id) === true,
    captureHome: async id => (await assembly()?.runtime()?.captureHome(id)) ?? null,
    cardHome: async id => (await assembly()?.runtime()?.captureScheduleHome(id)) ?? null,
    ensureCanonical: (id, check) => {
      const local = assembly()?.local();
      if (!local) throw new Error('COMPANION_UNAVAILABLE');
      return local.ensureCanonical(id, check);
    },
    primaryRoute: async config => (await assembly()?.local()?.readEffectiveBotModelChain(config))?.[0] ?? null,
  };
}
export function createHostFeishuCompanionRoutes(p: FeishuCompanionPorts & {
  owner: CurrentDbClientSnapshot; root: string; maker: Maker; check(): void;
  created(id: string): void; patch(id: string, fields: Record<string, unknown>): void;
}) {
  const sync = createBotPermissionSync({ getMakerIfReady: () => p.maker, broadcastSessionPatched: p.patch });
  async function resolve(input: Parameters<ImCompanionRouteDeps['resolveSession']>[0]) {
    const { botId, target, create } = input;
    const home = await p.captureHome(botId);
    if (!home) throw new Error('COMPANION_UNAVAILABLE');
    const check = () => { p.check(); home.assertCurrent(); };
    check();
    const lanes = createBotChannelLanes({ captureOwner: () => ({ userDataDir: p.root, assertCurrent: check }),
      primaryRoute: p.primaryRoute, created: p.created,
      syncLane: sync.syncBotLanePermission, syncLinked: sync.syncBotLinkedLanePermissions });
    if (create && target.kind === 'channel') {
      const lane = await lanes.ensure({ botId, routeKey: target.routeKey, title: target.title });
      check(); return lane;
    }
    let sessionId: string | null;
    if (target.kind === 'canonical') {
      sessionId = create ? (await p.ensureCanonical(botId, check)).sessionId : (await resolveBotCanonicalSession(botId)).sessionId;
    } else sessionId = await findBotChannelLaneSession(botId, target.routeKey);
    check();
    if (!sessionId) return null;
    const [row] = await p.owner.client.drizzle.select({ id: sessions.id }).from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.status, 'active'), eq(sessions.source, 'bot'))).limit(1);
    check();
    return row ? { ok: true as const, sessionId, created: false } : null;
  }
  return {
    personal(binding: string | ((chatId?: string) => string | null)): ImCompanionRouteDeps {
      return { readBinding: (_contextId, chatId) => typeof binding === 'string' ? binding : binding(chatId),
        resolveSession: resolve,
        async archiveLane(routeKey, botId) {
          if (!botId || !p.canRun(botId)) throw new Error('COMPANION_UNAVAILABLE');
          p.check();
          const result = await p.owner.client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes', { botId, routeKey, now: Date.now() });
          p.check(); return result.archivedSessionIds;
        },
        async prepareSend(id) {
          const [row] = await p.owner.client.drizzle.select({ botId: botSessionLinks.botId, status: botProfiles.status })
            .from(botSessionLinks).innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
            .where(and(eq(botSessionLinks.sessionId, id), isNull(botSessionLinks.archivedAt))).limit(1);
          p.check();
          if (!row || row.status !== 'active' || !p.canRun(row.botId)) return 'COMPANION_UNAVAILABLE';
          await sync.syncBotLanePermission(id);
          p.check(); return p.canRun(row.botId) ? null : 'COMPANION_UNAVAILABLE';
        },
      };
    },
    async official(botId: string, externalKey: string, subject: string | undefined, provider: string) {
      if (!isHostOfficialCompanionProvider(provider)) throw new Error('COMPANION_UNAVAILABLE');
      const lane = officialCompanionLane(provider, externalKey, subject);
      const result = await resolve({ botId, create: true, target: { kind: 'channel', ...lane } });
      if (!result?.ok) throw new Error('COMPANION_UNAVAILABLE');
      const [row] = await p.owner.client.drizzle.select({ workingDir: sessions.workingDir }).from(sessions)
        .where(eq(sessions.id, result.sessionId)).limit(1);
      p.check();
      if (!p.canRun(botId) || !row?.workingDir) throw new Error('COMPANION_UNAVAILABLE');
      return { sessionId: result.sessionId, workingDir: row.workingDir, ...(result.created ? { initialTopicTitle: lane.title } : {}) };
    },
  };
}

export const HOST_OFFICIAL_COMPANION_PROVIDERS = ['feishu', 'wecom', 'dingtalk', 'taptap', 'slack', 'x'] as const;
export type HostOfficialCompanionProvider = (typeof HOST_OFFICIAL_COMPANION_PROVIDERS)[number];
export function isHostOfficialCompanionProvider(provider: string): provider is HostOfficialCompanionProvider {
  return (HOST_OFFICIAL_COMPANION_PROVIDERS as readonly string[]).includes(provider);
}

const OFFICIAL_LANE = /^im:(?:wecom|dingtalk|taptap|slack|x):official:[0-9a-f]{64}$/;
export function isHostRunnableCompanionLane(link: { role: string | null; routeKey: string | null }) {
  if (link.role === 'canonical') return true;
  if (link.role !== 'channel' || !link.routeKey) return false;
  return link.routeKey.startsWith('im:feishu:') || OFFICIAL_LANE.test(link.routeKey);
}
