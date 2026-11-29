/** Read-only companion identity and remote roster for the Node Host.
 * Chat Server owns the actor/home fact; this adapter only projects Host-local copies.
 * Claiming a new home and accepting companion work belong to the execution assembly.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { botRemoteCollectionItemFromSource, botRemoteResourceFromSource, TEAMMATES_REMOTE_COLLECTION_ID,
  BOT_REMOTE_RESOURCE_KIND, TEAMMATES_TITLE } from '../../../desktop/src/main/localDb/ipc/botRemoteResourceProjection.js';
import type { BotRemoteResourceSource } from '../../../desktop/src/main/localDb/ipc/bots.js';

interface ChatActor {
  id: string; kind: string; externalId: string; name: string; avatar?: string | null;
  homeDeviceId?: string | null; disabled?: boolean;
}
interface ChatMe { actor: { id: string }; deviceId?: string | null; capabilities?: { companionHome?: boolean } }

export function createHostCompanionEntry(ports: {
  request<T>(path: string): Promise<T>;
  selfDeviceId(): string | null;
}): RemoteResourceProvider {
  async function localSources(): Promise<BotRemoteResourceSource[]> {
    const owner = activeOwnerScopeKey();
    const dbSnapshot = getCurrentDbClientSnapshot();
    const db = getDbClient();
    const assertCurrent = () => {
      if (!owner || !dbSnapshot || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== dbSnapshot
        || isAppSessionBoundaryPending()) throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
    };
    assertCurrent();
    const self = ports.selfDeviceId();
    if (!self) return [];
    const me = await ports.request<ChatMe>('/me');
    assertCurrent();
    if (!me || typeof me.actor?.id !== 'string' || !me.actor.id || me.deviceId !== self)
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity is not available');
    if (me.capabilities?.companionHome !== true) return [];
    const actors = await ports.request<ChatActor[]>('/actors');
    assertCurrent();
    if (!Array.isArray(actors)) throw new RemoteResourceRegistryError('INTERNAL', 'Companion actors are unavailable');
    const homes = companionSnapshot({ enabled: true, selfDeviceId: self, humanActorId: me.actor.id, actors });
    const ownActors = new Map(homes.actors.filter(actor => actor.homeDeviceId === self)
      .map(actor => [actor.externalId, actor]));
    if (!ownActors.size) return [];
    const [profiles, links] = await Promise.all([
      db.drizzle.select().from(botProfiles).where(isNull(botProfiles.hiddenAt)),
      db.drizzle.select({ botId: botSessionLinks.botId, sessionId: botSessionLinks.sessionId })
        .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .where(and(eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt), eq(sessions.status, 'active'))),
    ]);
    assertCurrent();
    const canonical = new Map(links.map(link => [link.botId, link.sessionId]));
    return profiles.flatMap(profile => {
      const actor = ownActors.get(profile.id);
      // Without a local canonical conversation the Host cannot open this row yet. The
      // cloud actor remains visible through the controllers' existing cloud fallback.
      if (!actor || !canonical.has(profile.id) || profile.status === 'archived' || profile.status === 'deleting') return [];
      return [{
        id: profile.id, name: actor.name, description: profile.description,
        avatar: actor.avatar ?? profile.avatar, avatarColor: profile.avatarColor,
        status: profile.status, canonicalSessionId: canonical.get(profile.id),
        lastMessagePreview: null, lastMessageAt: null, lastMessageRole: null,
        needsAttention: false, hiddenAt: profile.hiddenAt, pinnedAt: profile.pinnedAt,
        activityAt: profile.updatedAt, currentVersion: profile.currentVersion, updatedAt: profile.updatedAt,
      } satisfies BotRemoteResourceSource];
    }).sort((left, right) => Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt))
      || right.activityAt - left.activityAt || left.id.localeCompare(right.id));
  }
  return {
    collection: { id: TEAMMATES_REMOTE_COLLECTION_ID, resourceKind: BOT_REMOTE_RESOURCE_KIND,
      title: TEAMMATES_TITLE, placement: 'home-scope', icon: { name: 'users', fallbackText: '••' } },
    async list(_context, request) {
      const query = request.query?.trim().toLocaleLowerCase() ?? '';
      const sources = await localSources();
      const filtered = query ? sources.filter(source => [source.name, source.description]
        .some(value => value.toLocaleLowerCase().includes(query))) : sources;
      const items = filtered.slice(0, Math.min(request.limit ?? 200, 200)).map(botRemoteCollectionItemFromSource);
      return { collectionId: TEAMMATES_REMOTE_COLLECTION_ID, revision: items.map(item => item.revision).join('|'), items };
    },
    async get(_context, request) {
      const source = (await localSources()).find(row => row.id === request.ref.id);
      if (!source) throw new RemoteResourceRegistryError('NOT_FOUND', 'Buddy unavailable');
      return botRemoteResourceFromSource(source);
    },
  };
}
