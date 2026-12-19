import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { TEAMMATE_STATUS_ORDER, resolveTeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import {
  activeOwnerScopeKey, getActiveAppSession, getDataOwnerLifetime, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import type { CompanionHomeRegistry } from '../../../desktop/src/main/companion-cloud/homes.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readBotDirectoryChatPreview } from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { BOT_FAILURE_REASONS, isBotFailureAttentionWorthy } from '../../../desktop/src/shared/botFailureReason.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostCompanionEntry } from './companion-entry.js';
import { createHostCompanionLiveRead, type HostCompanionLiveReadPorts } from './companion-live-read.js';
import type { SharedWiringServices } from '../assembly/wiring/services.js';
import { captureSessionControlLease } from './session-control-admission.js';

export interface CompanionLiveServices extends Pick<SharedWiringServices,
  'profileDir' | 'sessionControlAdmission' | 'account'> {
  readonly currentDeviceId: string | null;
  readonly accountUser: Pick<NonNullable<SharedWiringServices['accountUser']>, 'id' | 'passportId'> | null;
  readonly inputQueue: Pick<SharedWiringServices['inputQueue'],
    'profileHoldGeneration' | 'isHeldForDesktop' | 'drainHistories' | 'isTurnRunning'>;
  homes(): CompanionHomeRegistry | null;
  entry: Pick<ReturnType<typeof createHostCompanionEntry>, 'readRegistry'>;
  pending: HostCompanionLiveReadPorts['pending'];
  activities(): readonly SessionActivitySnapshot[];
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Companion read scope changed');
}

function physicalIdentity(path: string, directory: boolean) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.ino || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function priority(activity: SessionActivitySnapshot) {
  return TEAMMATE_STATUS_ORDER.indexOf(resolveTeammateStatus({ activities: [activity], unread: true }));
}

export function captureCompanionLiveRead(services: CompanionLiveServices, checkDevice: () => void) {
  checkDevice();
  const { profileDir, sessionControlAdmission, currentDeviceId, inputQueue, entry } = services;
  if (!sessionControlAdmission || inputQueue.isHeldForDesktop()) changed();
  const checkLease = captureSessionControlLease(sessionControlAdmission);
  const snapshot = getCurrentDbClientSnapshot() ?? changed();
  const { client, userId } = snapshot;
  const owner = activeOwnerScopeKey();
  const lifetime = getDataOwnerLifetime();
  const realm = services.account.realm;
  const passport = services.accountUser?.passportId;
  if (realm !== 'global' && realm !== 'cn') changed();
  const generation = inputQueue.profileHoldGeneration();
  const homes = services.homes() ?? changed();
  const view = homes.snapshot();
  let registry: Awaited<ReturnType<typeof entry.readRegistry>>;
  function check() {
    checkDevice();
    const account = getActiveAppSession();
    if (!owner || !currentDeviceId || !userId || isAppSessionBoundaryPending() || account.mode !== 'cloud' ||
        account.dataOwnerId !== userId || activeOwnerScopeKey() !== owner || lifetime !== getDataOwnerLifetime() ||
        !services.account.authenticated || services.account.realm !== realm || services.accountUser?.id !== userId ||
        services.accountUser?.passportId !== passport || services.currentDeviceId !== currentDeviceId || getCurrentDbClientSnapshot() !== snapshot ||
        services.inputQueue !== inputQueue || inputQueue.isHeldForDesktop() || generation !== inputQueue.profileHoldGeneration() ||
        services.sessionControlAdmission !== sessionControlAdmission || services.profileDir !== profileDir ||
        services.entry !== entry || services.homes() !== homes || homes.snapshot() !== view ||
        view.selfDeviceId !== currentDeviceId) changed();
    checkLease();
    registry?.assertCurrent();
    if (registry && !registry.isFresh()) changed();
  }
  check();
  const root = realpathSync.native(profileDir);
  if (sessionControlAdmission.profile !== root) changed();
  const file = ownerDatabasePath(root, userId);
  const profileIdentity = physicalIdentity(root, true);
  const identity = physicalIdentity(file, false);
  const db = client.drizzle;
  const main = db.get<{ file: string }>(sql`SELECT file FROM pragma_database_list WHERE name = 'main'`);
  if (!main?.file || realpathSync.native(main.file) !== file) changed();
  function verify() {
    check();
    if (root !== realpathSync.native(profileDir) || physicalIdentity(root, true) !== profileIdentity ||
        physicalIdentity(file, false) !== identity) changed();
  }

  function visible() {
    const proof = registry ?? changed();
    const profiles = db.select({
      id: botProfiles.id, name: botProfiles.displayName, description: botProfiles.description,
      avatar: botProfiles.avatar, avatarColor: botProfiles.avatarColor, status: botProfiles.status,
      hiddenAt: botProfiles.hiddenAt, pinnedAt: botProfiles.pinnedAt, updatedAt: botProfiles.updatedAt,
      currentVersion: botProfiles.currentVersion, createdAt: botProfiles.createdAt,
      attentionAt: botProfiles.attentionAt, attentionReason: botProfiles.attentionReason,
      canonicalSessionId: botProfiles.canonicalSessionId,
    }).from(botProfiles).all();
    const links = db.select({
      botId: botSessionLinks.botId, sessionId: sessions.id, role: botSessionLinks.role, source: sessions.source,
      id: botSessionLinks.id, clearedAt: sessions.clearedAt, updatedAt: sessions.updatedAt,
    }).from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId)).where(and(
      inArray(botSessionLinks.role, ['canonical', 'delegation']), isNull(botSessionLinks.archivedAt),
      eq(sessions.status, 'active'), isNull(sessions.remoteHostId),
    )).orderBy(desc(botSessionLinks.createdAt), desc(botSessionLinks.id)).all();
    const byBot = new Map<string, typeof proof.registeredActors>();
    for (const actor of proof.registeredActors) {
      if (actor.kind !== 'bot') continue;
      const list = byBot.get(actor.externalId);
      if (list) list.push(actor);
      else byBot.set(actor.externalId, [actor]);
    }
    const linkedByBot = new Map<string, typeof links>();
    for (const link of links) {
      const rows = linkedByBot.get(link.botId);
      if (rows) rows.push(link);
      else linkedByBot.set(link.botId, [link]);
    }
    return profiles.flatMap(profile => {
      if (!isBotVisibleRemotely(profile) || profile.status === 'deleting' ||
          !homes.isHomeHere(profile.id) || homes.isShadowed(profile.id)) return [];
      const actors = byBot.get(profile.id) ?? [];
      if (actors.length > 1 || actors.some(a => a.disabled || (a.homeDeviceId && a.homeDeviceId !== currentDeviceId))) return [];
      const linked = linkedByBot.get(profile.id) ?? [];
      const canonical = linked.filter(link => link.role === 'canonical');
      if (canonical.length > 1 || (canonical[0] && canonical[0].source !== 'bot') || (profile.canonicalSessionId && canonical[0]?.sessionId !== profile.canonicalSessionId)) return [];
      return [{ profile, linked, canonical: canonical[0] }];
    });
  }
  const accessRows = (rows: ReturnType<typeof visible>) => rows.map(({ profile, linked }) => ({
    id: profile.id, status: profile.status, version: profile.currentVersion,
    links: linked.map(({ id, sessionId, role, clearedAt }) => ({ id, sessionId, role, clearedAt })),
  }));
  let roster: ReturnType<typeof visible> | undefined;
  function checkVisibility() {
    verify();
    if (!roster || !isDeepStrictEqual(accessRows(visible()), accessRows(roster))) changed();
  }
  const read = createHostCompanionLiveRead({
    captureAccess: () => check,
    async listSources() {
      verify();
      registry = await entry.readRegistry();
      verify();
      if (!registry || registry.enabled !== view.enabled || registry.humanActorId !== view.humanActorId) changed();
      roster = visible();
      const sources = [];
      for (const { profile, canonical } of roster) {
        const session = canonical?.sessionId ?? null;
        const running = !!session && inputQueue.isTurnRunning(session);
        const preview = (reply: boolean) => readBotDirectoryChatPreview(db, session, canonical?.clearedAt ?? null, running, reply, check);
        const latest = await preview(false);
        check();
        const reply = latest.role === 'assistant' ? latest : await preview(true);
        check();
        sources.push({
          ...profile, canonicalSessionId: session ?? undefined,
          lastMessagePreview: latest.preview, lastMessageAt: latest.createdAt, lastMessageRole: latest.role,
          lastReplyAt: reply.createdAt ?? 0,
          activityAt: Math.max(profile.createdAt, latest.createdAt ?? 0, canonical?.updatedAt ?? 0),
          needsAttention: profile.attentionAt !== null && BOT_FAILURE_REASONS.some(reason =>
            reason === profile.attentionReason && isBotFailureAttentionWorthy(reason)),
        });
      }
      return sources;
    },
    async candidates(sources) {
      checkVisibility();
      const activities = new Map(services.activities().map(item => [item.sessionId, item]));
      return new Map(sources.map(source => {
        const link = roster?.find(row => row.profile.id === source.id) ?? changed();
        const ids = new Set([source.canonicalSessionId, ...link.linked.map(item => item.sessionId)]);
        const live = Array.from(ids, id => id ? activities.get(id) : undefined).filter(item => !!item);
        return [source.id, live.sort((a, b) => priority(a) - priority(b))];
      }));
    },
    pending: id => { check(); return services.pending(id); },
    async flushMessages() {
      checkVisibility();
      await inputQueue.drainHistories();
      checkVisibility();
    },
  });
  return { read, checkDelivery: checkVisibility };
}
