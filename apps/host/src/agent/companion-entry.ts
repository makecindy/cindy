import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { RemoteActionInvokeRequest, RemoteActionInvokeResponse, RemoteCollectionItem, RemoteResource, RemoteResourceBlock } from '@cindy/device-link';
import type { RemoteResourceHostContext, RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { COMPANION_IMPORT_OPEN_ACTION, openCompanionImport } from '../../../desktop/src/main/bot-import/remoteResourceCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botProfileVersions, botSessionLinks, schedules, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { botInvitationProgress, type BotInvitationProgress } from '../../../desktop/src/shared/botInvitation.js';
import type { CompanionRuntimeActor } from '../../../desktop/src/main/companion-cloud/runtime.js';
import type { CompanionAutomationRestoreIssue } from '../../../desktop/src/main/companion-cloud/types.js';
import { COMPANION_AUTOMATION_PREFIX } from '../../../desktop/src/main/companion-cloud/uploader.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { projectBotInvitationProgress } from '../../../desktop/src/main/maker-ipc/botInvitationCore.js';
import { readTeammateProjectMode } from '../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { resolveSystemLocale } from '../../../desktop/src/shared/locale.js';
import { companionSnapshot } from '../../../desktop/src/main/companion-cloud/homes.js';
import { botRemoteCollectionItemFromSource, botRemoteResourceFromSource, TEAMMATES_REMOTE_COLLECTION_ID,
  BOT_REMOTE_RESOURCE_KIND, TEAMMATES_TITLE } from '../../../desktop/src/main/localDb/ipc/botRemoteResourceProjection.js';
import type { BotRemoteResourceSource } from '../../../desktop/src/main/localDb/ipc/bots.js';
import { botDeleteAction, botDeleteResponse, createBoundBotResourceActions } from '../../../desktop/src/main/localDb/ipc/botRemoteSettingsResource.js';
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

const RETRY_INVITATION_LABEL = {
  fallback: 'Try Again',
  translations: {
    'zh-CN': '重试', 'zh-TW': '重試', ja: '再試行', ko: '다시 시도',
    es: 'Volver a intentar', fr: 'Réessayer', de: 'Erneut versuchen',
    'pt-PT': 'Tentar novamente', 'pt-BR': 'Tentar novamente', id: 'Coba lagi',
    'zh-Hant-x-lzh': '再試', 'zh-Hans-x-lzh': '再试',
  },
} as const;

function parseCapabilities(
  raw: string | null | undefined,
): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function matchCompanionError(error: unknown) {
  return /^\[(INVALID_PARAMS|ALREADY_EXISTS|PRECONDITION_FAILED|PERMISSION_DENIED)\]\s*(.*)$/s
    .exec(error instanceof Error ? error.message : '');
}

function mapCompanionProfileError(error: unknown): never {
  const match = matchCompanionError(error);
  if (match) {
    const [, code, message] = match;
    if (code === 'INVALID_PARAMS' || code === 'ALREADY_EXISTS') {
      throw new RemoteResourceRegistryError(code, message);
    }
    throwIpcError(code as 'PRECONDITION_FAILED' | 'PERMISSION_DENIED', message);
  }
  throw error;
}

function isIdentityOrAuthRejection(error: unknown): boolean {
  if (error instanceof RemoteResourceRegistryError) return true;
  return error instanceof ChatResponseError
    && (error.message === 'IDENTITY_MISMATCH' || error.status === 401 || error.status === 403);
}

function isOrdinaryInvitation(capabilities: Record<string, unknown>): boolean {
  const raw = capabilities.invitation;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  return !record.avatarRequested && record.welcomeClientId == null;
}

function unavailableCloudActorIds(
  registeredActors: readonly CompanionRuntimeActor[],
  selfDeviceId: string | null,
): Set<string> {
  const unavailable = new Set<string>();
  for (const actor of registeredActors) {
    if (actor.kind !== 'bot' || !actor.externalId) continue;
    if (actor.disabled === true || (Boolean(actor.homeDeviceId) && actor.homeDeviceId !== selfDeviceId)) {
      unavailable.add(actor.externalId);
    }
  }
  return unavailable;
}

function isUnavailableCloudActor(
  registeredActors: readonly CompanionRuntimeActor[],
  botId: string,
  selfDeviceId: string | null,
): boolean {
  return registeredActors.some(actor =>
    actor.kind === 'bot' && actor.externalId === botId
    && (actor.disabled === true || (Boolean(actor.homeDeviceId) && actor.homeDeviceId !== selfDeviceId)));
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
  setPinned?(botId: string, pinned: boolean, assertAccess: () => void): Promise<number | null>;
  createCompanion?(
    input: { id: string; name: string; avatarImageBase64: string; locale?: string },
    assertAccess: () => void,
  ): Promise<void>;
  retryCompanionInvitation?(botId: string, assertAccess: () => void): Promise<void>;
  createCompanionCanonicalSession?(
    input: {
      botId: string;
      expectedCanonicalSessionId: string | null;
      expectedProfileVersion: number;
      recoverMissingOnly?: boolean;
    },
    assertAccess: () => void,
  ): Promise<void>;
  resumeCompanionInvitation?(botId: string): void;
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

  async function readPendingInvitationSources(
    scope: ReadScope,
    registeredActors: readonly CompanionRuntimeActor[],
    botId?: string,
  ): Promise<Array<BotRemoteResourceSource & { ordinaryInvitation: boolean; rawInvitationStage: BotInvitationProgress['stage'] }>> {
    const unavailableIds = unavailableCloudActorIds(registeredActors, scope.self);
    if (botId !== undefined && unavailableIds.has(botId)) return [];
    const rows = await scope.db.client.drizzle.select({
      id: botProfiles.id,
      displayName: botProfiles.displayName,
      description: botProfiles.description,
      avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor,
      status: botProfiles.status,
      hiddenAt: botProfiles.hiddenAt,
      pinnedAt: botProfiles.pinnedAt,
      currentVersion: botProfiles.currentVersion,
      updatedAt: botProfiles.updatedAt,
      capabilitiesJson: botProfileVersions.capabilitiesJson,
    }).from(botProfiles)
      .leftJoin(botProfileVersions, and(
        eq(botProfileVersions.botId, botProfiles.id),
        eq(botProfileVersions.version, botProfiles.currentVersion),
      ))
      .where(and(
        botId === undefined ? undefined : eq(botProfiles.id, botId),
        eq(botProfiles.status, 'active'),
        isNull(botProfiles.hiddenAt),
      ));
    return rows.flatMap(profile => {
      if (unavailableIds.has(profile.id)) return [];
      const capabilities = parseCapabilities(profile.capabilitiesJson);
      if (!capabilities.ok) return [];
      const rawInvitation = botInvitationProgress(capabilities.value.invitation);
      if (!rawInvitation || rawInvitation.stage === 'ready') return [];
      const invitation = projectBotInvitationProgress(
        profile.id,
        rawInvitation,
        scope.db.client,
        scope.owner,
      );
      if (!invitation || invitation.stage === 'ready') return [];
      return [{
        id: profile.id,
        name: profile.displayName,
        description: profile.description,
        avatar: profile.avatar,
        avatarColor: profile.avatarColor,
        status: profile.status,
        invitation,
        rawInvitationStage: rawInvitation.stage,
        ordinaryInvitation: isOrdinaryInvitation(capabilities.value),
        lastMessagePreview: null,
        lastMessageAt: null,
        lastMessageRole: null,
        needsAttention: false,
        hiddenAt: profile.hiddenAt,
        pinnedAt: profile.pinnedAt,
        activityAt: profile.updatedAt,
        currentVersion: profile.currentVersion,
        updatedAt: profile.updatedAt,
      } satisfies BotRemoteResourceSource & { ordinaryInvitation: boolean; rawInvitationStage: BotInvitationProgress['stage'] }];
    });
  }

  async function assertCloudActorAvailable(scope: ReadScope, botId: string): Promise<void> {
    if (!scope.self || isBlocked(scope)) throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
    const entry = readHomes({ ...scope, self: scope.self }, HOME_WRITE_PROOF_MS);
    try {
      const { registeredActors } = await entry.result;
      assertCurrent(entry);
      if (isUnavailableCloudActor(registeredActors, botId, scope.self)) {
        throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
      }
    } catch (error) {
      if (entry.revision !== revision || entry.abort.signal.aborted || !sameScope(entry.scope, readScope())) {
        throwIpcError('PRECONDITION_FAILED', 'Companion identity changed');
      }
      if (isIdentityOrAuthRejection(error)) throwIpcError('PRECONDITION_FAILED', 'Companion identity changed');
      if (error instanceof Error && /^\[PRECONDITION_FAILED\]/.test(error.message)) throw error;
      if (lastSettled && sameScope(lastSettled.scope, scope)) {
        const previous = await lastSettled.result.catch(() => null);
        if (previous && isUnavailableCloudActor(previous.registeredActors, botId, scope.self)) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
        }
      }
    }
  }

  async function localSources({ allowStale = false, includePending = false, botId }: {
    allowStale?: boolean;
    includePending?: boolean;
    botId?: string;
  } = {}): Promise<{
    ready: Array<BotRemoteResourceSource & { actorId: string }>;
    pending: Array<BotRemoteResourceSource & { ordinaryInvitation: boolean; rawInvitationStage: BotInvitationProgress['stage'] }>;
    registeredActors: CompanionRuntimeActor[];
  }> {
    const scope = readScope();
    if (!scope.self) { invalidate(); return { ready: [], pending: [], registeredActors: [] }; }
    if (isBlocked(scope)) return { ready: [], pending: [], registeredActors: [] };
    const self = { ...scope, self: scope.self };
    const entry = allowStale ? readListHomes(self) : readHomes(self);
    const { actors: ownActors, registeredActors } = await entry.result;
    assertCurrent(entry);
    let pending = includePending ? await readPendingInvitationSources(scope, registeredActors, botId) : [];
    assertCurrent(entry);
    const db = scope.db.client;
    let ready: Array<BotRemoteResourceSource & { actorId: string }> = [];
    if (ownActors.size && (botId === undefined || ownActors.has(botId))) {
      const [profiles, links] = await Promise.all([
        db.drizzle.select().from(botProfiles).where(and(
          botId === undefined ? undefined : eq(botProfiles.id, botId),
          isNull(botProfiles.hiddenAt),
        )),
        db.drizzle.select({ botId: botSessionLinks.botId, sessionId: botSessionLinks.sessionId })
          .from(botSessionLinks).innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
          .where(and(
            botId === undefined ? undefined : eq(botSessionLinks.botId, botId),
            eq(botSessionLinks.role, 'canonical'),
            isNull(botSessionLinks.archivedAt),
            eq(sessions.status, 'active'),
          )),
      ]);
      assertCurrent(entry);
      const canonical = new Map(links.map(link => [link.botId, link.sessionId]));
      if (pending.length) {
        pending = pending.flatMap(source => {
          const canonicalSessionId = ownActors.has(source.id) ? canonical.get(source.id) : undefined;
          if (canonicalSessionId && source.rawInvitationStage === 'avatar') return [];
          return [canonicalSessionId ? { ...source, canonicalSessionId } : source];
        });
      }
      const pendingIds = new Set(pending.map(source => source.id));
      ready = profiles.flatMap(profile => {
        if (pendingIds.has(profile.id)) return [];
        const actor = ownActors.get(profile.id);
        if (!actor || !canonical.has(profile.id) || profile.status === 'archived' || profile.status === 'deleting') return [];
        return [{
          id: profile.id, actorId: actor.id, name: actor.name, description: profile.description,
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
    return { ready, pending, registeredActors };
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
      const readCreationProfileState = async (): Promise<{
        id: string;
        status: string;
        hiddenAt: number | null;
        currentVersion: number;
        capabilitiesValid: boolean;
        invitation: BotInvitationProgress | null;
        ordinaryInvitation: boolean;
        canonicalLinkSessionId: string | null;
        hasActiveCanonicalSession: boolean;
      } | null> => {
        const [profiles, links] = await Promise.all([
          scope.db.client.drizzle.select({
            id: botProfiles.id,
            status: botProfiles.status,
            hiddenAt: botProfiles.hiddenAt,
            currentVersion: botProfiles.currentVersion,
            capabilitiesJson: botProfileVersions.capabilitiesJson,
          }).from(botProfiles)
            .leftJoin(botProfileVersions, and(
              eq(botProfileVersions.botId, botProfiles.id),
              eq(botProfileVersions.version, botProfiles.currentVersion),
            ))
            .where(eq(botProfiles.id, botId)).limit(1),
          scope.db.client.drizzle.select({
            sessionId: botSessionLinks.sessionId,
            sessionStatus: sessions.status,
          }).from(botSessionLinks)
            .leftJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
            .where(and(
              eq(botSessionLinks.botId, botId),
              eq(botSessionLinks.role, 'canonical'),
              isNull(botSessionLinks.archivedAt),
            ))
            .limit(1),
        ]);
        const profile = profiles[0];
        if (!profile) return null;
        const link = links[0];
        const capabilities = parseCapabilities(profile.capabilitiesJson);
        return {
          id: profile.id,
          status: profile.status,
          hiddenAt: profile.hiddenAt,
          currentVersion: profile.currentVersion,
          capabilitiesValid: capabilities.ok,
          invitation: capabilities.ok
            ? (projectBotInvitationProgress(
                profile.id,
                botInvitationProgress(capabilities.value.invitation),
                scope.db.client,
                scope.owner,
              ) ?? null)
            : null,
          ordinaryInvitation: capabilities.ok && isOrdinaryInvitation(capabilities.value),
          canonicalLinkSessionId: link?.sessionId ?? null,
          hasActiveCanonicalSession: Boolean(link && link.sessionStatus === 'active'),
        };
      };
      let existing = await readCreationProfileState();
      guard();
      let createdNow = false;
      if (!existing) {
        const locale = invoke.client?.locale;
        try {
          await create!({ id: botId, name, avatarImageBase64, ...(locale ? { locale } : {}) }, guard);
          createdNow = true;
        } catch (error) {
          guard();
          const match = matchCompanionError(error);
          if (match?.[1] === 'ALREADY_EXISTS') {
            existing = await readCreationProfileState();
            guard();
            if (!existing) throw new RemoteResourceRegistryError('ALREADY_EXISTS', match[2]);
          } else {
            mapCompanionProfileError(error);
          }
        }
        guard();
        if (createdNow) {
          existing = await readCreationProfileState();
          guard();
          if (!existing) throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
        }
      }
      if (!existing || existing.status !== 'active' || existing.hiddenAt != null) {
        throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
      }
      if (!existing.capabilitiesValid) {
        throwIpcError('PRECONDITION_FAILED', 'Buddy configuration is unreadable');
      }
      let retriedInvitation = false;
      if (existing.invitation?.stage === 'failed') {
        if (createdNow) throwIpcError('PRECONDITION_FAILED', 'Buddy preparation failed');
        if (!existing.ordinaryInvitation || !ports.retryCompanionInvitation) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy invitation failed');
        }
        await assertCloudActorAvailable(scope, botId);
        guard();
        existing = await readCreationProfileState();
        guard();
        if (!existing || existing.status !== 'active' || existing.hiddenAt != null) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
        }
        if (!existing.capabilitiesValid) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy configuration is unreadable');
        }
        if (existing.invitation?.stage === 'failed') {
          if (!existing.ordinaryInvitation) throwIpcError('PRECONDITION_FAILED', 'Buddy invitation failed');
          try {
            await ports.retryCompanionInvitation(botId, guard);
            retriedInvitation = true;
          } catch (error) {
            guard();
            if (matchCompanionError(error)?.[1] === 'PRECONDITION_FAILED') {
              existing = await readCreationProfileState();
              guard();
              if (!existing || existing.status !== 'active' || existing.hiddenAt != null) {
                throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
              }
              if (existing.invitation?.stage === 'failed') mapCompanionProfileError(error);
            } else {
              mapCompanionProfileError(error);
            }
          }
          guard();
        }
      }
      if (!createdNow && !retriedInvitation && existing.invitation && existing.invitation.stage !== 'ready' && existing.invitation.stage !== 'failed') {
        await assertCloudActorAvailable(scope, botId);
        guard();
        existing = await readCreationProfileState();
        guard();
        if (!existing || existing.status !== 'active' || existing.hiddenAt != null) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
        }
        if (!existing.capabilitiesValid) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy configuration is unreadable');
        }
        if (existing.invitation && existing.invitation.stage !== 'ready' && existing.invitation.stage !== 'failed') {
          ports.resumeCompanionInvitation?.(botId);
        }
      }
      if (!retriedInvitation && !existing.hasActiveCanonicalSession && (!existing.invitation || existing.invitation.stage === 'ready')) {
        if (!ports.createCompanionCanonicalSession) throwIpcError('PRECONDITION_FAILED', 'Buddy session unavailable');
        const localHome = await verifyLocalHome(botId);
        guard();
        if (!localHome) throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
        const canonicalGuard = () => {
          guard();
          localHome.assertCurrent();
          if (!localHome.isFresh()) throwIpcError('PRECONDITION_FAILED', 'Companion home proof expired');
        };
        try {
          await ports.createCompanionCanonicalSession({
            botId,
            expectedCanonicalSessionId: existing.canonicalLinkSessionId,
            expectedProfileVersion: existing.currentVersion,
            recoverMissingOnly: false,
          }, canonicalGuard);
        } catch (error) {
          guard();
          if (matchCompanionError(error)?.[1] === 'PRECONDITION_FAILED') {
            const recovered = await readCreationProfileState();
            guard();
            if (!recovered || recovered.status !== 'active' || recovered.hiddenAt != null || !recovered.hasActiveCanonicalSession) {
              mapCompanionProfileError(error);
            }
          } else {
            mapCompanionProfileError(error);
          }
        }
        guard();
        const recovered = await readCreationProfileState();
        guard();
        if (!recovered || recovered.status !== 'active' || recovered.hiddenAt != null || !recovered.hasActiveCanonicalSession) {
          throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
        }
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
      const { ready, pending } = await localSources({ allowStale: true, includePending: Boolean(ports.createCompanion) });
      const sources = [...ready, ...pending].sort((left, right) =>
        Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt))
        || (right.pinnedAt ?? 0) - (left.pinnedAt ?? 0)
        || right.activityAt - left.activityAt || left.id.localeCompare(right.id));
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
      let readySource: (BotRemoteResourceSource & { actorId: string }) | undefined;
      let pendingSource: (BotRemoteResourceSource & { ordinaryInvitation: boolean }) | undefined;
      let homeReadError: unknown;
      try {
        const loaded = await localSources({ includePending: Boolean(ports.createCompanion), botId: request.ref.id });
        readySource = loaded.ready[0];
        pendingSource = loaded.pending[0];
      } catch (error) {
        if (!ports.createCompanion || isIdentityOrAuthRejection(error)) throw error;
        homeReadError = error;
      }
      if (!readySource) {
        if (ports.createCompanion && scope.self && !isBlocked(scope)) {
          let pending = pendingSource;
          if (!pending && homeReadError !== undefined) {
            const fallbackActors = lastSettled && sameScope(lastSettled.scope, scope)
              ? (await lastSettled.result.catch(() => null))?.registeredActors ?? []
              : [];
            pending = (await readPendingInvitationSources(scope, fallbackActors, request.ref.id))[0];
          }
          if (version !== revision || !sameScope(scope, readScope()))
            throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity changed');
          if (pending) {
            const resource = omitConversationActivity(botRemoteResourceFromSource(pending));
            const retryInvitation = ports.retryCompanionInvitation;
            if (pending.invitation?.stage !== 'failed' || !pending.ordinaryInvitation || !retryInvitation || scope.held) {
              return resource;
            }
            const retryRevision = `${pending.currentVersion}:${pending.invitation.stage}:${pending.status}`;
            const assertScope = () => {
              const current = readScope();
              if (!sameScope(scope, current) || current.held || isBlocked(current)) {
                throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
              }
            };
            return actions.bind(context, {
              ...resource,
              revision: retryRevision,
              actions: [{ id: 'retry-invitation', label: RETRY_INVITATION_LABEL }],
            }, async () => {
              assertScope();
              await assertCloudActorAvailable(scope, pending.id);
              assertScope();
              const [current] = await readPendingInvitationSources(scope, [], pending.id);
              assertScope();
              const nextRevision = current && current.ordinaryInvitation
                ? `${current.currentVersion}:${current.invitation?.stage}:${current.status}`
                : '';
              if (nextRevision !== retryRevision) {
                throwIpcError('PRECONDITION_FAILED', 'Resource changed');
              }
            }, async (invoke, assertAccess) => {
              if (invoke.actionId !== 'retry-invitation' || Object.keys(invoke.input ?? {}).length) {
                throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid invitation retry');
              }
              const guard = () => { assertAccess(); assertScope(); };
              guard();
              await assertCloudActorAvailable(scope, pending.id);
              guard();
              const [current] = await readPendingInvitationSources(scope, [], pending.id);
              guard();
              if (!current || !current.ordinaryInvitation || current.invitation?.stage !== 'failed') {
                throwIpcError('PRECONDITION_FAILED', 'Resource changed');
              }
              try {
                await retryInvitation(pending.id, guard);
              } catch (error) {
                guard();
                mapCompanionProfileError(error);
              }
              guard();
              invalidateRegistry();
              return { effects: [{ kind: 'refresh-collection', collectionId: TEAMMATES_REMOTE_COLLECTION_ID }] };
            });
          }
        }
        if (homeReadError !== undefined) throw homeReadError;
        throw new RemoteResourceRegistryError('NOT_FOUND', 'Buddy unavailable');
      }
      const source = readySource;
      const resource = omitConversationActivity(botRemoteResourceFromSource(source));
      const block = request.client.primitives.includes('markdown')
        ? await projectAutomationBlock(source.id, scope, request.client.locale) : undefined;
      if (version !== revision || !sameScope(scope, readScope()))
        throw new RemoteResourceRegistryError('NOT_FOUND', 'Companion identity changed');
      if (block) resource.blocks = [...resource.blocks ?? [], block];
      const remove = ports.deleteCompanion;
      if (!remove || scope.held || !request.client.primitives.includes('action')) return resource;

      const action = botDeleteAction('delete', request.client.primitives);
      resource.revision += `:${source.actorId}`;
      resource.actions = [action];
      resource.blocks = [...resource.blocks ?? [], {
        id: 'delete', primitive: 'action', fallbackMarkdown: action.label.fallback, data: { actionId: action.id },
      }];
      const assertScope = () => {
        if (!sameScope(scope, readScope())) throwIpcError('PRECONDITION_FAILED', 'Companion owner changed');
      };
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
        const loaded = await localSources({ includePending: Boolean(ports.createCompanion), botId });
        const source = loaded.ready[0] ?? loaded.pending[0];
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
