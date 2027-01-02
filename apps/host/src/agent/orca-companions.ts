import { AsyncLocalStorage } from 'node:async_hooks';
import { and, eq, isNull } from 'drizzle-orm';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { isSharedGuestTurnActive } from '../../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { parseJson } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { botInvitationProgress } from '../../../desktop/src/shared/botInvitation.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import * as store from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import type { createOrcaWorkerCreationService } from '../../../desktop/src/main/maker-ipc/orcaWorkerCreationService.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Creation = Parameters<typeof createOrcaWorkerCreationService>[0];
export interface HostOrcaCompanions {
  captureHome(botId: string): Promise<{ assertCurrent(): void } | null>;
  primaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
}

interface CompanionCreationScope {
  pending?: { id: string; botId: string; check(): void };
}

const starting = new AsyncLocalStorage<CompanionCreationScope>();

export function pendingOrcaCompanion(id: string) {
  const pending = starting.getStore()?.pending;
  if (pending?.id !== id) return null;
  pending.check();
  return pending;
}

export function createOrcaCompanionAccess(ports: HostOrcaCompanions | undefined, capture: (lease?: () => void) => () => void) {
  async function companion(botId: string, check: () => void) {
    const owner = getCurrentDbClientSnapshot();
    if (!owner || !ports) return null;
    const home = await ports.captureHome(botId);
    check();
    if (!home) return null;
    const current = () => {
      check();
      home.assertCurrent();
      if (getCurrentDbClientSnapshot() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed');
    };
    current();
    const [profile] = await owner.client.drizzle.select({
      name: botProfiles.displayName, config: botProfileVersions.capabilitiesJson, version: botProfiles.currentVersion,
      canonical: botProfiles.canonicalSessionId,
    }).from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(and(eq(botProfiles.id, botId),
      eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt))).limit(1);
    current();
    if (!profile) return null;
    const invalid = {};
    const config = parseJson(profile.config, invalid);
    if (config === invalid) return null;
    const invitation = botInvitationProgress(config.invitation);
    if (invitation && invitation.stage !== 'ready') return null;
    return { ...profile, config, current };
  }

  async function canLead(id: string) {
    const check = capture();
    const owner = getCurrentDbClientSnapshot();
    const shared = () => isSessionSharedTaskActive(id) || isSharedGuestTurnActive(id);
    if (!owner || !ports || shared()) return false;
    const [link] = await owner.client.drizzle.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .where(and(eq(botSessionLinks.sessionId, id), eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt),
        eq(sessions.source, 'bot'), eq(sessions.status, 'active'), isNull(sessions.hiddenAt))).limit(1);
    check();
    const profile = link && await companion(link.botId, check);
    if (!profile || profile.canonical !== id || shared()) return false;
    const { toolsetMode, toolsets } = profile.config;
    return toolsetMode !== 'allowlist' || (Array.isArray(toolsets) && toolsets.includes('collab'));
  }

  const resolveBotWorkerSpec: NonNullable<Creation['resolveBotWorkerSpec']> = async botId => {
    const profile = await companion(botId, capture());
    if (!profile || !ports) return { ok: false, errorCode: 'NOT_FOUND', message: 'Companion unavailable' };
    const route = await ports.primaryRoute(profile.config);
    profile.current();
    if (!route) return { ok: false, errorCode: 'INVALID_PARAMS', message: 'Companion has no configured model route' };
    const { harness, model, providerId, effort, fastMode, agentDeviceId, modelGroup } = route;
    return {
      ok: true, botId, displayName: profile.name,
      agent: harness === 'claude' ? 'claude-code' : harness, model, providerId, agentDeviceId, modelGroup, fast: fastMode,
      ...((effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh'
        || effort === 'max' || effort === 'ultra' || effort === 'persistent') ? { effort } : {}),
    };
  };

  const linkBotToCollabSession: NonNullable<Creation['linkBotToCollabSession']> = async (botId, id, lease) => {
    const profile = await companion(botId, capture(lease));
    if (!profile) return false;
    const owner = getCurrentDbClientSnapshot();
    if (!owner || !await store.linkBotToCollabSession(botId, id, profile.current)) return false;
    profile.current();
    const [link] = await owner.client.drizzle.select({ version: botSessionLinks.profileVersion }).from(botSessionLinks)
      .where(and(eq(botSessionLinks.botId, botId), eq(botSessionLinks.sessionId, id), eq(botSessionLinks.role, 'collab'),
        isNull(botSessionLinks.archivedAt))).limit(1);
    profile.current();
    return link?.version === profile.version;
  };

  async function bootstrap<T>(id: string, botId: unknown, check: () => void, create: () => Promise<T>): Promise<T> {
    if (botId === undefined) return create();
    const profile = typeof botId === 'string' && await companion(botId, check);
    if (!profile || typeof botId !== 'string') throwIpcError('PRECONDITION_FAILED', 'Companion unavailable');
    const scope: CompanionCreationScope = {
      pending: { id, botId, check() {
        if (!scope.pending) throwIpcError('PRECONDITION_FAILED', 'Companion Worker creation expired');
        profile.current();
      } },
    };
    try {
      return await starting.run(scope, create);
    } finally {
      delete scope.pending;
    }
  }

  return { canLead, bootstrap, workers: { resolveBotWorkerSpec, linkBotToCollabSession,
    unlinkBotCollabSession: store.unlinkBotCollabSession } };
}
