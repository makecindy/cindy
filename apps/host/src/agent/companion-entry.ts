/** Read-only companion identity and remote roster for the Node Host.
 * Chat Server owns the actor/home fact; this adapter only projects Host-local copies.
 * Claiming a new home and accepting companion work belong to the execution assembly.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { RemoteCollectionItem } from '@cindy/device-link';
import type { RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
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

const HOME_SNAPSHOT_TTL_MS = 60_000;
type HomeActors = ReadonlyMap<string, ReturnType<typeof companionSnapshot>['actors'][number]>;

interface ReadScope {
  owner: string;
  db: CurrentDbClientSnapshot;
  self: string | null;
  holdGeneration: number;
  held: boolean;
}

interface HomeRead {
  scope: ReadScope;
  abort: AbortController;
  expiresAt: number | null;
  actors: Promise<HomeActors>;
}

function sameScope(left: ReadScope, right: ReadScope): boolean {
  return left.owner === right.owner && left.db === right.db && left.self === right.self
    && left.holdGeneration === right.holdGeneration && left.held === right.held;
}

function omitConversationActivity<T extends RemoteCollectionItem>(item: T): T {
  // B1 has no conversation projection. Default values would look like live idle or unread state.
  const { teammateActivity: _activity, lastReplyAt: _reply, timestamp: _timestamp, ...display } = item.display;
  return { ...item, display };
}

export function createHostCompanionEntry(ports: {
  request<T>(path: string, signal: AbortSignal): Promise<T>;
  selfDeviceId(): string | null;
  profileHoldGeneration(): number;
  profileHeld(): boolean;
  now?(): number;
}): RemoteResourceProvider & { dispose(): void } {
  let disposed = false;
  let cached: HomeRead | undefined;
  const now = ports.now ?? (() => performance.now());
  const invalidate = () => {
    const old = cached;
    cached = undefined;
    old?.abort.abort();
  };
  const unsubscribe = onAppSessionInvalidated(invalidate);

  function readScope(): ReadScope {
    const owner = activeOwnerScopeKey();
    const db = getCurrentDbClientSnapshot();
    if (disposed || !owner || !db || isAppSessionBoundaryPending())
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
    return { owner, db, self: ports.selfDeviceId(), holdGeneration: ports.profileHoldGeneration(), held: ports.profileHeld() };
  }

  function assertCurrent(entry: HomeRead) {
    if (cached !== entry || !sameScope(entry.scope, readScope()))
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity changed');
  }

  function readHomes(scope: ReadScope & { self: string }): HomeRead {
    const startedAt = now();
    if (cached && sameScope(cached.scope, scope) && (cached.expiresAt === null || startedAt < cached.expiresAt)) return cached;
    invalidate();
    const abort = new AbortController();
    const entry: HomeRead = { scope, abort, expiresAt: null, actors: Promise.resolve().then(async () => {
      assertCurrent(entry);
      const me = await ports.request<ChatMe>('/me', abort.signal);
      assertCurrent(entry);
      if (!me || typeof me.actor?.id !== 'string' || !me.actor.id || me.deviceId !== scope.self)
        throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity is not available');
      if (me.capabilities?.companionHome !== true) return new Map();
      const actors = await ports.request<ChatActor[]>('/actors', abort.signal);
      assertCurrent(entry);
      if (!Array.isArray(actors)) throw new RemoteResourceRegistryError('INTERNAL', 'Companion actors are unavailable');
      const homes = companionSnapshot({ enabled: true, selfDeviceId: scope.self, humanActorId: me.actor.id, actors });
      return new Map(homes.actors.filter(actor => actor.homeDeviceId === scope.self).map(actor => [actor.externalId, actor]));
    }).then(actors => {
      assertCurrent(entry);
      entry.expiresAt = startedAt + HOME_SNAPSHOT_TTL_MS;
      return actors;
    }).catch(error => {
      if (cached === entry) invalidate();
      throw error;
    }) };
    cached = entry;
    return entry;
  }

  async function localSources(): Promise<BotRemoteResourceSource[]> {
    const scope = readScope();
    if (!scope.self) { invalidate(); return []; }
    const entry = readHomes({ ...scope, self: scope.self });
    const ownActors = await entry.actors;
    assertCurrent(entry);
    if (!ownActors.size) return [];
    const db = scope.db.client;
    const [profiles, links] = await Promise.all([
      db.drizzle.select().from(botProfiles).where(isNull(botProfiles.hiddenAt)),
      db.drizzle.select({ botId: botSessionLinks.botId, sessionId: botSessionLinks.sessionId })
        .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .where(and(eq(botSessionLinks.role, 'canonical'), isNull(botSessionLinks.archivedAt), eq(sessions.status, 'active'))),
    ]);
    assertCurrent(entry);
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
      const items = filtered.slice(0, Math.min(request.limit ?? 200, 200))
        .map(source => omitConversationActivity(botRemoteCollectionItemFromSource(source)));
      return { collectionId: TEAMMATES_REMOTE_COLLECTION_ID, revision: items.map(item => item.revision).join('|'), items };
    },
    async get(_context, request) {
      const source = (await localSources()).find(row => row.id === request.ref.id);
      if (!source) throw new RemoteResourceRegistryError('NOT_FOUND', 'Buddy unavailable');
      return omitConversationActivity(botRemoteResourceFromSource(source));
    },
    dispose() { disposed = true; unsubscribe(); invalidate(); },
  };
}
