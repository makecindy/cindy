import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultWecomWSClient,
  createWecomIM,
  pollWecomAppRegistration,
  requestWecomAppRegistration,
  type IMHost,
  type WecomConfigState,
  type WecomIM,
  type WecomIMOptions,
} from '@cindy/im';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import {
  matchesHostIpcOwnerStamp,
  type HostIpcHandlerContext,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { withBotProfileLocks } from '../../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createDomesticProviderCommands } from '../../../../desktop/src/main/im/domesticImOperationsCore.js';
import type { DomesticImScope } from '../../../../desktop/src/main/im/domesticImOwnershipCore.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { imChatMembersAllowed } from '../../../../desktop/src/main/im/shared/chatSettingsStore.js';
import { imChatMemberSettingsBotId } from '../../../../desktop/src/main/im/shared/guestGate.js';
import { clearPersonalChannelChoice, readPersonalChannelChoice } from '../../../../desktop/src/main/im/shared/personalChannelStore.js';
import { createBotImConnectionAdd, type BotImConnectionAddPorts } from '../../../../desktop/src/main/im/shared/botImConnectionAddCore.js';
import {
  connectionViewOf,
  removeConnection,
  type BotImTransportInstance,
  type ConnectionRemovalDeps,
} from '../../../../desktop/src/main/im/shared/botImConnectionCore.js';
import {
  addBotImConnectionRecord,
  listBotImConnections,
  personalFeishuReply,
  readBotImConnection,
  removeBotImConnectionRecord,
  secretKeyPrefixFor,
  updateBotImConnectionRecord,
} from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { createWecomRegistration, type WecomRegistrationPorts } from '../../../../desktop/src/main/im/shared/botImWecomRegistrationCore.js';
import type { ImOrchestrator } from '../../../../desktop/src/main/im/shared/orchestrator.js';
import type { ImOrchestratorConfig } from '../../../../desktop/src/main/im/shared/types.js';
import { wireWecomOrchestrator } from '../../../../desktop/src/main/im/wecom/index.js';
import { createImInboundDrain } from './imInboundDrainCore.js';
import {
  BOT_IM_CONNECTION_CHANGED_EVENT,
  type BotImConnectionListPayload,
  type BotImConnectionRecord,
  type BotImWecomRegistrationBeginResult,
  type BotImWecomRegistrationStatus,
} from '../../../../desktop/src/shared/botImConnection.js';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../../desktop/src/shared/imDefaultSettings.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import { hostOutbound } from '../../outbound.mjs';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { captureImOwnerDatabase } from '../im-personal-sources.js';
import {
  holdImAccountBoundary,
  isRegionalImHandoffActive,
  prepareLocalImActivation,
  registerLocalImHandoffParticipant,
} from './imAccountBoundaryOwners.js';
import {
  redactPushText,
  sanitizeAccountPayload,
  sanitizeRegistrationPayload,
  type RegionalPushFrame,
  type SendToDocument,
} from './imRegionalPush.js';
import '../../../../desktop/src/main/im/transportText.js';

export const REGIONAL_REGISTRATION_CHANNELS = [
  'botImConnection:wecom-registration-begin',
  'botImConnection:wecom-registration-cancel',
  'wechatBot:authorize',
  'wechatBot:cancel-authorization',
  'wechatBot:set-working-directory',
  'wecomBot:disconnect',
  'wecomBot:get-status',
  'wecomBot:reconnect',
  'wecomBot:registration-begin',
  'wecomBot:registration-cancel',
  'wecomBot:set-config',
  'wecomBot:set-lifecycle-announcement',
] as const;

export type RegionalRegistrationChannel = (typeof REGIONAL_REGISTRATION_CHANNELS)[number];

export const REGIONAL_REGISTRATION_PUSH_CHANNELS = [
  'botImConnection:wecom-registration-status',
  'wechatBot:authorization-url',
  'wecomBot:registration-status',
  'wecomBot:status-changed',
] as const;

const WECOM_SECRET_KEYS = ['wecom-bot-id', 'wecom-bot-secret', 'wecom-owner-user-id'] as const;
const WECOM_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: IM_DEFAULT_SETTINGS.permissionMode,
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

type Check = () => void;
type Codec = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt'>;
type LeaseWithDelivery = AdmissionLease & { assertDeliveryCurrent?(): void };
type TelegramRuntime = Pick<Awaited<ReturnType<typeof createHostTelegramRuntime>>, 'captureRegionalResources'>;
type RegionalResources = ReturnType<TelegramRuntime['captureRegionalResources']>;
type OutboundFetch = (input: string, init: RequestInit, beforeDispatch: Check) => Promise<Response>;
type RegistrationKind = 'personal-wecom' | 'team-wecom';

export interface RegionalRegistrationScope {
  readonly registration: DocumentRegistration;
  readonly signal: AbortSignal;
  readonly document: { readonly signal: AbortSignal; assertCurrent(): void };
  assertCurrent(): void;
  assertBeforeCommit(): void;
}

export interface RegionalRegistrationPorts {
  readonly profileDir: string;
  readonly isPackaged?: boolean;
  admission(): LeaseWithDelivery | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  readRealm(): string | null;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  holdGeneration(): number;
  telegram(): TelegramRuntime | null;
  credentials(authorize: Check): Codec | null;
  publish(event: {
    readonly type: 'plugin_push';
    readonly channel: string;
    readonly payload: unknown;
    readonly ownerStamp: HostIpcOwnerStamp;
  }): void;
  sendToDocument?: SendToDocument;
  resolveSendToDocument?(): SendToDocument | undefined;
  canSendToDocument?(registration: DocumentRegistration, channel: string): boolean;
  resolveCanSendToDocument?(): ((registration: DocumentRegistration, channel: string) => boolean) | undefined;
  requireRegionalHandover?(): boolean;
  captureScope(request: HostIpcHandlerContext): RegionalRegistrationScope | null;
  delegateRegional?(
    request: HostIpcHandlerContext,
    channel: RegionalRegistrationChannel,
  ): ((args: readonly unknown[]) => Promise<unknown>) | null;
  subscribeHold?(listener: () => void): () => void;
  subscribeOwnerStop?(listener: () => void): () => void;
  log: { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void; error(msg: string, meta?: unknown): void };
}

export interface RegionalRegistrationOverrides {
  fetch?: OutboundFetch;
  socket?: WecomIMOptions['clientFactory'];
  settleMs?: number;
  onPersonalWecomRuntime?: (runtime: WecomIM) => void;
  onPersonalWecomOrchestrator?: (orchestrator: ImOrchestrator) => void;
  onTeammateWecomRuntime?: (connectionId: string, runtime: WecomIM, orchestrator: ImOrchestrator) => void;
}

interface PhasedWecomHandle {
  readonly session: OwnerSession;
  readonly label: string;
  readonly im: WecomIM;
  readonly orchestrator: ImOrchestrator;
  readonly transportAbort: AbortController;
  activeCredentialIdentity: string | null;
  transportClosed: boolean;
  unregistered: boolean;
  sessionsDrained: boolean;
  closing?: Promise<boolean>;
  close(): Promise<boolean>;
}

interface PersonalWecomLive extends PhasedWecomHandle {
  readonly dispatch: ReturnType<typeof createDomesticProviderCommands>;
  initialized: boolean;
  initializing?: Promise<void>;
  init(): Promise<void>;
}

interface TeammateWecomLive extends PhasedWecomHandle {
  readonly record: BotImConnectionRecord;
  readonly transport: BotImTransportInstance;
  committed: boolean;
}

interface ActiveRegistrationRun {
  readonly kind: RegistrationKind;
  readonly callerDocument: string;
  readonly registration: DocumentRegistration;
  readonly docSignal: AbortSignal;
  readonly assertDocumentCurrent: Check;
  readonly abort: AbortController;
  readonly hold: number;
  runId: number | null;
  phase: 'starting' | 'polling' | 'cancelling' | 'committed' | 'done';
  silentCancel: boolean;
  cancelledEmitted: boolean;
  detachDoc(): void;
  cancelProvider?(): void;
}

interface OwnerSession {
  readonly stamp: Readonly<HostIpcOwnerStamp>;
  readonly realm: 'cn' | 'global';
  readonly ownerKey: string;
  readonly storageKey: string;
  readonly root: string;
  readonly lease: LeaseWithDelivery;
  readonly db: ReturnType<typeof captureImOwnerDatabase>;
  readonly telegram: TelegramRuntime | null;
  readonly hold: number;
  readonly transportLife: AbortController;
  readonly accountEpoch: number;
  readonly teammateWecoms: Map<string, TeammateWecomLive>;
  readonly wecomStatusSubscribers: Map<DocumentRegistration, () => void>;
  readonly backgroundTasks: Set<Promise<unknown>>;
  readonly registrations: Partial<Record<RegistrationKind, ActiveRegistrationRun>>;
  boundary?: ReturnType<typeof holdImAccountBoundary>;
  writesRetired: boolean;
  ownerClosed: boolean;
  queue: Promise<void>;
  draining?: Promise<void>;
  sessionResources?: RegionalResources;
  personalWecom?: PersonalWecomLive;
  teamWecomCore?: ReturnType<typeof createWecomRegistration>;
  assertOwnerDelivery(): void;
  assertSessionWrite(hold?: number): void;
  getSessionResources(): RegionalResources;
  secrets(guard: Check): ReturnType<typeof createOwnerScopedImSecretStore>;
}

function isValid(check: Check): boolean {
  try { check(); return true; } catch { return false; }
}

function unavailable(message = 'Regional IM registration runtime unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function denied(message = 'Original IM document required'): never {
  throwIpcError('PERMISSION_DENIED', message);
}

function assertLeaseDelivery(lease: LeaseWithDelivery): void {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}

function parseOptionalRunId(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid registration cancel payload');
  const runId = (raw as { runId?: unknown }).runId;
  if (runId === undefined) return undefined;
  if (typeof runId !== 'number' || !Number.isSafeInteger(runId)) throwIpcError('INVALID_PARAMS', 'Invalid runId');
  return runId;
}

function mapKnownCode(error: unknown): never {
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : null;
  if (code && ['INVALID_PARAMS', 'INVALID_ARGUMENT', 'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'NOT_FOUND', 'OWNER_CHANGED', 'UNSUPPORTED_CAPABILITY', 'INTERNAL'].includes(code)) {
    throw error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const bracket = /^\[([A-Z_]+)\]\s*(.*)$/.exec(message);
  if (bracket) {
    const [, tag, rest] = bracket;
    const text = redactPushText(rest || message);
    if (tag === 'INVALID_PAYLOAD' || tag === 'INVALID_PARAMS' || tag === 'INVALID_ARGUMENT') throwIpcError('INVALID_PARAMS', text);
    if (tag === 'PERMISSION_DENIED' || tag === 'NOT_FOUND' || tag === 'OWNER_CHANGED' || tag === 'UNSUPPORTED_CAPABILITY') {
      throwIpcError(tag, text);
    }
    throwIpcError('PRECONDITION_FAILED', text);
  }
  throwIpcError('PRECONDITION_FAILED', redactPushText(message || 'Regional IM operation failed'));
}

export function createRegionalRegistrationRuntime(
  ports: RegionalRegistrationPorts,
  overrides: RegionalRegistrationOverrides = {},
) {
  const closeScope = new AsyncLocalStorage<boolean>();
  const registrationBeginScope = new AsyncLocalStorage<ActiveRegistrationRun>();
  const teammateCommitScope = new AsyncLocalStorage<ActiveRegistrationRun>();
  const profileReal = fs.realpathSync.native(ports.profileDir);
  const unconfirmedCloses = new Set<PhasedWecomHandle>();
  const retiringSessions = new Set<OwnerSession>();
  let activeSession: OwnerSession | null = null;
  let accountCounter = 0;
  let disposed = false;
  let transitionGate: Promise<unknown> = Promise.resolve();
  let sessionGate: Promise<void> = Promise.resolve();
  let offRegionalHandoff: (() => void) | undefined;

  function runTransition<T>(run: () => Promise<T>): Promise<T> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    const next = transitionGate.then(run);
    transitionGate = next.catch(() => undefined);
    return next;
  }

  const outboundFetch: OutboundFetch = overrides.fetch
    ?? ((input, init, beforeDispatch) => hostOutbound.outboundFetch(input, { ...init, redirect: 'error' }, beforeDispatch));

  function openSecrets(storageKey: string, guard: Check) {
    const codec = ports.credentials(guard);
    if (!codec) unavailable('Regional IM credential codec unavailable');
    return createOwnerScopedImSecretStore({
      userDataDir: () => ports.profileDir,
      ownerStorageKey: () => { guard(); return storageKey; },
      isAvailable: () => isValid(guard),
      readOnlyRecovery: true,
      encrypt(value) { guard(); const encrypted = codec.encrypt(value); guard(); return encrypted; },
      decrypt(value) { guard(); const decrypted = codec.decrypt(value); guard(); return decrypted; },
    });
  }

  function finishRun(session: OwnerSession, run: ActiveRegistrationRun, silent: boolean): void {
    if (run.phase === 'done') return;
    const prevPhase = run.phase;
    if (silent) run.silentCancel = true;
    run.detachDoc();
    if (prevPhase !== 'committed') {
      run.phase = 'cancelling';
      try { run.cancelProvider?.(); } catch {}
      run.abort.abort();
    }
    run.phase = 'done';
    if (session.registrations[run.kind] === run) delete session.registrations[run.kind];
  }

  function cancelAllRegistrations(session: OwnerSession): void {
    for (const run of Object.values(session.registrations)) {
      if (run) finishRun(session, run, true);
    }
  }

  async function closeWecomHandle(handle: PhasedWecomHandle, onRemoved: () => void, beforeClose?: () => void): Promise<boolean> {
    beforeClose?.();
    if (handle.transportClosed && handle.unregistered && handle.sessionsDrained) {
      onRemoved();
      return true;
    }
    handle.transportAbort.abort();
    if (!handle.transportClosed) {
      try {
        await handle.im.dispose(true);
        handle.transportClosed = true;
        handle.activeCredentialIdentity = null;
      } catch (error) {
        ports.log.warn(`regional ${handle.label} strict dispose failed: ${String(error)}`);
        return false;
      }
    }
    if (!handle.unregistered) {
      try {
        handle.orchestrator.unregister();
        handle.unregistered = true;
      } catch (error) {
        ports.log.warn(`regional ${handle.label} unregister failed: ${String(error)}`);
        return false;
      }
    }
    if (!handle.sessionsDrained) {
      try {
        await handle.orchestrator.disposeAllSessions();
        if (handle.orchestrator.turnRunner?.hasActiveWork()) throw new Error('IM_SESSION_STILL_ACTIVE');
        handle.sessionsDrained = true;
      } catch (error) {
        ports.log.warn(`regional ${handle.label} session drain failed: ${String(error)}`);
        return false;
      }
    }
    onRemoved();
    return true;
  }

  async function retryClose(handle: PhasedWecomHandle): Promise<boolean> {
    if (handle.closing) return handle.closing;
    const work = closeScope.run(true, () => handle.close()).then(
      ok => {
        if (ok) unconfirmedCloses.delete(handle);
        else unconfirmedCloses.add(handle);
        return ok;
      },
      () => { unconfirmedCloses.add(handle); return false; },
    ).finally(() => { handle.closing = undefined; });
    handle.closing = work;
    return work;
  }

  async function retryUnconfirmedForSession(session?: OwnerSession): Promise<boolean> {
    const targets = [...unconfirmedCloses].filter(handle => !session || handle.session === session);
    if (!targets.length) return true;
    return (await Promise.all(targets.map(retryClose))).every(Boolean);
  }

  function assertNoUnconfirmedCloses(session?: OwnerSession): void {
    for (const handle of unconfirmedCloses) {
      if (!session || handle.session === session) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
  }

  function liveHandlesOf(session: OwnerSession): PhasedWecomHandle[] {
    return [...(session.personalWecom ? [session.personalWecom] : []), ...session.teammateWecoms.values()];
  }

  function detachWecomStatusSubscriber(session: OwnerSession, registration: DocumentRegistration): void {
    const detach = session.wecomStatusSubscribers.get(registration);
    if (!detach) return;
    session.wecomStatusSubscribers.delete(registration);
    detach();
  }

  function clearWecomStatusSubscribers(session: OwnerSession): void {
    for (const registration of [...session.wecomStatusSubscribers.keys()]) {
      detachWecomStatusSubscriber(session, registration);
    }
  }

  function subscribeWecomStatus(session: OwnerSession, registration: DocumentRegistration): void {
    if (activeSession !== session || session.writesRetired || registration.signal.aborted) return;
    if (!matchesHostIpcOwnerStamp(registration.owner, session.stamp)) return;
    if (session.wecomStatusSubscribers.has(registration)) return;
    const onAbort = () => detachWecomStatusSubscriber(session, registration);
    registration.signal.addEventListener('abort', onAbort, { once: true });
    session.wecomStatusSubscribers.set(registration, () => registration.signal.removeEventListener('abort', onAbort));
  }

  function drainSession(session: OwnerSession, closeOwner: boolean): Promise<void> {
    session.writesRetired = true;
    if (closeOwner) session.ownerClosed = true;
    cancelAllRegistrations(session);
    clearWecomStatusSubscribers(session);
    session.transportLife.abort();
    if (session.draining) return session.draining;
    const work = (async () => {
      retiringSessions.add(session);
      await session.queue.catch(() => undefined);
      if (session.backgroundTasks.size) await Promise.allSettled([...session.backgroundTasks]);
      const handles = new Set<PhasedWecomHandle>([
        ...liveHandlesOf(session),
        ...[...unconfirmedCloses].filter(h => h.session === session),
      ]);
      if ((await Promise.all([...handles].map(retryClose))).some(ok => !ok)) {
        throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      }
      if (session.boundary) {
        session.boundary.release();
        session.boundary = undefined;
      }
    })().finally(() => {
      retiringSessions.delete(session);
      session.draining = undefined;
    });
    session.draining = work;
    return work;
  }

  async function waitForRetiringSessions(): Promise<void> {
    while (retiringSessions.size > 0) {
      const pending = [...retiringSessions].map(s => s.draining).filter((p): p is Promise<void> => Boolean(p));
      if (!pending.length) break;
      await Promise.allSettled(pending);
    }
  }

  function triggerBackgroundDrain(closeOwner: boolean): void {
    const current = activeSession;
    if (!current) return;
    if (closeOwner) activeSession = null;
    void drainSession(current, closeOwner).catch(error => {
      ports.log.warn(`regional registration drain unconfirmed: ${String(error)}`);
    });
  }

  const unsubHold = ports.subscribeHold?.(() => triggerBackgroundDrain(false));
  const unsubOwner = ports.subscribeOwnerStop?.(() => triggerBackgroundDrain(true));
  offRegionalHandoff = registerLocalImHandoffParticipant(profileReal, {
    id: 'regional-registration',
    retire: target => runTransition(async () => {
      if (activeSession && activeSession.stamp.dataOwnerId === target.dataOwnerId) {
        const current = activeSession;
        activeSession = null;
        try { await drainSession(current, true); } catch {}
      }
      await waitForRetiringSessions();
      if (!(await retryUnconfirmedForSession())) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      if (disposed && unconfirmedCloses.size === 0) {
        offRegionalHandoff?.();
        offRegionalHandoff = undefined;
      }
    }),
  });

  function publishEvent(session: OwnerSession, channel: string, payload: unknown, guard: Check): boolean {
    if (!isValid(guard)) return false;
    ports.publish({ type: 'plugin_push', channel, payload, ownerStamp: { ...session.stamp } });
    return true;
  }

  function resolveSendToDocument(): SendToDocument | undefined {
    return ports.sendToDocument ?? ports.resolveSendToDocument?.();
  }

  function canDeliverToDocument(registration: DocumentRegistration, channel: string): boolean {
    if (registration.signal.aborted) return false;
    const canSend = ports.canSendToDocument ?? ports.resolveCanSendToDocument?.();
    if (canSend) return canSend(registration, channel) === true;
    return Boolean(resolveSendToDocument());
  }

  function assertOriginatingDelivery(registration: DocumentRegistration, channel: string): void {
    if (!canDeliverToDocument(registration, channel)) {
      unavailable('Originating-window regional delivery unavailable');
    }
  }

  function sendDocumentPush(
    session: OwnerSession,
    registration: DocumentRegistration,
    channel: string,
    payload: Record<string, unknown>,
    guard: Check,
  ): boolean {
    const send = resolveSendToDocument();
    if (!send || registration.signal.aborted) return false;
    if (!matchesHostIpcOwnerStamp(registration.owner, session.stamp)) return false;
    if (!isValid(guard)) return false;
    const frame: RegionalPushFrame = {
      type: 'plugin_push',
      channel,
      payload,
      document: registration.document,
      ownerStamp: {
        dataOwnerId: registration.owner.dataOwnerId,
        ownerGeneration: registration.owner.ownerGeneration,
      },
    };
    try {
      return send(registration, frame) === true;
    } catch {
      return false;
    }
  }

  function publishWecomStatus(session: OwnerSession, payload: Record<string, unknown>, guard: Check): number {
    let delivered = 0;
    for (const registration of [...session.wecomStatusSubscribers.keys()]) {
      if (registration.signal.aborted || !matchesHostIpcOwnerStamp(registration.owner, session.stamp)) {
        detachWecomStatusSubscriber(session, registration);
        continue;
      }
      if (sendDocumentPush(session, registration, 'wecomBot:status-changed', payload, guard)) {
        delivered += 1;
      } else if (registration.signal.aborted) {
        detachWecomStatusSubscriber(session, registration);
      }
    }
    return delivered;
  }

  function readActiveRealm(): 'cn' | 'global' {
    const realm = ports.readRealm();
    if (realm !== 'cn' && realm !== 'global') unavailable('Regional IM account realm unavailable');
    return realm;
  }

  function assertProfileAndOwner(stamp: Readonly<HostIpcOwnerStamp>, realm: 'cn' | 'global', root: string, ownerKey: string, db: OwnerSession['db']): void {
    if (disposed || isAppSessionBoundaryPending() || ports.isOwnerBoundaryPending()) {
      unavailable('Regional IM owner boundary pending');
    }
    if (ports.readRealm() !== realm) {
      throwIpcError('OWNER_CHANGED', 'Regional IM realm changed');
    }
    if (fs.realpathSync.native(getUserDataDir()) !== profileReal || fs.realpathSync.native(ports.profileDir) !== profileReal) {
      unavailable('Regional IM profile changed');
    }
    const currentStamp = ports.readOwnerStamp();
    if (!currentStamp || !matchesHostIpcOwnerStamp(currentStamp, stamp)
      || !matchesHostIpcOwnerStamp(getActiveDataOwnerPushStamp(), stamp)
      || activeOwnerScopeKey() !== ownerKey
      || ownerScopedUserDataPath() !== root) {
      throwIpcError('OWNER_CHANGED', 'Regional IM owner changed');
    }
    db.assertOwner();
  }

  function createOwnerSession(requireWrite: boolean): OwnerSession {
    const stamp = ports.readOwnerStamp();
    if (!stamp?.dataOwnerId || isAppSessionBoundaryPending() || ports.isOwnerBoundaryPending()) {
      unavailable('Regional IM account unavailable');
    }
    const realm = readActiveRealm();
    const lease = ports.admission();
    if (!lease || lease.profile !== profileReal) unavailable('Regional IM admission unavailable');
    if (requireWrite) { lease.assertCurrent(); ports.assertWritable(); }
    else assertLeaseDelivery(lease);
    const ownerKey = activeOwnerScopeKey();
    if (!ownerKey) unavailable('Regional IM account scope unavailable');
    const db = captureImOwnerDatabase();
    const root = ownerScopedPath(profileReal, stamp.dataOwnerId);
    if (ownerScopedUserDataPath() !== root) unavailable('Regional IM owner root mismatch');
    const storageKey = dataOwnerStorageKey(stamp.dataOwnerId);
    const frozenStamp: Readonly<HostIpcOwnerStamp> = Object.freeze({ ...stamp });
    const hold = ports.holdGeneration();
    const transportLife = new AbortController();
    const accountEpoch = ++accountCounter;
    const telegram = ports.telegram();

    const session: OwnerSession = {
      stamp: frozenStamp, realm, ownerKey, storageKey, root, lease, db, telegram, hold, transportLife, accountEpoch,
      teammateWecoms: new Map(), wecomStatusSubscribers: new Map(), backgroundTasks: new Set(), registrations: {},
      writesRetired: false, ownerClosed: false, queue: Promise.resolve(),
      assertOwnerDelivery() {
        if (session.ownerClosed || ports.admission() !== lease || lease.profile !== profileReal) {
          unavailable('Regional IM admission changed');
        }
        assertLeaseDelivery(lease);
        assertProfileAndOwner(frozenStamp, realm, root, ownerKey, db);
      },
      assertSessionWrite(expectedHold = hold) {
        session.assertOwnerDelivery();
        if (session.writesRetired || transportLife.signal.aborted) unavailable('Regional IM writer retired');
        if (ports.holdGeneration() !== expectedHold) unavailable('Regional IM hold changed');
        lease.assertCurrent();
        ports.assertWritable();
        session.boundary?.assertCurrent();
        assertNoUnconfirmedCloses(session);
      },
      getSessionResources() {
        session.assertSessionWrite();
        if (!session.sessionResources) {
          if (!telegram) unavailable('Personal IM runtime unavailable');
          session.sessionResources = telegram.captureRegionalResources(() => session.assertSessionWrite());
        }
        return session.sessionResources;
      },
      secrets: guard => openSecrets(storageKey, guard),
    };
    session.assertOwnerDelivery();
    if (requireWrite) session.boundary = holdImAccountBoundary(profileReal, frozenStamp, transportLife.signal);
    return session;
  }

  function ensureSession(requireWrite: boolean): Promise<OwnerSession> {
    const next = sessionGate.then(() => ensureSessionNow(requireWrite));
    sessionGate = next.then(() => undefined, () => undefined);
    return next;
  }

  async function ensureSessionNow(requireWrite: boolean): Promise<OwnerSession> {
    if (disposed) unavailable('Regional IM runtime disposed');
    const stamp = ports.readOwnerStamp();
    if (!stamp?.dataOwnerId || isAppSessionBoundaryPending() || ports.isOwnerBoundaryPending()) {
      unavailable('Regional IM account unavailable');
    }
    const lease = ports.admission();
    if (!lease || lease.profile !== profileReal) unavailable('Regional IM admission unavailable');
    if (requireWrite) {
      await prepareLocalImActivation(profileReal, stamp);
      if (isRegionalImHandoffActive(profileReal, ports.readOwnerStamp())) unavailable('IM_REGIONAL_HANDOVER_ACTIVE');
    }
    const currentHold = ports.holdGeneration();
    const currentRealm = readActiveRealm();
    const regionalActive = isRegionalImHandoffActive(profileReal, stamp);
    const writableNow = !regionalActive && isValid(() => lease.assertCurrent()) && isValid(ports.assertWritable);

    if (activeSession) {
      const sameOwner = matchesHostIpcOwnerStamp(activeSession.stamp, stamp)
        && activeSession.realm === currentRealm
        && activeSession.lease === lease
        && activeSession.ownerKey === activeOwnerScopeKey()
        && !activeSession.ownerClosed;
      const sameHold = activeSession.hold === currentHold && !activeSession.writesRetired && !activeSession.transportLife.signal.aborted;
      if (sameOwner && activeSession.telegram === ports.telegram() && (sameHold || (!requireWrite && !writableNow))) {
        if (requireWrite) {
          if (!(await retryUnconfirmedForSession())) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
          activeSession.assertSessionWrite();
        } else {
          activeSession.assertOwnerDelivery();
        }
        return activeSession;
      }
      if (!sameOwner || requireWrite || writableNow) {
        const previous = activeSession;
        if (!sameOwner) activeSession = null;
        try { await drainSession(previous, !sameOwner); }
        catch { unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED'); }
        if (activeSession === previous) activeSession = null;
      } else {
        activeSession.assertOwnerDelivery();
        return activeSession;
      }
    }

    if (retiringSessions.size > 0 && (requireWrite || writableNow)) {
      await waitForRetiringSessions();
    }
    if (requireWrite && !(await retryUnconfirmedForSession())) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    const canActivate = requireWrite || (writableNow && (await retryUnconfirmedForSession()));
    if (disposed) unavailable('Regional IM runtime disposed');
    if (canActivate && isRegionalImHandoffActive(profileReal, ports.readOwnerStamp())) unavailable('IM_REGIONAL_HANDOVER_ACTIVE');
    if (canActivate && activeSession) unavailable('Regional IM session changed');
    const created = createOwnerSession(canActivate);
    if (canActivate) activeSession = created;
    return created;
  }

  function enqueue<T>(session: OwnerSession, run: () => Promise<T>): Promise<T> {
    if (closeScope.getStore()) unavailable('IM_TRANSPORT_CLOSE_REENTRANT');
    const next = session.queue.then(run);
    session.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  function trackBackground<T>(session: OwnerSession, promise: Promise<T>): Promise<T> {
    session.backgroundTasks.add(promise);
    const done = () => { session.backgroundTasks.delete(promise); };
    void promise.then(done, done);
    return promise;
  }

  function isTeammateWecomIdentityInUse(session: OwnerSession, botId: string, guard: Check, excludeId?: string): boolean {
    guard();
    const { secrets } = session.secrets(guard);
    return listBotImConnections().some(row => row.channel === 'wecom' && row.id !== excludeId
      && secrets.read(secretKeyPrefixFor(row.id) + 'wecom-bot-id')?.trim() === botId);
  }

  function isPersonalWecomIdentityInUse(session: OwnerSession, botId: string, guard: Check): boolean {
    guard();
    return session.secrets(guard).secrets.read('wecom-bot-id')?.trim() === botId;
  }

  function wrapWecomWorkingDir(orchestrator: ImOrchestrator, session: OwnerSession, check: Check): void {
    const sessions = orchestrator.adapter.sessions;
    sessions.ensureWorkingDir = (botId: string) => {
      check();
      const safe = Buffer.from(botId, 'utf8').toString('base64url').slice(0, 96);
      const dir = path.join(session.root, 'im-working-dir', `wecom-${safe}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
  }

  function buildWecomImHost(
    session: OwnerSession,
    tokenValue: unknown,
    check: Check,
    fetchJson: (url: string, init?: RequestInit) => Promise<Response>,
    broadcast: IMHost['ipc']['broadcast'],
  ): IMHost {
    const active = () => isValid(check);
    const { secrets } = session.secrets(check);
    const resources = session.telegram ? session.getSessionResources() : null;
    return {
      accountScope: {
        capture: () => active() ? tokenValue : null,
        isCurrent: token => token === tokenValue && active(),
        async run(token, op) {
          if (token !== tokenValue) throwIpcError('OWNER_CHANGED', 'Regional WeCom scope changed');
          check();
          return op();
        },
      },
      secrets: {
        isAvailable: active,
        read(name) { check(); return secrets.read(name); },
        write(name, value) { check(); return secrets.write(name, value); },
        remove(name) {
          check();
          if (!secrets.removeConfirmed?.(name)) throw new Error('[IO_ERROR] WeCom credential removal failed');
        },
      },
      paths: {
        feishuMediaDir: path.join(session.root, 'feishu-media'),
        wecomMediaDir: path.join(session.root, 'wecom-media'),
      },
      media: resources?.media(check),
      files: resources?.files(check),
      ipc: {
        throwIpcError,
        handle() { throw new Error('Direct WeCom IPC registration unavailable'); },
        broadcast,
      },
      httpGetJson: async url => { const r = await fetchJson(url); return { status: r.status, body: await r.json() }; },
      httpPostForm: async (url, body) => { const r = await fetchJson(url, { method: 'POST', body }); return { status: r.status, body: await r.json() }; },
    };
  }

  function handleRegistrationStatus(
    session: OwnerSession,
    kind: RegistrationKind,
    channel: string,
    clean: Record<string, unknown> | null,
  ): void {
    if (!clean) return;
    const run = session.registrations[kind];
    if (!run || run.phase === 'done') return;
    if (run.runId !== null && clean.runId !== undefined && clean.runId !== run.runId) return;
    const status = clean.status as string;
    if (status === 'cancelled') {
      if (run.silentCancel || run.cancelledEmitted) return;
      run.cancelledEmitted = true;
      sendDocumentPush(session, run.registration, channel, clean, () => { session.assertOwnerDelivery(); run.assertDocumentCurrent(); });
      return;
    }
    if (status === 'success') {
      if (run.abort.signal.aborted || run.silentCancel) return;
      run.phase = 'committed';
      run.detachDoc();
      sendDocumentPush(session, run.registration, channel, clean, () => {
        session.assertOwnerDelivery();
        if (run.docSignal.aborted || run.registration.signal.aborted) unavailable('Registration document closed');
      });
      run.phase = 'done';
      if (session.registrations[kind] === run) delete session.registrations[kind];
      return;
    }
    const guard = () => {
      session.assertSessionWrite(run.hold);
      if (run.abort.signal.aborted || run.silentCancel) unavailable('Registration cancelled');
      run.assertDocumentCurrent();
    };
    sendDocumentPush(session, run.registration, channel, clean, guard);
    if (status === 'expired' || status === 'error') finishRun(session, run, true);
  }

  function createPersonalWecom(session: OwnerSession): PersonalWecomLive {
    if (session.personalWecom) return session.personalWecom;
    session.assertSessionWrite();
    const check = () => session.assertSessionWrite();
    const transportAbort = new AbortController();
    const transportSignal = AbortSignal.any([session.transportLife.signal, transportAbort.signal]);
    const fetchJson = (url: string, init?: RequestInit) => {
      const reg = session.registrations['personal-wecom'];
      const activeReg = reg && reg.phase !== 'committed' && reg.phase !== 'done' ? reg : undefined;
      const regGuard = () => {
        check();
        if (activeReg) { activeReg.abort.signal.throwIfAborted(); activeReg.assertDocumentCurrent(); }
      };
      regGuard();
      const signals = [transportSignal, ...(activeReg ? [activeReg.abort.signal] : []), ...(init?.signal ? [init.signal] : [])];
      return outboundFetch(url, { ...init, signal: AbortSignal.any(signals), redirect: 'error' }, regGuard);
    };
    const imHost = buildWecomImHost(session, session.accountEpoch, check, fetchJson, (channel, payload) => {
      if (channel === 'wecomBot:status-changed') {
        const clean = sanitizeAccountPayload(channel, payload);
        if (clean) publishWecomStatus(session, clean, check);
        return;
      }
      if (channel === 'wecomBot:registration-status') {
        handleRegistrationStatus(session, 'personal-wecom', channel, sanitizeRegistrationPayload(payload));
      }
    });

    let createdIm!: WecomIM;
    let liveRef!: PersonalWecomLive;
    const inbound = createImInboundDrain(() => { transportSignal.throwIfAborted(); check(); });
    const dispatch = createDomesticProviderCommands('wecom', imHost, hostWithIpc => {
      createdIm = inbound.adoptIm(createWecomIM(hostWithIpc, {
        clientFactory: overrides.socket ?? createDefaultWecomWSClient,
        shouldAnnounceLifecycle: () => ports.isPackaged === true || process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1',
        admitMember(chatId) {
          check();
          const botId = imChatMemberSettingsBotId('wecom', createdIm.getConfigState().botId ?? '', session.root);
          return imChatMembersAllowed('wecom', botId, chatId, session.root);
        },
        serializeRegistrationCommit: commit => trackBackground(session, enqueue(session, commit)),
        captureOwnership() {
          const beginRun = registrationBeginScope.getStore();
          if (beginRun?.phase === 'starting') {
            const assertReg = () => {
              check();
              if (beginRun.phase === 'done' || beginRun.abort.signal.aborted) throw new Error('WECOM_REGISTRATION_CANCELLED');
              beginRun.assertDocumentCurrent();
            };
            assertReg();
            return { signal: AbortSignal.any([transportSignal, beginRun.abort.signal]), assertCurrent: assertReg };
          }
          check();
          return {
            signal: transportSignal,
            assertCurrent() { transportSignal.throwIfAborted(); check(); },
            reserveCredential(identity) {
              transportSignal.throwIfAborted();
              check();
              if (identity !== null && isTeammateWecomIdentityInUse(session, identity, check)) {
                throwIpcError('PRECONDITION_FAILED', 'APP_IN_USE: this WeCom bot is already connected on this computer');
              }
              return () => { transportSignal.throwIfAborted(); check(); liveRef.activeCredentialIdentity = identity; };
            },
          };
        },
      }));
      return createdIm;
    });

    const orchestrator = inbound.adoptOrchestrator(wireWecomOrchestrator(createdIm, WECOM_CONFIG, {
      companionBotId: () => { check(); return readPersonalChannelChoice('wecom', session.root).companionBotId; },
    }));
    wrapWecomWorkingDir(orchestrator, session, check);
    overrides.onPersonalWecomRuntime?.(createdIm);
    overrides.onPersonalWecomOrchestrator?.(orchestrator);

    const live: PersonalWecomLive = {
      session, label: 'personal-wecom', im: createdIm, dispatch, orchestrator, transportAbort,
      activeCredentialIdentity: null, initialized: false, transportClosed: false, unregistered: false, sessionsDrained: false,
      async init() {
        await createdIm.init(false);
        live.activeCredentialIdentity = createdIm.getConfigState().botId;
      },
      close: () => closeWecomHandle(live, () => { if (session.personalWecom === live) session.personalWecom = undefined; }),
    };
    liveRef = live;
    session.personalWecom = live;
    return live;
  }

  async function ensurePersonalWecomInitialized(session: OwnerSession): Promise<PersonalWecomLive> {
    if (isRegionalImHandoffActive(profileReal, session.stamp)) unavailable('IM_REGIONAL_HANDOVER_ACTIVE');
    const live = createPersonalWecom(session);
    if (live.initialized) return live;
    live.initializing ??= live.init().then(
      () => { live.initialized = true; },
      error => { live.initializing = undefined; throw error; },
    );
    await live.initializing;
    return live;
  }

  function readPersistedWecomStatus(session: OwnerSession): WecomConfigState {
    const { secrets } = session.secrets(() => session.assertOwnerDelivery());
    const rawPref = secrets.read('wecom-lifecycle-announcement')?.trim();
    return {
      status: { kind: 'idle' },
      botId: secrets.read('wecom-bot-id')?.trim() || null,
      ownerUserId: secrets.read('wecom-owner-user-id')?.trim() || null,
      lifecycleAnnouncement: rawPref === '0' || rawPref === 'false' ? false : true,
    };
  }

  function createTeammateWecomInstance(session: OwnerSession, record: BotImConnectionRecord): TeammateWecomLive {
    session.assertSessionWrite();
    const transportAbort = new AbortController();
    const transportSignal = AbortSignal.any([session.transportLife.signal, transportAbort.signal]);
    const commitRun = teammateCommitScope.getStore();
    let entryRef: TeammateWecomLive | undefined;
    const assertRetainedWrite = () => {
      session.assertSessionWrite(session.hold);
      transportSignal.throwIfAborted();
      if (entryRef && (entryRef.transportClosed || session.teammateWecoms.get(record.id) !== entryRef)) {
        unavailable('Teammate WeCom transport retired');
      }
    };
    const imHost = buildWecomImHost(
      session,
      record.id,
      assertRetainedWrite,
      (url, init) => outboundFetch(url, { ...init, signal: transportSignal, redirect: 'error' }, assertRetainedWrite),
      () => { throw new Error('Teammate IPC is disabled'); },
    );
    const inbound = createImInboundDrain(assertRetainedWrite);
    const im = inbound.adoptIm(createWecomIM(imHost, {
      secretKeyPrefix: secretKeyPrefixFor(record.id),
      ipc: false,
      clientFactory: overrides.socket ?? createDefaultWecomWSClient,
      shouldAnnounceLifecycle: () => false,
      captureOwnership() {
        assertRetainedWrite();
        return {
          signal: transportSignal,
          assertCurrent: assertRetainedWrite,
          reserveCredential(identity) {
            assertRetainedWrite();
            if (identity !== null && (isPersonalWecomIdentityInUse(session, identity, assertRetainedWrite)
              || isTeammateWecomIdentityInUse(session, identity, assertRetainedWrite, record.id))) {
              throwIpcError('PRECONDITION_FAILED', 'APP_IN_USE: this WeCom bot is already connected on this computer');
            }
            return () => { assertRetainedWrite(); if (entryRef) entryRef.activeCredentialIdentity = identity; };
          },
        };
      },
    }));
    const orchestrator = inbound.adoptOrchestrator(wireWecomOrchestrator(im, WECOM_CONFIG, {
      instanceKey: `bot-im:${record.id}`,
      companionBotId: record.botId,
    }));
    wrapWecomWorkingDir(orchestrator, session, assertRetainedWrite);

    const onPreCommitAbort = () => { if (!entryRef?.committed) transportAbort.abort(); };
    if (commitRun) {
      if (commitRun.abort.signal.aborted) transportAbort.abort();
      else commitRun.abort.signal.addEventListener('abort', onPreCommitAbort, { once: true });
    }
    const entry: TeammateWecomLive = {
      session, label: `teammate-wecom:${record.id}`, record, im, orchestrator,
      transport: { kind: 'wecom', im, orchestrator }, transportAbort,
      activeCredentialIdentity: null, committed: false, transportClosed: false, unregistered: false, sessionsDrained: false,
      close: () => closeWecomHandle(
        entry,
        () => { if (session.teammateWecoms.get(record.id) === entry) session.teammateWecoms.delete(record.id); },
        () => commitRun?.abort.signal.removeEventListener('abort', onPreCommitAbort),
      ),
    };
    entryRef = entry;
    session.teammateWecoms.set(record.id, entry);
    overrides.onTeammateWecomRuntime?.(record.id, im, orchestrator);
    return entry;
  }

  function ensureTeamWecomCore(session: OwnerSession): ReturnType<typeof createWecomRegistration> {
    if (isRegionalImHandoffActive(profileReal, session.stamp)) unavailable('IM_REGIONAL_HANDOVER_ACTIVE');
    if (session.teamWecomCore) return session.teamWecomCore;
    const assertDelivery = () => session.assertOwnerDelivery();
    const assertWrite = () => session.assertSessionWrite(session.hold);
    const listPayload = (guard: Check): BotImConnectionListPayload => {
      guard();
      const reply = personalFeishuReply();
      return {
        connections: listBotImConnections().map(record => connectionViewOf(record, session.teammateWecoms.get(record.id)?.transport)),
        ...(reply ? { personalFeishuReply: reply } : {}),
      };
    };
    const broadcastChanged = (guard: Check) => {
      if (!isValid(guard)) return;
      try { publishEvent(session, BOT_IM_CONNECTION_CHANGED_EVENT, listPayload(guard), guard); } catch {}
    };
    const purgeSecrets: ConnectionRemovalDeps['purgeSecrets'] = record => {
      const { secrets } = session.secrets(assertWrite);
      for (const key of WECOM_SECRET_KEYS) {
        assertWrite();
        if (!secrets.removeConfirmed?.(secretKeyPrefixFor(record.id) + key)) {
          throw new Error('[IO_ERROR] Teammate WeCom credential purge failed');
        }
      }
    };
    const releaseEntry = async (id: string): Promise<void> => {
      const entry = session.teammateWecoms.get(id);
      if (entry && !(await retryClose(entry))) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    };
    const addPorts: BotImConnectionAddPorts = {
      assertWritable: () => assertWrite(),
      readBotStatus: botId => { assertWrite(); return session.db.readBotStatus(botId); },
      identityInUse(channel, value, ignoreSettings) {
        assertWrite();
        return channel === 'wecom'
          && ((!ignoreSettings && isPersonalWecomIdentityInUse(session, value, assertWrite))
            || isTeammateWecomIdentityInUse(session, value, assertWrite));
      },
      addRecord: input => addBotImConnectionRecord(input, { assertWritable: assertWrite }),
      updateRecord: (id, patch) => updateBotImConnectionRecord(id, patch, assertWrite),
      removeRecord: id => removeBotImConnectionRecord(id, assertWrite),
      readRecord: id => { assertDelivery(); return readBotImConnection(id); },
      live: id => { assertDelivery(); return session.teammateWecoms.get(id)?.transport; },
      instantiate: record => { assertWrite(); return createTeammateWecomInstance(session, record).transport; },
      release: releaseEntry,
      purgeSecrets,
      readSecret: key => { assertWrite(); return session.secrets(assertWrite).secrets.read(key); },
      secretKeyPrefix: secretKeyPrefixFor,
      listKnownGroups: () => Promise.resolve([]),
      withBotLock: (botId, run) => withBotProfileLocks([botId], run),
      instantiateMissing: false,
      broadcast: () => broadcastChanged(assertDelivery),
      listPayload: () => listPayload(assertDelivery),
      ...(overrides.settleMs !== undefined ? { settleMs: overrides.settleMs } : {}),
    };
    const removalDeps: ConnectionRemovalDeps = {
      log: ports.log,
      listPayload: () => listPayload(assertDelivery),
      read: id => { assertDelivery(); return readBotImConnection(id); },
      assertCurrent: assertWrite,
      assertWritable: () => assertWrite(),
      assertCommittedOwner: assertDelivery,
      directDeliveryDirectory: () => '',
      clearDirectDeliveries: () => undefined,
      purgeSecrets,
      broadcastChanged: () => broadcastChanged(assertDelivery),
      live: id => {
        const entry = session.teammateWecoms.get(id);
        return entry ? { transport: entry.transport, release: () => releaseEntry(id) } : undefined;
      },
      archiveLanes: async routeKeyPrefix => {
        assertWrite();
        const result = await session.db.client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes', {
          routeKey: null, routeKeyPrefix, now: Date.now(),
        }, undefined, assertWrite);
        assertDelivery();
        return result.archivedSessionIds;
      },
      removeRecord: async id => {
        const result = await removeBotImConnectionRecord(id, assertWrite);
        assertDelivery();
        if (!result) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
        return result;
      },
    };
    const addCore = createBotImConnectionAdd(addPorts);
    const activeRun = () => session.registrations['team-wecom'];
    const runGuard = (): Check => {
      const run = activeRun();
      return () => {
        assertWrite();
        if (!run || run.phase === 'done' || run.abort.signal.aborted) throw new Error('CANCELLED');
        run.assertDocumentCurrent();
      };
    };
    const getJson = async (url: string) => {
      const run = activeRun();
      const guard = runGuard();
      guard();
      const signal = run ? AbortSignal.any([session.transportLife.signal, run.abort.signal]) : session.transportLife.signal;
      const response = await outboundFetch(url, { signal, redirect: 'error' }, guard);
      const body: unknown = await response.json();
      guard();
      return { status: response.status, body };
    };
    const regPorts: WecomRegistrationPorts = {
      log: ports.log,
      readBotStatus: botId => { runGuard()(); return session.db.readBotStatus(botId); },
      ownerKey: () => {
        const run = activeRun();
        if (!run || run.phase === 'done' || run.abort.signal.aborted || !isValid(assertWrite) || !isValid(run.assertDocumentCurrent)) return null;
        return `${session.ownerKey}\u0000${session.hold}\u0000${run.callerDocument}`;
      },
      isOwnerBoundaryPending: () => {
        const run = activeRun();
        return !run || run.phase === 'done' || run.abort.signal.aborted || !isValid(assertWrite) || !isValid(run.assertDocumentCurrent);
      },
      isCommittedOwner: () => {
        const run = activeRun();
        return Boolean(run && !run.silentCancel && isValid(assertDelivery) && !run.docSignal.aborted);
      },
      assertWritable: () => runGuard()(),
      request: () => requestWecomAppRegistration(getJson),
      poll: scode => pollWecomAppRegistration(getJson, scode),
      addConnection: (input, options) => {
        const run = activeRun();
        if (!run || run.phase === 'done' || run.abort.signal.aborted) return Promise.reject(new Error('CANCELLED'));
        return trackBackground(session, enqueue(session, async () => {
          const preCommitGuard = () => {
            assertWrite();
            if (run.abort.signal.aborted || run.phase === 'done') throw new Error('CANCELLED');
            run.assertDocumentCurrent();
            if (!options.shouldProceed()) throw new Error('CANCELLED');
          };
          preCommitGuard();
          const result = await teammateCommitScope.run(run, () => addCore.add(input, {
            shouldProceed: () => isValid(preCommitGuard),
            assertCurrent: preCommitGuard,
            canRollback: () => isValid(assertWrite),
            assertCommittedOwner: assertDelivery,
          }));
          const created = session.teammateWecoms.get(result.connection.id);
          if (created) created.committed = true;
          return result;
        }));
      },
      removeConnection: id => trackBackground(session, enqueue(session, () => removeConnection(removalDeps, id))),
      onStatus(_owner, status: BotImWecomRegistrationStatus) {
        handleRegistrationStatus(session, 'team-wecom', 'botImConnection:wecom-registration-status', sanitizeRegistrationPayload(status));
      },
    };
    session.teamWecomCore = createWecomRegistration(regPorts);
    return session.teamWecomCore;
  }

  function makeWecomScope(session: OwnerSession, signal: AbortSignal, assertCurrent: Check, assertDelivery?: Check): DomesticImScope {
    const scope: DomesticImScope = {
      owner: session.stamp.dataOwnerId!, platform: 'wecom', bot: 'personal',
      profileHoldGeneration: session.hold, signal, assertCurrent,
      ...(assertDelivery ? { assertDelivery } : {}),
      forBot: () => scope,
    };
    return scope;
  }

  async function withPreCommitAbort<T>(
    scope: RegionalRegistrationScope,
    run: (preCommitSignal: AbortSignal, markCommitted: () => void, isCommitted: () => boolean) => Promise<T>,
  ): Promise<T> {
    const preCommitAbort = new AbortController();
    let committed = false;
    const onReqAbort = () => { if (!committed) preCommitAbort.abort(scope.signal.reason); };
    if (scope.signal.aborted) preCommitAbort.abort(scope.signal.reason);
    else scope.signal.addEventListener('abort', onReqAbort, { once: true });
    try {
      return await run(
        preCommitAbort.signal,
        () => { committed = true; scope.signal.removeEventListener('abort', onReqAbort); },
        () => committed,
      );
    } catch (error) {
      if (!committed) preCommitAbort.abort(error);
      throw error;
    } finally {
      scope.signal.removeEventListener('abort', onReqAbort);
    }
  }

  async function beginRegistrationRun<T extends { ok?: unknown; runId?: unknown }>(
    session: OwnerSession,
    kind: RegistrationKind,
    callerDocument: string,
    scope: RegionalRegistrationScope,
    delivery: Check,
    cancelProvider: (run: ActiveRegistrationRun) => void,
    start: (run: ActiveRegistrationRun) => Promise<T>,
  ): Promise<T> {
    const prior = session.registrations[kind];
    if (prior) finishRun(session, prior, true);
    const registration = scope.registration;
    if (registration.document !== callerDocument || !matchesHostIpcOwnerStamp(registration.owner, session.stamp)) {
      denied('Original IM document required');
    }
    const abort = new AbortController();
    const docSignal = AbortSignal.any([scope.document.signal, registration.signal]);
    const run: ActiveRegistrationRun = {
      kind, callerDocument, registration, docSignal,
      assertDocumentCurrent: () => {
        if (registration.signal.aborted) unavailable('Registration document closed');
        scope.document.assertCurrent();
      },
      abort, hold: session.hold, runId: null, phase: 'starting',
      silentCancel: false, cancelledEmitted: false,
      detachDoc: () => docSignal.removeEventListener('abort', onDocAbort),
      cancelProvider: () => cancelProvider(run),
    };
    const onDocAbort = () => { if (run.phase !== 'committed' && run.phase !== 'done') finishRun(session, run, true); };
    if (docSignal.aborted) onDocAbort();
    else docSignal.addEventListener('abort', onDocAbort, { once: true });
    session.registrations[kind] = run;

    const onReqAbort = () => { if (run.phase === 'starting') finishRun(session, run, true); };
    if (scope.signal.aborted) onReqAbort();
    else scope.signal.addEventListener('abort', onReqAbort, { once: true });
    try {
      const result = await start(run);
      if (result?.ok !== true || !Number.isSafeInteger(result.runId)) {
        finishRun(session, run, true);
        delivery();
        return result;
      }
      run.runId = result.runId as number;
      run.phase = 'polling';
      scope.signal.removeEventListener('abort', onReqAbort);
      delivery();
      return result;
    } catch (error) {
      finishRun(session, run, true);
      throw error;
    } finally {
      scope.signal.removeEventListener('abort', onReqAbort);
    }
  }

  async function cancelRegistrationRun(
    session: OwnerSession,
    kind: RegistrationKind,
    statusChannel: string,
    callerDocument: string,
    registration: DocumentRegistration,
    rawArg: unknown,
    delivery: Check,
    cancelProvider: (run: ActiveRegistrationRun) => Promise<void> | void,
  ): Promise<{ ok: true }> {
    const requestedRunId = parseOptionalRunId(rawArg);
    const active = session.registrations[kind];
    if (!active || active.phase === 'done') {
      if (requestedRunId !== undefined) denied('Wrong IM registration');
      delivery();
      return { ok: true };
    }
    if (active.callerDocument !== callerDocument || active.registration !== registration) denied('Wrong IM registration');
    if (requestedRunId !== undefined && active.runId !== requestedRunId) denied('Wrong IM registration');
    active.phase = 'cancelling';
    active.silentCancel = false;
    await cancelProvider(active);
    if (!active.cancelledEmitted && active.runId !== null) {
      active.cancelledEmitted = true;
      sendDocumentPush(session, active.registration, statusChannel, { status: 'cancelled', runId: active.runId }, delivery);
    }
    finishRun(session, active, true);
    delivery();
    return { ok: true };
  }

  function invoke(request: HostIpcHandlerContext, channel: RegionalRegistrationChannel) {
    if (getDeviceLinkInvokeContext()) denied('Regional IM registration requires a local window');
    if (request.caller !== 'local' || !request.callerDocument || !request.registerReplyCheck || !request.assertCallerAuthorized) {
      denied('Original IM document required');
    }
    if (channel.startsWith('wechatBot:')) {
      const delegatedWechat = ports.delegateRegional?.(request, channel);
      if (delegatedWechat) {
        const checkRequest = () => {
          if (request.signal.aborted) unavailable('Request document retired');
          request.assertCallerAuthorized!();
        };
        checkRequest();
        request.registerReplyCheck(() => isValid(checkRequest));
        return async (args: readonly unknown[]): Promise<unknown> => {
          checkRequest();
          return delegatedWechat(args);
        };
      }
      if (ports.requireRegionalHandover?.() === true) unavailable('IM_REGIONAL_HANDOVER_REQUIRED');
      throwIpcError('UNSUPPORTED_CAPABILITY', 'WeChat authorization runtime unavailable');
    }
    const delegated = ports.delegateRegional?.(request, channel);
    if (delegated) {
      const checkRequest = () => {
        if (request.signal.aborted) unavailable('Request document retired');
        request.assertCallerAuthorized!();
      };
      checkRequest();
      request.registerReplyCheck(() => isValid(checkRequest));
      return async (args: readonly unknown[]): Promise<unknown> => {
        await runTransition(async () => {
          if (activeSession && liveHandlesOf(activeSession).length > 0) {
            const current = activeSession;
            activeSession = null;
            try { await drainSession(current, true); } catch {}
          }
          await waitForRetiringSessions();
          if (!(await retryUnconfirmedForSession())) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
        });
        checkRequest();
        return delegated(args);
      };
    }
    if (ports.requireRegionalHandover?.() === true) {
      unavailable('IM_REGIONAL_HANDOVER_REQUIRED');
    }

    const scope = ports.captureScope(request);
    if (!scope) denied('Original IM document required');
    const callerDocument = request.callerDocument;

    return async (args: readonly unknown[]): Promise<unknown> => {
      const isRead = channel === 'wecomBot:get-status';
      const session = await ensureSession(!isRead);
      const hold = session.hold;
      const delivery = () => { scope.assertCurrent(); session.assertOwnerDelivery(); };
      const write = () => { scope.assertBeforeCommit(); session.assertSessionWrite(hold); };
      if (isRead) delivery();
      else write();
      request.registerReplyCheck!(() => isValid(delivery));

      try {
        switch (channel) {
          case 'wecomBot:get-status': {
            if (session.personalWecom?.initialized && !session.writesRetired && !isRegionalImHandoffActive(profileReal, session.stamp)) {
              const state = session.personalWecom.im.getConfigState();
              if (canDeliverToDocument(scope.registration, 'wecomBot:status-changed')) {
                subscribeWecomStatus(session, scope.registration);
              }
              delivery();
              return state;
            }
            if (activeSession === session && !isRegionalImHandoffActive(profileReal, session.stamp)
              && canDeliverToDocument(scope.registration, 'wecomBot:status-changed')
              && isValid(() => session.assertSessionWrite(hold))) {
              return await enqueue(session, async () => {
                assertOriginatingDelivery(scope.registration, 'wecomBot:status-changed');
                subscribeWecomStatus(session, scope.registration);
                const live = await ensurePersonalWecomInitialized(session);
                const state = live.im.getConfigState();
                delivery();
                return state;
              });
            }
            const persisted = readPersistedWecomStatus(session);
            delivery();
            return persisted;
          }
          case 'wecomBot:set-config':
            return await enqueue(session, async () => {
              write();
              assertOriginatingDelivery(scope.registration, 'wecomBot:status-changed');
              const input = args[0] as { botId?: unknown } | undefined;
              const candidateBotId = typeof input?.botId === 'string' ? input.botId.trim() : '';
              if (candidateBotId && isTeammateWecomIdentityInUse(session, candidateBotId, write)) {
                throwIpcError('PRECONDITION_FAILED', 'APP_IN_USE: this WeCom bot is already connected on this computer');
              }
              subscribeWecomStatus(session, scope.registration);
              const live = await ensurePersonalWecomInitialized(session);
              const sessionWrite = () => session.assertSessionWrite(hold);
              return withPreCommitAbort(scope, async (preCommitSignal, markCommitted, isCommitted) => {
                const state = await live.im.setConfig(args[0], {
                  signal: AbortSignal.any([session.transportLife.signal, preCommitSignal]),
                  assertCurrent: () => (isCommitted() ? sessionWrite() : write()),
                });
                if (!state.saveErrorStatus) markCommitted();
                delivery();
                return state;
              });
            });
          case 'wecomBot:reconnect':
            return await enqueue(session, async () => {
              write();
              assertOriginatingDelivery(scope.registration, 'wecomBot:status-changed');
              subscribeWecomStatus(session, scope.registration);
              const live = await ensurePersonalWecomInitialized(session);
              const sessionWrite = () => session.assertSessionWrite(hold);
              const sessionDelivery = () => session.assertOwnerDelivery();
              return withPreCommitAbort(scope, async (preCommitSignal, markCommitted, isCommitted) => {
                const wecomScope = makeWecomScope(
                  session,
                  AbortSignal.any([session.transportLife.signal, preCommitSignal]),
                  () => (isCommitted() ? sessionWrite() : write()),
                  () => (isCommitted() ? sessionDelivery() : delivery()),
                );
                const state = await live.dispatch('wecomBot:reconnect', [], wecomScope);
                markCommitted();
                delivery();
                return state;
              });
            });
          case 'wecomBot:disconnect':
            return await enqueue(session, async () => {
              write();
              assertOriginatingDelivery(scope.registration, 'wecomBot:status-changed');
              subscribeWecomStatus(session, scope.registration);
              const activeReg = session.registrations['personal-wecom'];
              if (activeReg) finishRun(session, activeReg, true);
              const live = await ensurePersonalWecomInitialized(session);
              const state = await live.im.clearCredentials();
              if (clearPersonalChannelChoice('wecom', session.root)) {
                publishEvent(session, 'imPersonalChannel:changed', {
                  channel: 'wecom', companionBotId: null, projectDir: null,
                }, delivery);
              }
              delivery();
              return state;
            });
          case 'wecomBot:set-lifecycle-announcement':
            return await enqueue(session, async () => {
              write();
              assertOriginatingDelivery(scope.registration, 'wecomBot:status-changed');
              const payload = args[0] as { enabled?: unknown } | undefined;
              if (typeof payload?.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
              subscribeWecomStatus(session, scope.registration);
              const live = await ensurePersonalWecomInitialized(session);
              const wecomScope = makeWecomScope(session, AbortSignal.any([session.transportLife.signal, scope.signal]), write, delivery);
              const result = await live.dispatch('wecomBot:set-lifecycle-announcement', [{ enabled: payload.enabled }], wecomScope);
              delivery();
              return result;
            });
          case 'wecomBot:registration-begin':
            return await enqueue(session, async () => {
              write();
              assertOriginatingDelivery(scope.registration, 'wecomBot:registration-status');
              assertOriginatingDelivery(scope.registration, 'wecomBot:status-changed');
              subscribeWecomStatus(session, scope.registration);
              const live = await ensurePersonalWecomInitialized(session);
              return beginRegistrationRun(
                session, 'personal-wecom', callerDocument, scope, delivery,
                run => {
                  const cancelScope = makeWecomScope(session, session.transportLife.signal, () => undefined);
                  try { void live.dispatch('wecomBot:registration-cancel', [run.runId === null ? {} : { runId: run.runId }], cancelScope); } catch {}
                },
                run => {
                  const beginScope = makeWecomScope(session, AbortSignal.any([session.transportLife.signal, run.abort.signal]), () => {
                    session.assertSessionWrite(hold);
                    if (run.phase === 'starting') scope.assertBeforeCommit();
                    run.abort.signal.throwIfAborted();
                    run.assertDocumentCurrent();
                  });
                  return registrationBeginScope.run(run, () =>
                    live.dispatch('wecomBot:registration-begin', [], beginScope) as Promise<BotImWecomRegistrationBeginResult>,
                  );
                },
              );
            });
          case 'wecomBot:registration-cancel':
            return await cancelRegistrationRun(
              session, 'personal-wecom', 'wecomBot:registration-status', callerDocument, scope.registration, args[0], delivery,
              async run => {
                const live = session.personalWecom;
                if (!live) return;
                const cancelScope = makeWecomScope(session, AbortSignal.any([session.transportLife.signal, scope.signal]), write);
                await live.dispatch('wecomBot:registration-cancel', [run.runId === null ? {} : { runId: run.runId }], cancelScope);
              },
            );
          case 'botImConnection:wecom-registration-begin':
            return await enqueue(session, async () => {
              write();
              assertOriginatingDelivery(scope.registration, 'botImConnection:wecom-registration-status');
              const core = ensureTeamWecomCore(session);
              return beginRegistrationRun(
                session, 'team-wecom', callerDocument, scope, delivery,
                run => { try { core.cancel(run.runId === null ? undefined : { runId: run.runId }); } catch {} },
                () => core.begin(args[0]),
              );
            });
          case 'botImConnection:wecom-registration-cancel':
            return await cancelRegistrationRun(
              session, 'team-wecom', 'botImConnection:wecom-registration-status', callerDocument, scope.registration, args[0], delivery,
              run => { session.teamWecomCore?.cancel(run.runId === null ? undefined : { runId: run.runId }); },
            );
          default:
            throwIpcError('UNSUPPORTED_CAPABILITY', `Unsupported regional registration channel: ${channel}`);
        }
      } catch (error) {
        mapKnownCode(error);
      }
    };
  }

  function retireForHandoff(): Promise<void> {
    return runTransition(async () => {
      const current = activeSession;
      activeSession = null;
      if (current) await drainSession(current, true);
      await waitForRetiringSessions();
      if (!(await retryUnconfirmedForSession())) unavailable('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      if (disposed && unconfirmedCloses.size === 0) {
        offRegionalHandoff?.();
        offRegionalHandoff = undefined;
      }
    });
  }

  async function dispose(): Promise<void> {
    disposed = true;
    unsubHold?.();
    unsubOwner?.();
    try {
      await retireForHandoff();
    } finally {
      if (unconfirmedCloses.size === 0) {
        offRegionalHandoff?.();
        offRegionalHandoff = undefined;
      }
    }
  }

  return {
    invoke,
    retireForHandoff,
    dispose,
    hasUnconfirmedCloses: () => unconfirmedCloses.size > 0,
    isRetired: () => activeSession === null && retiringSessions.size === 0 && unconfirmedCloses.size === 0,
    activeHandleCount: () => {
      const sessions = new Set<OwnerSession>(retiringSessions);
      if (activeSession) sessions.add(activeSession);
      let count = 0;
      for (const s of sessions) count += liveHandlesOf(s).length;
      return count;
    },
    activeTeammateConnectionIds: () => (activeSession ? [...activeSession.teammateWecoms.keys()] : []),
  };
}
