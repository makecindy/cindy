import { desc, eq } from 'drizzle-orm';
import type { ProviderView } from '@cindy/model-providers';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import {
  hasPastBotSessions, listBotFollowScopes, listBotFollowScopesV2, mergeBotReadPositions, readBotProfileProjection,
  readLastReadAtMap, type BotDirectoryOwner,
} from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { defaultBotWasOffered, provisionDefaultBot } from '../../../desktop/src/main/maker-ipc/botDefaultProvisioning.js';
import { readBotReadStateSnapshotAt } from '../../../desktop/src/main/maker-ipc/botReadStateStoreCore.js';
import { BOT_TEMPLATE_PRESET_AVATARS, CINDY_DEFAULT_IDENTITY } from '../../../desktop/src/shared/botTemplatePreset.js';
import { throwIpcError, requireString } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostCompanionProfileWriter, type HostCompanionProfilePorts } from './companion-local.js';
import { createRetiringWork } from './retiringWorkCore.js';

function captureOwner(signal?: AbortSignal): BotDirectoryOwner {
  const snapshot = getCurrentDbClientSnapshot();
  const scope = activeOwnerScopeKey();
  if (!snapshot || snapshot.userId !== getActiveDataOwnerPushStamp().dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'Companion directory is not ready');
  }
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (snapshot !== getCurrentDbClientSnapshot() || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'Companion directory owner changed');
    }
  };
  assertCurrent();
  return { client: snapshot.client, userDataDir: ownerScopedUserDataPath(), assertCurrent };
}

export function createHostBotDirectory(ports: HostCompanionProfilePorts & {
  canProvision(): boolean;
  holdGeneration(): number;
  isTurnRunning(id: string): boolean;
  readProviderViews?(): Promise<ProviderView[]>;
  modelProjection(config: Record<string, unknown>, options: { readProviders: () => Promise<ProviderView[]> }): Promise<Awaited<ReturnType<HostCompanionProfilePorts['readEffectiveBotModelChain']>>>;
}) {
  let preparation: { scope: string; hold: number; generation: number; work: Promise<void> } | undefined;
  const retiring = createRetiringWork();

  function prepareDefault(): Promise<void> | undefined {
    const generation = retiring.current();
    const snapshot = getCurrentDbClientSnapshot();
    if (generation === null || !ports.canProvision() || isAppSessionBoundaryPending() || !snapshot
      || snapshot.userId !== getActiveDataOwnerPushStamp().dataOwnerId) return;
    const scope = activeOwnerScopeKey();
    const hold = ports.holdGeneration();
    if (preparation?.scope === scope && preparation.hold === hold && preparation.generation === generation) return preparation.work;
    const owner = captureOwner();
    const assertCurrent = () => {
      owner.assertCurrent();
      if (!retiring.admits(generation) || !ports.canProvision() || hold !== ports.holdGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Companion profile is held');
      }
    };
    const writer = createHostCompanionProfileWriter({ ...ports, captureOwner: () => ({ ...owner, assertCurrent }) });
    const work = provisionDefaultBot({
      ownerRoot: owner.userDataDir, assertOwner: assertCurrent,
      async hasBotHistory() {
        const [profile] = await owner.client.drizzle.select({ id: botProfiles.id }).from(botProfiles).limit(1);
        assertCurrent();
        return !!profile || await hasPastBotSessions(owner.client);
      },
      create: () => writer.createBotProfile({
        id: 'cindy-default', name: 'Cindy', templateId: 'cindy',
        avatar: BOT_TEMPLATE_PRESET_AVATARS.cindy, identitySource: CINDY_DEFAULT_IDENTITY,
      }),
    }).catch(error => {
      if (preparation?.work === work) preparation = undefined;
      if (scope === activeOwnerScopeKey()) {
        ports.log.warn('initial companion deferred', { error: error instanceof Error ? error.name : typeof error });
      }
    });
    preparation = { scope, hold, generation, work };
    retiring.track(work);
    return work;
  }

  function profileReader(owner: BotDirectoryOwner) {
    let providerViews: Promise<ProviderView[]> | undefined;
    const readProviders = () => providerViews ??= (ports.readProviderViews?.() ?? Promise.resolve([])).then((views) => {
      owner.assertCurrent();
      return views;
    });
    return async (row: typeof botProfiles.$inferSelect, lastReadAt: number | null) => {
      owner.assertCurrent();
      const canonical = await resolveBotCanonicalSession(row.id, owner.client);
      owner.assertCurrent();
      const result = await readBotProfileProjection(owner, row, canonical.sessionId, lastReadAt, {
        isTurnRunning: ports.isTurnRunning,
        readTopicActivity: async () => new Map(),
        readModelChain: config => ports.modelProjection(config, { readProviders }),
      });
      owner.assertCurrent();
      const sessions = result.sessions.map(({ threadLinkArchived: _archived, ...session }) => session);
      owner.assertCurrent();
      return { ...result, sessions, dmThreadsSupported: true };
    };
  }

  return {
    prepareDefault,
    open: retiring.open,
    drain: retiring.drain,
    async list(raw: unknown, ctx: HostIpcHandlerContext) {
      const owner = captureOwner(ctx.signal);
      const readRows = () => owner.client.drizzle.select().from(botProfiles).orderBy(desc(botProfiles.updatedAt));
      let rows = await readRows();
      if (rows.length === 0) {
        const offered = await defaultBotWasOffered(owner.userDataDir);
        owner.assertCurrent();
        if (offered) rows = await readRows();
        else if (!await hasPastBotSessions(owner.client)) {
          throwIpcError('PRECONDITION_FAILED', 'Default companion preparation is pending');
        }
      }
      owner.assertCurrent();
      if (rows.length === 0) return [];
      const { positions, acknowledgedPositions } = readBotReadStateSnapshotAt(owner.userDataDir);
      const lastReadAt = mergeBotReadPositions(readLastReadAtMap(raw), positions, acknowledgedPositions);
      const readProfile = profileReader(owner);
      const profiles = [];
      for (const row of rows) {
        profiles.push(await readProfile(row, lastReadAt.get(row.id) ?? null));
      }
      owner.assertCurrent();
      return profiles;
    },
    async get(raw: unknown, ctx: HostIpcHandlerContext) {
      const owner = captureOwner(ctx.signal);
      const snapshot = getCurrentDbClientSnapshot();
      ctx.registerReplyCheck?.(() => getCurrentDbClientSnapshot() === snapshot);
      const botId = requireString(raw, 'botId');
      const [row] = await owner.client.drizzle.select().from(botProfiles)
        .where(eq(botProfiles.id, botId)).limit(1);
      owner.assertCurrent();
      if (!row) throwIpcError('NOT_FOUND', 'Bot 不存在');
      return profileReader(owner)(row, null);
    },
    followScopes(ctx: HostIpcHandlerContext) {
      return listBotFollowScopes(captureOwner(ctx.signal));
    },
    followScopesV2(ctx: HostIpcHandlerContext) {
      return listBotFollowScopesV2(captureOwner(ctx.signal));
    },
  };
}
