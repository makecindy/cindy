import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { RemoteActionInvokeRequest, RemoteActionInvokeResponse, RemoteCollectionItem, RemoteResource, RemoteResourceBlock } from '@cindy/device-link';
import type { RemoteResourceHostContext, RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { COMPANION_IMPORT_OPEN_ACTION, openCompanionImport } from '../../../desktop/src/main/bot-import/remoteResourceCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, schedules, sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { CompanionRuntimeActor } from '../../../desktop/src/main/companion-cloud/runtime.js';
import type { CompanionAutomationRestoreIssue } from '../../../desktop/src/main/companion-cloud/types.js';
import { COMPANION_AUTOMATION_PREFIX } from '../../../desktop/src/main/companion-cloud/uploader.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { readTeammateProjectMode } from '../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { resolveSystemLocale } from '../../../desktop/src/shared/locale.js';
import { companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { botRemoteCollectionItemFromSource, botRemoteResourceFromSource, TEAMMATES_REMOTE_COLLECTION_ID,
  BOT_REMOTE_RESOURCE_KIND, TEAMMATES_TITLE } from '../../../desktop/src/main/localDb/ipc/botRemoteResourceProjection.js';
import type { BotRemoteResourceSource } from '../../../desktop/src/main/localDb/ipc/bots.js';
import { parseJson } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { botInvitationProgress } from '../../../desktop/src/shared/botInvitation.js';
import { botProfileFields, botProfileCopy, botProfilePatch, botDeleteAction, botDeleteResponse, createBoundBotResourceActions } from '../../../desktop/src/main/localDb/ipc/botRemoteSettingsResource.js';
import { editorCopy } from '../../../desktop/src/main/localDb/ipc/botRemoteEditors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

interface ChatMe {
  actor: { id: string };
  deviceId?: string | null;
  capabilities?: { companionHome?: boolean; directRoomClaim?: boolean; companionStore?: number; companionDeleteDisposition?: number; companionLiveBlackCatAvatar?: number };
}

export interface HostCompanionHome {
  actorId: string;
  humanActorId: string;
  deviceId: string;
  assertCurrent(): void;
  isFresh(): boolean;
}

export class CompanionDeviceIdentityMismatch extends RemoteResourceRegistryError {
  constructor() { super('NOT_FOUND', 'Companion identity is not available'); }
}

interface HomeSnapshot {
  humanActorId: string;
  enabled: boolean;
  directRoomClaim: boolean;
  companionStore: boolean;
  companionDeleteDisposition?: boolean;
  supportsLiveBlackCat?: boolean;
  registeredActors: CompanionRuntimeActor[];
  actors: HomeActors;
}

const HOME_SNAPSHOT_TTL_MS = 60_000;
const HOME_WRITE_PROOF_MS = 5_000;
const HOME_SNAPSHOT_MAX_STALE_MS = 5 * 60_000;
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
  startedAt: number;
  revision: number;
  result: Promise<HomeSnapshot>;
}

function sameScope(left: ReadScope, right: ReadScope): boolean {
  return left.owner === right.owner && left.db === right.db && left.self === right.self
    && left.holdGeneration === right.holdGeneration && left.held === right.held;
}

function omitConversationActivity<T extends RemoteCollectionItem>(item: T): T {
  const { teammateActivity: _activity, lastReplyAt: _reply, timestamp: _timestamp, ...display } = item.display;
  return { ...item, display };
}

const AUTOMATION_PREVIEW_LIMIT = 20;
const projectAutomationI18n = createMainI18n(() => []);
const automationIssueLabels: Record<CompanionAutomationRestoreIssue, string> = {
  'agent-location': 'logic.errors.scheduleRemoteAgentLocationUnsupported',
  'bound-model-selection': 'logic.errors.scheduleBoundModelSelectionUnsupported',
  configuration: 'bots.cloud.projectSchedules.configuration',
};

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

export function createHostCompanionEntry(ports: {
  request<T>(path: string, signal: AbortSignal): Promise<T>;
  selfDeviceId(): string | null;
  profileHoldGeneration(): number;
  profileHeld(): boolean;
  projectAutomationRestoreIssues?(botId: string): Readonly<Record<string, CompanionAutomationRestoreIssue>> | undefined;
  now?(): number;
  deleteCompanion?(
    botId: string,
    actorId: string,
    options: { confirmName?: string; keepLocalProject?: boolean },
    assertAccess: () => void,
  ): Promise<{ cleanupPending: boolean }>;
  updateProfile?(patch: { id: string } & ReturnType<typeof botProfilePatch>, version: number, assertAccess: () => void): Promise<void>;
  setPinned?(botId: string, pinned: boolean, assertAccess: () => void): Promise<number | null>;
  createCompanion?(
    input: { id: string; name: string; avatarImageBase64: string; locale?: string },
    assertAccess: () => void,
  ): Promise<void>;
}): RemoteResourceProvider & {
  verifyLocalHome(botId: string): Promise<HostCompanionHome | null>;
  readRegistry(maxAgeMs?: number, signal?: AbortSignal): Promise<(HomeSnapshot & { assertCurrent(): void; ageMs(): number; isFresh(): boolean }) | null>;
  setIdentityBlocked(blocked: boolean): void;
  invalidate(): void;
  invokeSettingsAction(context: RemoteResourceHostContext, request: RemoteActionInvokeRequest, assertAccess: () => void): Promise<RemoteActionInvokeResponse>;
  dispose(): void;
} {
  let disposed = false;
  let blockedScope: ReadScope | undefined;
  let cached: HomeRead | undefined;
  let liveRead: HomeRead | undefined;
  let lastSettled: HomeRead | undefined;
  const now = ports.now ?? (() => performance.now());
  const invalidate = () => {
    const old = cached;
    const pending = liveRead;
    const settled = lastSettled;
    cached = undefined;
    liveRead = undefined;
    lastSettled = undefined;
    old?.abort.abort();
    if (pending !== old) pending?.abort.abort();
    if (settled !== old && settled !== pending) settled?.abort.abort();
  };
  let revision = 0;
  const invalidateRegistry = () => { revision += 1; invalidate(); };
  const unsubscribe = onAppSessionInvalidated(invalidateRegistry);

  function readScope(): ReadScope {
    const owner = activeOwnerScopeKey();
    const db = getCurrentDbClientSnapshot();
    if (disposed || !owner || !db || isAppSessionBoundaryPending())
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Account changed');
    return { owner, db, self: ports.selfDeviceId(), holdGeneration: ports.profileHoldGeneration(), held: ports.profileHeld() };
  }

  function assertCurrent(entry: HomeRead) {
    if (entry.revision !== revision || entry.abort.signal.aborted || !sameScope(entry.scope, readScope()))
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity changed');
  }

  const actions = createBoundBotResourceActions({
    owner: activeOwnerScopeKey,
    assertOwner(owner) {
      if (readScope().owner !== owner) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
    },
  });

  const isBlocked = (scope: ReadScope) => !!blockedScope && sameScope(blockedScope, scope);

  function readHomes(scope: ReadScope & { self: string }, maxAgeMs = HOME_SNAPSHOT_TTL_MS): HomeRead {
    const startedAt = now();
    if ((cached && !sameScope(cached.scope, scope)) || (liveRead && !sameScope(liveRead.scope, scope))
      || (lastSettled && !sameScope(lastSettled.scope, scope))) invalidate();
    if (liveRead) return liveRead;
    if (cached && startedAt < cached.startedAt + maxAgeMs) return cached;
    const abort = new AbortController();
    const entry: HomeRead = { scope, abort, revision, startedAt, expiresAt: null, result: Promise.resolve().then(async () => {
      assertCurrent(entry);
      const me = await raceWithAbort(ports.request<ChatMe>('/me', abort.signal), abort.signal);
      assertCurrent(entry);
      if (!me || typeof me.actor?.id !== 'string' || !me.actor.id)
        throw new RemoteResourceRegistryError('INTERNAL', 'Companion identity is unavailable');
      if (me.deviceId !== scope.self) throw new CompanionDeviceIdentityMismatch();
      const enabled = me.capabilities?.companionHome === true;
      const capabilities = { enabled, directRoomClaim: enabled && me.capabilities?.directRoomClaim === true,
        companionStore: enabled && me.capabilities?.companionStore === 1,
        companionDeleteDisposition: enabled && me.capabilities?.companionDeleteDisposition === 1,
        supportsLiveBlackCat: me.capabilities?.companionLiveBlackCatAvatar === 1 };
      if (!enabled) return { ...capabilities, humanActorId: me.actor.id, registeredActors: [], actors: new Map() };
      const actors = await raceWithAbort(ports.request<CompanionRuntimeActor[]>('/actors', abort.signal), abort.signal);
      assertCurrent(entry);
      if (!Array.isArray(actors)) throw new RemoteResourceRegistryError('INTERNAL', 'Companion actors are unavailable');
      const homes = companionSnapshot({ enabled: true, selfDeviceId: scope.self, humanActorId: me.actor.id, actors });
      return { ...capabilities, humanActorId: me.actor.id, registeredActors: actors,
        actors: new Map(homes.actors.filter(actor => actor.homeDeviceId === scope.self).map(actor => [actor.externalId, actor])) };
    }).then(snapshot => {
      assertCurrent(entry);
      entry.expiresAt = startedAt + HOME_SNAPSHOT_TTL_MS;
      lastSettled = entry;
      return snapshot;
    }).catch(error => {
      if (cached !== entry) throw error;
      cached = undefined;
      const identityRejected = error instanceof CompanionDeviceIdentityMismatch
        || (error instanceof ChatResponseError && error.message === 'IDENTITY_MISMATCH');
      const stale = lastSettled;
      if ((identityRejected || error instanceof RemoteResourceRegistryError) && stale?.revision === entry.revision
        && sameScope(stale.scope, entry.scope)) {
        lastSettled = undefined;
        if (identityRejected) stale.abort.abort();
      }
      throw error;
    }).finally(() => {
      if (liveRead === entry) liveRead = undefined;
    }) };
    cached = entry;
    liveRead = entry;
    return entry;
  }

  function readListHomes(scope: ReadScope & { self: string }): HomeRead {
    const entry = readHomes(scope);
    const stale = lastSettled;
    if (entry.expiresAt !== null || !stale || stale === entry || stale.revision !== revision
      || stale.abort.signal.aborted || !sameScope(stale.scope, scope)
      || now() >= stale.startedAt + HOME_SNAPSHOT_MAX_STALE_MS) return entry;
    void entry.result.catch(() => undefined);
    return stale;
  }

  async function localSources({ allowStale = false } = {}): Promise<Array<BotRemoteResourceSource & { actorId: string }>> {
    const scope = readScope();
    if (!scope.self) { invalidate(); return []; }
    if (isBlocked(scope)) return [];
    const self = { ...scope, self: scope.self };
    const entry = allowStale ? readListHomes(self) : readHomes(self);
    const { actors: ownActors } = await entry.result;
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
      if (!actor || !canonical.has(profile.id) || profile.status === 'archived' || profile.status === 'deleting') return [];
      return [{
        id: profile.id, actorId: actor.id, description: profile.description,
        name: ports.updateProfile && profile.status === 'active' ? profile.displayName : actor.name,
        avatar: actor.avatar ?? profile.avatar, avatarColor: profile.avatarColor,
        status: profile.status, canonicalSessionId: canonical.get(profile.id),
        lastMessagePreview: null, lastMessageAt: null, lastMessageRole: null,
        needsAttention: false, hiddenAt: profile.hiddenAt, pinnedAt: profile.pinnedAt,
        activityAt: profile.updatedAt, currentVersion: profile.currentVersion, updatedAt: profile.updatedAt,
      } satisfies BotRemoteResourceSource & { actorId: string }];
    }).sort((left, right) => Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt))
      || (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0)
      || right.activityAt - left.activityAt || left.id.localeCompare(right.id));
  }
  async function projectAutomationBlock(
    botId: string, scope: ReadScope, locale: string | undefined,
  ): Promise<RemoteResourceBlock | undefined> {
    const issues = ports.projectAutomationRestoreIssues?.(botId);
    if (!issues || !await readTeammateProjectMode(botId)) return;
    const workingDir = teammateWorkspaceDir(ownerScopedUserDataPath(), botId);
    const rows = await scope.db.client.drizzle.select({
      id: schedules.projectConfigId, name: schedules.name, status: schedules.status,
    }).from(schedules).where(and(eq(schedules.source, 'project'), eq(schedules.workingDir, workingDir)))
      .orderBy(schedules.name, schedules.id).limit(AUTOMATION_PREVIEW_LIMIT + 1);
    const language = resolveSystemLocale(locale);
    const t = (key: string) => projectAutomationI18n.t(key, language);
    const prefix = 'bots.cloud.projectSchedules';
    const notes = [t('bots.cloud.projectDesktopNotificationUnavailable')];
    const reasons = Object.values(issues);
    if (reasons.length) {
      const summary = t(`${prefix}.skipped`).replace('{{count}}', String(reasons.length));
      notes.push([summary, ...[...new Set(reasons)].map(reason => t(automationIssueLabels[reason]))].join('\n'));
    }
    const preview = rows.slice(0, AUTOMATION_PREVIEW_LIMIT)
      .filter(row => !Object.hasOwn(issues, COMPANION_AUTOMATION_PREFIX + row.id))
      .map(row => ({
        name: row.name.replace(/\s+/g, ' ').trim().slice(0, 120),
        status: t(`scheduler.presentation.status.${row.status}`),
      }));
    const format = (nameFor: (name: string) => string) => {
      const lines = preview.map(row => `• ${nameFor(row.name)} · ${row.status}`);
      if (rows.length > AUTOMATION_PREVIEW_LIMIT) lines.push(t(`${prefix}.more`));
      return [...notes, lines.length ? lines.join('\n') : t(`${prefix}.empty`)].join('\n\n');
    };
    return {
      id: 'project-automations', primitive: 'markdown', title: t(`${prefix}.title`),
      fallbackMarkdown: format(name => name.replace(/[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/g, '\\$&')),
      data: { plainText: format(name => name) },
    };
  }

  function createEditor(context: RemoteResourceHostContext, request: { ref: RemoteResource['ref']; client: { primitives: readonly string[] } }): RemoteResource {
    const create = ports.createCompanion;
    const scope = readScope();
    if (!create || scope.held || isBlocked(scope) || !request.client.primitives.includes('form'))
      throw new RemoteResourceRegistryError('NOT_FOUND', 'Buddy creation unavailable');
    const title = editorCopy.create;
    const resource: RemoteResource = {
      ref: request.ref, revision: '1', display: { title }, links: [],
      blocks: [{ id: 'create', title, primitive: 'form', fallbackMarkdown: title.fallback,
        data: { actionId: 'create', values: { name: '', avatarImageBase64: '' } } }],
      actions: [{ id: 'create', label: title, fields: [
        { id: 'name', label: editorCopy.name, kind: 'text', required: true },
        { id: 'avatarImageBase64', label: editorCopy.avatar, kind: 'text', required: true },
      ] }],
    };
    const assertScope = () => {
      const current = readScope();
      if (!sameScope(scope, current) || isBlocked(current)) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
    };
    return actions.bind(context, resource, async () => assertScope(), async (invoke, assertAccess) => {
      const input = invoke.input ?? {};
      const invalid = () => { throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid buddy field'); };
      if (Object.keys(input).some(key => key !== 'name' && key !== 'avatarImageBase64' && key !== 'requestId')) return invalid();
      const { requestId, avatarImageBase64 } = input;
      if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) return invalid();
      const name = typeof input.name === 'string' && input.name.length <= 200 ? input.name.trim() : '';
      if (!name) return invalid();
      if (typeof avatarImageBase64 !== 'string' || !avatarImageBase64 || avatarImageBase64.length > 60_000) return invalid();
      const guard = () => { assertAccess(); assertScope(); };
      const botId = `bot_mobile_${createHash('sha256')
        .update(JSON.stringify([scope.owner, context.controllerDeviceId, requestId])).digest('hex').slice(0, 40)}`;
      const [existing] = await scope.db.client.drizzle.select({ id: botProfiles.id }).from(botProfiles)
        .where(eq(botProfiles.id, botId)).limit(1);
      guard();
      if (!existing) {
        const locale = invoke.client?.locale;
        try {
          await create!({ id: botId, name, avatarImageBase64, ...(locale ? { locale } : {}) }, guard);
        } catch (error) {
          const match = /^\[(INVALID_PARAMS|ALREADY_EXISTS)\]\s*(.*)$/s.exec(error instanceof Error ? error.message : '');
          if (match) throw new RemoteResourceRegistryError(match[1] as 'INVALID_PARAMS' | 'ALREADY_EXISTS', match[2]);
          throw error;
        }
        guard();
      }
      invalidateRegistry();
      return { effects: [
        { kind: 'refresh-collection', collectionId: TEAMMATES_REMOTE_COLLECTION_ID },
        { kind: 'navigate', target: { kind: 'resource', ref: { collectionId: TEAMMATES_REMOTE_COLLECTION_ID, kind: BOT_REMOTE_RESOURCE_KIND, id: botId } } },
      ] };
    });
  }

  async function verifyLocalHome(botId: string): Promise<HostCompanionHome | null> {
    const scope = readScope();
    if (!scope.self || scope.held || isBlocked(scope)) return null;
    const entry = readHomes({ ...scope, self: scope.self }, HOME_WRITE_PROOF_MS);
    const { humanActorId, actors } = await entry.result;
    assertCurrent(entry);
    const actor = actors.get(botId);
    return actor ? { actorId: actor.id, humanActorId, deviceId: scope.self, assertCurrent: () => assertCurrent(entry),
      isFresh: () => now() < entry.startedAt + HOME_WRITE_PROOF_MS } : null;
  }
  return {
    collection: { id: TEAMMATES_REMOTE_COLLECTION_ID, resourceKind: BOT_REMOTE_RESOURCE_KIND,
      title: TEAMMATES_TITLE, placement: 'home-scope', icon: { name: 'users', fallbackText: '••' },
      ...(ports.createCompanion ? { actions: [{ id: 'open-create', label: editorCopy.create }] } : {}) },
    async list(_context, request) {
      const query = request.query?.trim().toLocaleLowerCase() ?? '';
      const sources = await localSources({ allowStale: true });
      const filtered = query ? sources.filter(source => [source.name, source.description]
        .some(value => value.toLocaleLowerCase().includes(query))) : sources;
      const items = filtered.slice(0, Math.min(request.limit ?? 200, 200))
        .map(source => omitConversationActivity(botRemoteCollectionItemFromSource(source)));
      return { collectionId: TEAMMATES_REMOTE_COLLECTION_ID, revision: items.map(item => item.revision).join('|'), items };
    },
    async get(context, request) {
      if (request.ref.id === 'create') {
        const resource = await createEditor(context, request);
        return { ...resource, actions: [...(resource.actions ?? []), COMPANION_IMPORT_OPEN_ACTION] };
      }
      const scope = readScope();
      const version = revision;
      const source = (await localSources()).find(row => row.id === request.ref.id);
      if (!source) throw new RemoteResourceRegistryError('NOT_FOUND', 'Buddy unavailable');
      const resource = omitConversationActivity(botRemoteResourceFromSource(source));
      const block = request.client.primitives.includes('markdown')
        ? await projectAutomationBlock(source.id, scope, request.client.locale) : undefined;
      if (version !== revision || !sameScope(scope, readScope()))
        throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity changed');
      if (block) resource.blocks = [...resource.blocks ?? [], block];
      if (scope.held) return resource;
      const remove = request.client.primitives.includes('action') ? ports.deleteCompanion : undefined;
      const edit = request.client.primitives.includes('form') && source.status === 'active' ? ports.updateProfile : undefined;
      const assertScope = () => {
        const current = readScope();
        if (!sameScope(scope, current) || isBlocked(current)) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
      };
      if (edit) {
        const [row] = await scope.db.client.drizzle.select({
          name: botProfiles.displayName, description: botProfiles.description,
          identity: botProfileVersions.identitySource, config: botProfileVersions.capabilitiesJson,
        }).from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
          eq(botProfileVersions.version, botProfiles.currentVersion))).where(and(eq(botProfiles.id, source.id),
          eq(botProfiles.currentVersion, source.currentVersion), eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt))).limit(1);
        assertScope();
        if (!row || version !== revision) throwIpcError('PRECONDITION_FAILED', 'Refresh buddy settings before retrying');
        const invalid = {};
        const config = parseJson(row.config, invalid);
        if (config === invalid) throwIpcError('PRECONDITION_FAILED', 'Buddy configuration unavailable');
        const stage = botInvitationProgress(config.invitation)?.stage;
        const values = { name: row.name, description: row.description, identity: row.identity ?? '' };
        const title = botProfileCopy.title;
        const large = Object.values(values).some(text => text.length > 12_000);
        if (!large) resource.actions = [...(resource.actions ?? []), { id: 'profile', label: title, fields: botProfileFields(),
          ...(stage && stage !== 'ready' && stage !== 'avatar' ? { disabled: true } : {}) }];
        resource.blocks = [...resource.blocks ?? [], large
          ? { id: 'profile', primitive: 'markdown', title, fallbackMarkdown: Object.values(values).join('\n\n').slice(0, 60_000) }
          : { id: 'profile', primitive: 'form', title, fallbackMarkdown: title.fallback, data: { actionId: 'profile', values } }];
      }
      if (remove) {
        const action = botDeleteAction('delete', request.client.primitives);
        resource.actions = [...resource.actions ?? [], action];
        resource.blocks = [...resource.blocks ?? [], {
          id: 'delete', primitive: 'action', fallbackMarkdown: action.label.fallback, data: { actionId: action.id },
        }];
      }
      if (!resource.actions?.length) return resource;
      resource.revision += `:${source.actorId}`;
      return actions.bind(context, resource, async () => {
        assertScope();
        const [profile] = await scope.db.client.drizzle.select({ status: botProfiles.status, hiddenAt: botProfiles.hiddenAt })
          .from(botProfiles).where(eq(botProfiles.id, source.id)).limit(1);
        assertScope();
        if (!profile || profile.hiddenAt != null || profile.status === 'archived' || profile.status === 'deleting') {
          throwIpcError('PRECONDITION_FAILED', 'Buddy is no longer available on this computer');
        }
      }, async (request, assertAccess) => {
        const input = request.input ?? {};
        if (request.actionId === 'profile' && edit) {
          if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid buddy profile');
          const patch = botProfilePatch(input);
          if (!Object.keys(patch).length) throwIpcError('INVALID_PARAMS', 'Empty buddy profile');
          const home = await verifyLocalHome(source.id);
          const guard = () => {
            assertAccess();
            assertScope();
            if (!home || home.actorId !== source.actorId || !home.isFresh()) throwIpcError('PRECONDITION_FAILED', 'Buddy home changed');
            home.assertCurrent();
          };
          guard();
          const [current] = await scope.db.client.drizzle.select({ version: botProfiles.currentVersion }).from(botProfiles)
            .where(and(eq(botProfiles.id, source.id), eq(botProfiles.status, 'active'), isNull(botProfiles.hiddenAt))).limit(1);
          guard();
          if (current?.version !== source.currentVersion) throwIpcError('PRECONDITION_FAILED', 'Refresh buddy settings before retrying');
          await edit({ id: source.id, ...patch }, source.currentVersion, guard);
          return { effects: [
            { kind: 'refresh-collection', collectionId: TEAMMATES_REMOTE_COLLECTION_ID },
            { kind: 'refresh-resource', ref: resource.ref },
            { kind: 'toast', message: botProfileCopy.saved },
          ] };
        }
        if (!remove || request.actionId !== 'delete') throwIpcError('INVALID_PARAMS', 'Unknown buddy action');
        const keys = Object.keys(input);
        if (keys.some(key => key !== 'keepLocalProject' && key !== 'confirmName'))
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Unknown buddy field');
        if ('keepLocalProject' in input && typeof input.keepLocalProject !== 'boolean')
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid delete option');
        if ('confirmName' in input && (typeof input.confirmName !== 'string' || input.confirmName.length > 200))
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid buddy field');
        const receipt = await remove(source.id, source.actorId, {
          ...(typeof input.confirmName === 'string' ? { confirmName: input.confirmName } : {}),
          keepLocalProject: input.keepLocalProject === true,
        }, () => {
          assertScope();
          assertAccess();
        });
        return botDeleteResponse(source.id, receipt.cleanupPending);
      });
    },
    async invokeSettingsAction(context, request, assertAccess) {
      if (ports.createCompanion && request.actionId === COMPANION_IMPORT_OPEN_ACTION.id && request.resourceRef?.id === 'create') return openCompanionImport();
      if (request.actionId === 'pin') {
        const botId = request.resourceRef?.id;
        const pinned = request.input?.pinned;
        if (request.resourceRef?.collectionId !== TEAMMATES_REMOTE_COLLECTION_ID
          || request.resourceRef.kind !== BOT_REMOTE_RESOURCE_KIND
          || typeof botId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(botId) || typeof pinned !== 'boolean') {
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid pin request');
        }
        const setPinned = ports.setPinned;
        if (!setPinned) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Buddy pin is unavailable');
        assertAccess();
        const scope = readScope();
        const source = (await localSources()).find(row => row.id === botId);
        if (!source || !sameScope(scope, readScope())) throw new RemoteResourceRegistryError('NOT_FOUND', 'Buddy unavailable');
        let pinnedAt: number | null = source.pinnedAt ?? null;
        if (Boolean(source.pinnedAt) !== pinned) {
          pinnedAt = await setPinned(botId, pinned, () => {
            assertAccess();
            if (!sameScope(scope, readScope())) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
          });
          if (!sameScope(scope, readScope())) throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity changed');
        }
        return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_REMOTE_COLLECTION_ID }], pinned, pinnedAt };
      }
      const result = await actions.invoke(context, request, assertAccess);
      if (!result) throwIpcError('PRECONDITION_FAILED', 'Refresh buddy settings before retrying');
      return result;
    },
    verifyLocalHome,
    async readRegistry(maxAgeMs, signal) {
      signal?.throwIfAborted();
      const scope = readScope();
      if (!scope.self || scope.held || isBlocked(scope)) return null;
      if (maxAgeMs === 0 && liveRead) {
        await raceWithAbort(liveRead.result.catch(() => undefined), signal);
        signal?.throwIfAborted();
        if (!sameScope(scope, readScope()) || isBlocked(scope)) return null;
      }
      const entry = readHomes({ ...scope, self: scope.self }, maxAgeMs);
      const snapshot = await raceWithAbort(entry.result, signal);
      signal?.throwIfAborted();
      assertCurrent(entry);
      return { ...snapshot, assertCurrent: () => assertCurrent(entry),
        ageMs: () => now() - entry.startedAt,
        isFresh: () => entry.expiresAt !== null && now() < entry.expiresAt };
    },
    setIdentityBlocked(blocked) {
      blockedScope = blocked ? readScope() : undefined;
      invalidateRegistry();
    },
    invalidate: invalidateRegistry,
    dispose() { disposed = true; unsubscribe(); invalidate(); },
  };
}
