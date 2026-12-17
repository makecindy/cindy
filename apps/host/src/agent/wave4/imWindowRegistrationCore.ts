import { eq } from 'drizzle-orm';
import {
  matchesHostIpcOwnerStamp,
  type HostIpcHandlerContext,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../../desktop/src/main/appSessionState.js';
import { feishuBotUrlOrNull } from '../../../../desktop/src/main/hook-control/feishuDeepLink.js';
import { setLifecycleAnnouncementFromIpc } from '../../../../desktop/src/main/hook-control/lifecycleAnnouncementIpc.js';
import {
  captureOfficialManager,
  throwHookPrefsError,
} from '../../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import {
  changeCompanionBinding,
  requireNeutralProvider,
} from '../../../../desktop/src/main/hook-control/officialSettingsCore.js';
import { providerActionUrlFromIpc } from '../../../../desktop/src/main/hook-control/providerActionUrlIpc.js';
import { listSharedProjectPrefs } from '../../../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import { setSlackCommunicationsFromIpc } from '../../../../desktop/src/main/hook-control/slackCommunicationsIpc.js';
import {
  SHARED_PREF_EDITED,
  commitHostWorkspacePrefs,
  getHostWorkspacePrefsStore,
} from '../../../../desktop/src/main/hook-control/workspacePrefsStore.js';
import {
  getHostWorkspaceProviderSourceStore,
  listWorkspaceProviderSources,
  type HookProviderChannel,
  type WorkspaceProviderSourceEntry,
} from '../../../../desktop/src/main/hook-control/workspaceProviderSourceStore.js';
import {
  isOfficialActionKind,
  isOfficialActionOpenProvider,
  validateOfficialProviderActionUrl,
  type OfficialActionOpenProvider,
} from '../../../../desktop/src/main/im/hostOfficialActionOpen.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import {
  requireNullableString,
  requireObject,
  requireString,
  throwIpcError,
} from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  HOOK_CONTROL_EVENT,
  HOOK_WORKSPACE_ALIAS_RE,
  HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES,
  type HookPrefsPatch,
  type ProviderOpenAction,
  type SharedProjectPrefsView,
  type SlackHookView,
  type TelegramHookBehaviorPatch,
} from '../../../../desktop/src/shared/hookControlIpc.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { createHostOfficialTelegramConnection } from '../../official-telegram-connection.js';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import { redactPushText, type RegionalPushFrame, type SendToDocument } from './imRegionalPush.js';

export const IM_WINDOW_REGISTRATION_CHANNELS = [
  'feishuBot:registration-begin',
  'feishuBot:registration-cancel',
  'maker:hook-control:provider-open-action',
  'maker:hook-control:set-lifecycle-announcement',
  'maker:hook-control:set-slack-communications',
  'maker:hook-control:set-x-companion',
  'maker:hook-control:shared-prefs-get',
  'maker:hook-control:shared-prefs-set',
  'maker:hook-control:telegram-behavior-get',
  'maker:hook-control:telegram-behavior-set',
  'maker:hook-control:telegram-group-activation-set',
  'maker:hook-control:workspace-provider-source-get',
  'maker:hook-control:workspace-provider-source-set',
] as const;

export type ImWindowRegistrationChannel = (typeof IM_WINDOW_REGISTRATION_CHANNELS)[number];

const FEISHU_STATUSES = new Set(['pending', 'success', 'expired', 'cancelled', 'error']);
const FEISHU_VERDICTS = new Set(['connected', 'conflict', 'error', 'pending']);
const PROVIDER_SOURCE_CHANNELS = new Set<HookProviderChannel>(['slack', 'telegram', 'x', 'feishu', 'shared']);
const REMOTE_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

type Check = () => void;
type LeaseWithDelivery = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type TelegramRuntime = Pick<Awaited<ReturnType<typeof createHostTelegramRuntime>>, 'captureRegionalResources'>;
type OfficialConnection = Pick<ReturnType<typeof createHostOfficialTelegramConnection>, 'officialSettings'>;
type RegionalResources = ReturnType<TelegramRuntime['captureRegionalResources']>;
type FeishuRegistrationInvoker = NonNullable<ReturnType<RegionalResources['feishuRegistration']>>;

export interface ImWindowRegistrationPorts {
  readonly profileDir: string;
  admission(): LeaseWithDelivery | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  holdGeneration(): number;
  telegram(): TelegramRuntime | null;
  officialConnection(): OfficialConnection | null;
  isCompanionShadowed(id: string): boolean;
  captureDocument(request: HostIpcHandlerContext, lease?: { assertCurrent(): void }): RequestDocumentScope | null;
  sendToDocument(): SendToDocument | undefined;
  publish(event: {
    readonly type: 'plugin_push';
    readonly channel: string;
    readonly payload: unknown;
    readonly ownerStamp: HostIpcOwnerStamp;
  }): void;
  subscribeHold?(listener: () => void): () => void;
  subscribeOwnerStop?(listener: () => void): () => void;
  log: { info(msg: string, meta?: unknown): void; warn(msg: string, meta?: unknown): void };
}

export interface ImWindowRegistrationOverrides {
  feishuRegistration?: (check: Check, onStatus: (payload: unknown) => void) => FeishuRegistrationInvoker | null;
}

interface ActiveFeishuRun {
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
  detachDoc: () => void;
  cancelProvider: () => void;
}

interface FeishuOwnerSession {
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly stamp: HostIpcOwnerStamp;
  readonly hold: number;
  readonly runtime: TelegramRuntime;
  invoker?: FeishuRegistrationInvoker;
  run?: ActiveFeishuRun;
  retired: boolean;
  queue: Promise<void>;
}

function isValid(check: Check): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

function unavailable(message = 'IM window registration runtime unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function denied(message = 'Original IM document required'): never {
  throwIpcError('PERMISSION_DENIED', message);
}

function assertLeaseDelivery(lease: LeaseWithDelivery): void {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}

function sanitizeFeishuRegistrationPayload(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.status !== 'string' || !FEISHU_STATUSES.has(input.status)) return null;
  const output: Record<string, unknown> = { status: input.status };
  if (Number.isSafeInteger(input.runId)) output.runId = input.runId;
  if (typeof input.error === 'string') output.error = redactPushText(input.error);
  if (typeof input.appId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(input.appId)) output.appId = input.appId;
  if (input.ownerOpenId === null || (typeof input.ownerOpenId === 'string' && /^ou_[A-Za-z0-9_-]{1,128}$/.test(input.ownerOpenId))) {
    output.ownerOpenId = input.ownerOpenId;
  }
  if (typeof input.verdict === 'string' && FEISHU_VERDICTS.has(input.verdict)) output.verdict = input.verdict;
  return output;
}

function parseOptionalRunId(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid registration cancel payload');
  const runId = (raw as { runId?: unknown }).runId;
  if (runId === undefined) return undefined;
  if (typeof runId !== 'number' || !Number.isSafeInteger(runId)) throwIpcError('INVALID_PARAMS', 'Invalid runId');
  return runId;
}

function parseWorkspacePrefsWrite(payload: unknown): { workspace: string; patch: HookPrefsPatch } {
  const p = requireObject(payload);
  const workspace = requireString(p.workspace, 'workspace');
  if (!HOOK_WORKSPACE_ALIAS_RE.test(workspace)) {
    throwIpcError('INVALID_PARAMS', 'workspace must match the alias format');
  }
  const rawPatch = requireObject(p.patch);
  const patch: HookPrefsPatch = {};
  for (const field of ['model', 'effort', 'agentKind', 'permissionMode'] as const) {
    const value = rawPatch[field];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') {
      throwIpcError('INVALID_PARAMS', `${field} must be a string or null`);
    }
    if (typeof value === 'string' && value.length > 128) {
      throwIpcError('INVALID_PARAMS', `${field} too long`);
    }
    patch[field] = value as string | null;
  }
  return { workspace, patch };
}

function parseTelegramBehaviorPatch(payload: unknown): { bindingId: string; patch: TelegramHookBehaviorPatch } {
  const request = requireObject(payload);
  const bindingId = requireString(request.bindingId, 'bindingId');
  const raw = requireObject(request.patch);
  const patch: TelegramHookBehaviorPatch = {};
  if (raw.emojiReactions !== undefined) {
    if (raw.emojiReactions !== 'off' && raw.emojiReactions !== 'minimal' && raw.emojiReactions !== 'expressive') {
      throwIpcError('INVALID_PARAMS', 'emojiReactions is invalid');
    }
    patch.emojiReactions = raw.emojiReactions;
  }
  if (raw.replyQuoteDm !== undefined) {
    if (raw.replyQuoteDm !== 'off' && raw.replyQuoteDm !== 'first') {
      throwIpcError('INVALID_PARAMS', 'replyQuoteDm is invalid');
    }
    patch.replyQuoteDm = raw.replyQuoteDm;
  }
  if (raw.replyQuoteGroup !== undefined) {
    if (raw.replyQuoteGroup !== 'off' && raw.replyQuoteGroup !== 'first' && raw.replyQuoteGroup !== 'all') {
      throwIpcError('INVALID_PARAMS', 'replyQuoteGroup is invalid');
    }
    patch.replyQuoteGroup = raw.replyQuoteGroup;
  }
  if (Object.keys(patch).length === 0) {
    throwIpcError('INVALID_PARAMS', 'behavior patch must not be empty');
  }
  return { bindingId, patch };
}

function parseWorkspaceProviderSourceWrite(payload: unknown) {
  const p = requireObject(payload);
  const rawChannel = requireString(p.channel, 'channel');
  if (!PROVIDER_SOURCE_CHANNELS.has(rawChannel as HookProviderChannel)) {
    throwIpcError('INVALID_PARAMS', 'channel must be slack, telegram, x, feishu or shared');
  }
  const channel = rawChannel as HookProviderChannel;
  const workspace = requireString(p.workspace, 'workspace');
  if (!HOOK_WORKSPACE_ALIAS_RE.test(workspace)) {
    throwIpcError('INVALID_PARAMS', 'workspace must match the alias format');
  }
  const teamId = p.teamId === undefined || p.teamId === null ? null : requireString(p.teamId, 'teamId');
  if (teamId !== null && teamId.length > 64) {
    throwIpcError('INVALID_PARAMS', 'teamId too long');
  }
  const providerId = p.providerId === undefined || p.providerId === null ? null : requireString(p.providerId, 'providerId');
  if (providerId !== null && providerId.length > 128) {
    throwIpcError('INVALID_PARAMS', 'providerId too long');
  }
  const agentDeviceId = p.agentDeviceId == null ? null : requireString(p.agentDeviceId, 'agentDeviceId');
  if (agentDeviceId && (!REMOTE_DEVICE_ID_RE.test(agentDeviceId) || !providerId)) {
    throwIpcError('INVALID_PARAMS', 'remote provider route invalid');
  }
  const modelGroup = p.modelGroup == null ? null : requireString(p.modelGroup, 'modelGroup');
  if (modelGroup && (modelGroup.length > 128 || !providerId)) {
    throwIpcError('INVALID_PARAMS', 'workspace modelGroup invalid');
  }
  return { channel, teamId, workspace, providerId, agentDeviceId, modelGroup };
}

function sameSourceKey(
  entry: WorkspaceProviderSourceEntry,
  channel: HookProviderChannel,
  teamId: string | null,
  workspace: string,
): boolean {
  return entry.channel === channel && entry.teamId === teamId && entry.workspace === workspace;
}

function resolveOfficialActionUrl(
  manager: ReturnType<OfficialConnection['officialSettings']>['manager'],
  payload: unknown,
): { ok: true; provider: OfficialActionOpenProvider; action: ProviderOpenAction; url: string } {
  const provider = requireNeutralProvider(payload);
  if (!isOfficialActionOpenProvider(provider)) {
    throwIpcError('INVALID_PARAMS', 'WeCom bindings carry no provider links');
  }
  const p = requireObject(payload);
  if (p.scopeId !== undefined && provider !== 'feishu') {
    throwIpcError('INVALID_PARAMS', 'scopeId is only available for Feishu');
  }
  const scopeId = p.scopeId === undefined ? undefined : requireString(p.scopeId, 'scopeId');
  const rawAction = requireString(p.action, 'action');
  if (!isOfficialActionKind(rawAction)) {
    throwIpcError('INVALID_PARAMS', 'invalid provider open action');
  }
  const action: ProviderOpenAction = rawAction;
  let candidateUrl: string | null = null;
  if (provider === 'feishu' && scopeId !== undefined) {
    const feishu = manager.snapshot().feishu;
    if (feishu.multiBindAvailable && Array.isArray(feishu.applications)) {
      const app = feishu.applications.find(entry => entry.appId === scopeId);
      if (!app) throwIpcError('INVALID_PARAMS', 'Feishu action is not available');
      if (action === 'provider') {
        const host = app.brand === 'lark' ? 'larksuite.com' : 'feishu.cn';
        candidateUrl = feishuBotUrlOrNull(`https://applink.${host}/client/bot/open?appId=${encodeURIComponent(app.appId)}`, app.appId);
      } else if (action === 'connect') {
        if (feishu.binding?.scopeId !== scopeId) throwIpcError('INVALID_PARAMS', 'Feishu action is not available');
        candidateUrl = providerActionUrlFromIpc(manager, 'feishu', 'connect').url;
      }
    } else if (action === 'provider') {
      const row = [feishu.binding, ...(feishu.bindings ?? [])].find(
        entry => entry && entry.scopeId === scopeId && entry.actions.includes('open_provider'),
      );
      candidateUrl = row ? feishuBotUrlOrNull(row.remediationUrl, row.scopeId) : null;
    } else if (action === 'connect' && feishu.binding?.scopeId === scopeId) {
      candidateUrl = providerActionUrlFromIpc(manager, 'feishu', 'connect').url;
    }
    if (!candidateUrl) throwIpcError('INVALID_PARAMS', 'Feishu action is not available');
  } else {
    candidateUrl = providerActionUrlFromIpc(manager, provider, action).url;
  }
  const url = validateOfficialProviderActionUrl(provider, candidateUrl);
  return { ok: true, provider, action, url };
}

function mapKnownCode(error: unknown): never {
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : null;
  if (code && [
    'INVALID_PARAMS', 'INVALID_ARGUMENT', 'PERMISSION_DENIED', 'PRECONDITION_FAILED',
    'NOT_FOUND', 'OWNER_CHANGED', 'UNSUPPORTED_CAPABILITY', 'INTERNAL',
    'HOOK_NOT_CONNECTED', 'HOOK_PREFS_TIMEOUT', 'HOOK_MULTI_TEAM_UNSUPPORTED',
  ].includes(code)) {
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
  throwIpcError('PRECONDITION_FAILED', redactPushText(message || 'IM window operation failed'));
}

export function createImWindowRegistrationCore(
  ports: ImWindowRegistrationPorts,
  overrides: ImWindowRegistrationOverrides = {},
) {
  let feishuSession: FeishuOwnerSession | null = null;
  const officialQueues = new WeakMap<OfficialConnection, Promise<void>>();
  let prefsQueue = Promise.resolve();
  let disposed = false;

  function finishFeishuRun(session: FeishuOwnerSession, run: ActiveFeishuRun, silent: boolean): void {
    if (run.phase === 'done') return;
    const prevPhase = run.phase;
    if (silent) run.silentCancel = true;
    run.detachDoc();
    if (prevPhase !== 'committed') {
      run.phase = 'cancelling';
      try { run.cancelProvider(); } catch {}
      run.abort.abort();
    }
    run.phase = 'done';
    if (session.run === run) session.run = undefined;
  }

  function retireFeishuSession(): void {
    const current = feishuSession;
    feishuSession = null;
    if (!current) return;
    current.retired = true;
    if (current.run) finishFeishuRun(current, current.run, true);
  }

  const unsubHold = ports.subscribeHold?.(() => retireFeishuSession());
  const unsubOwner = ports.subscribeOwnerStop?.(() => retireFeishuSession());

  function assertFeishuDelivery(session: FeishuOwnerSession): void {
    if (disposed || session.retired || feishuSession !== session) unavailable('Feishu registration session retired');
    if (ports.isOwnerBoundaryPending() || isAppSessionBoundaryPending()) unavailable('Account boundary pending');
    const active = ports.readOwnerStamp();
    if (!active?.dataOwnerId || !matchesHostIpcOwnerStamp(session.stamp, active)) unavailable('Account changed');
    const appActive = getActiveDataOwnerPushStamp();
    if (appActive.dataOwnerId && !matchesHostIpcOwnerStamp(session.stamp, appActive)) unavailable('Account changed');
    const lease = ports.admission();
    if (!lease) unavailable('Host admission lease unavailable');
    assertLeaseDelivery(lease);
    if (ports.telegram() !== session.runtime) unavailable('Personal IM runtime changed');
  }

  function assertFeishuWrite(session: FeishuOwnerSession, expectedHold = session.hold): void {
    assertFeishuDelivery(session);
    const lease = ports.admission();
    if (!lease) unavailable('Host admission lease unavailable');
    lease.assertCurrent();
    ports.assertWritable();
    if (ports.holdGeneration() !== expectedHold) unavailable('Profile hold changed');
  }

  function sendFeishuDocumentPush(
    session: FeishuOwnerSession,
    registration: DocumentRegistration,
    payload: Record<string, unknown>,
    guard: Check,
  ): boolean {
    const send = ports.sendToDocument();
    if (!send || registration.signal.aborted) return false;
    if (!matchesHostIpcOwnerStamp(registration.owner, session.stamp)) return false;
    if (!isValid(guard)) return false;
    const frame: RegionalPushFrame = {
      type: 'plugin_push',
      channel: 'feishuBot:registration-status',
      document: registration.document,
      payload,
      ownerStamp: { ...session.stamp },
    };
    return send(registration, frame);
  }

  function handleFeishuStatus(session: FeishuOwnerSession, rawPayload: unknown): void {
    if (feishuSession !== session || session.retired) return;
    const run = session.run;
    if (!run || run.phase === 'done' || run.silentCancel) return;
    const payload = sanitizeFeishuRegistrationPayload(rawPayload);
    if (!payload) return;
    const payloadRunId = typeof payload.runId === 'number' ? payload.runId : null;
    if (run.runId !== null && payloadRunId !== null && payloadRunId !== run.runId) return;
    const status = String(payload.status);
    if (status === 'success') {
      run.phase = 'committed';
      sendFeishuDocumentPush(session, run.registration, payload, () => {
        assertFeishuDelivery(session);
        if (run.docSignal.aborted) unavailable('Registration document closed');
      });
      run.detachDoc();
      run.phase = 'done';
      if (session.run === run) session.run = undefined;
      return;
    }
    if (status === 'cancelled') {
      if (run.cancelledEmitted) return;
      run.cancelledEmitted = true;
      sendFeishuDocumentPush(session, run.registration, payload, () => {
        assertFeishuDelivery(session);
        if (run.docSignal.aborted) unavailable('Registration document closed');
      });
      finishFeishuRun(session, run, true);
      return;
    }
    if (status === 'expired' || status === 'error') {
      sendFeishuDocumentPush(session, run.registration, payload, () => {
        assertFeishuDelivery(session);
        if (run.docSignal.aborted) unavailable('Registration document closed');
      });
      finishFeishuRun(session, run, true);
      return;
    }
    sendFeishuDocumentPush(session, run.registration, payload, () => {
      assertFeishuWrite(session, run.hold);
      run.assertDocumentCurrent();
    });
  }

  function ensureFeishuSession(stamp: HostIpcOwnerStamp, hold: number): FeishuOwnerSession {
    const runtime = ports.telegram();
    if (!runtime) unavailable('Personal IM runtime unavailable');
    if (
      feishuSession
      && !feishuSession.retired
      && feishuSession.ownerId === stamp.dataOwnerId
      && feishuSession.ownerGeneration === stamp.ownerGeneration
      && feishuSession.hold === hold
      && feishuSession.runtime === runtime
    ) {
      return feishuSession;
    }
    retireFeishuSession();
    const session: FeishuOwnerSession = {
      ownerId: stamp.dataOwnerId!,
      ownerGeneration: stamp.ownerGeneration,
      stamp: { ...stamp },
      hold,
      runtime,
      retired: false,
      queue: Promise.resolve(),
    };
    feishuSession = session;
    return session;
  }

  function ensureFeishuInvoker(session: FeishuOwnerSession): FeishuRegistrationInvoker {
    assertFeishuWrite(session);
    if (session.invoker) return session.invoker;
    const onStatus = (payload: unknown) => handleFeishuStatus(session, payload);
    const invoker = overrides.feishuRegistration
      ? overrides.feishuRegistration(() => assertFeishuWrite(session), onStatus)
      : session.runtime.captureRegionalResources(() => assertFeishuWrite(session)).feishuRegistration(onStatus);
    if (!invoker) unavailable('Feishu registration is unavailable');
    session.invoker = invoker;
    return invoker;
  }

  function enqueueFeishu<T>(session: FeishuOwnerSession, work: () => Promise<T>): Promise<T> {
    const next = session.queue.then(work);
    session.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  function captureRequestContext(request: HostIpcHandlerContext) {
    if (disposed) unavailable('IM window registration runtime disposed');
    if (request.caller !== 'local' || !request.assertCallerAuthorized || !request.callerDocument) {
      denied('Original native IM document required');
    }
    request.signal.throwIfAborted();
    request.assertCallerAuthorized();
    if (ports.isOwnerBoundaryPending() || isAppSessionBoundaryPending()) unavailable('Account boundary pending');
    const owner = ports.readOwnerStamp();
    if (!owner?.dataOwnerId || !matchesHostIpcOwnerStamp(owner, request.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
    const lease = ports.admission();
    if (!lease) unavailable('Host admission lease unavailable');
    const deliveryLease = {
      profile: lease.profile,
      assertCurrent() {
        if (ports.admission() !== lease) unavailable('Host admission lease changed');
        assertLeaseDelivery(lease);
      },
    };
    const domainDelivery = captureDomainAdmission(ports.profileDir, deliveryLease);
    const scope = ports.captureDocument(request, deliveryLease);
    if (!scope) denied('Original IM document required');
    scope.assertCurrent();
    if (!matchesHostIpcOwnerStamp(owner, scope.registration.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
    if (scope.registration.document !== request.callerDocument) denied('Original IM document required');
    const hold = ports.holdGeneration();
    const db = getCurrentDbClientSnapshot();
    const deliver = () => {
      if (disposed) unavailable('IM window registration runtime disposed');
      request.signal.throwIfAborted();
      request.assertCallerAuthorized?.();
      scope.assertCurrent();
      domainDelivery();
      if (ports.isOwnerBoundaryPending() || isAppSessionBoundaryPending()) unavailable('Account boundary pending');
      const active = ports.readOwnerStamp();
      if (!active?.dataOwnerId || !matchesHostIpcOwnerStamp(owner, active)) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      const appActive = getActiveDataOwnerPushStamp();
      if (appActive.dataOwnerId && !matchesHostIpcOwnerStamp(owner, appActive)) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      if (db && (db.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== db)) {
        throwIpcError('OWNER_CHANGED', 'Account database changed');
      }
    };
    const write = () => {
      deliver();
      lease.assertCurrent();
      ports.assertWritable();
      scope.assertCurrent();
      if (ports.holdGeneration() !== hold) unavailable('Profile hold changed');
    };
    request.registerReplyCheck?.(() => isValid(deliver));
    return { scope, owner: { ...owner }, lease, hold, db, deliver, write };
  }

  async function runFeishuBegin(request: HostIpcHandlerContext, args: readonly unknown[]) {
    const ctx = captureRequestContext(request);
    ctx.write();
    if (!ports.sendToDocument()) unavailable('Document-scoped Feishu push delivery is unavailable');
    const payload = args[0] as { service?: unknown } | undefined;
    if (payload?.service !== 'feishu' && payload?.service !== 'lark') {
      throwIpcError('INVALID_PARAMS', 'service must be feishu or lark');
    }
    const service = payload.service;
    const session = ensureFeishuSession(ctx.owner, ctx.hold);
    return enqueueFeishu(session, async () => {
      ctx.write();
      assertFeishuWrite(session, ctx.hold);
      if (!ports.sendToDocument()) unavailable('Document-scoped Feishu push delivery is unavailable');
      const invoker = ensureFeishuInvoker(session);
      if (session.run) finishFeishuRun(session, session.run, true);
      const registration = ctx.scope.registration;
      const docSignal = registration.signal;
      const abort = new AbortController();
      const run: ActiveFeishuRun = {
        callerDocument: request.callerDocument!,
        registration,
        docSignal,
        assertDocumentCurrent: () => {
          if (registration.signal.aborted) unavailable('Registration document closed');
          if (!matchesHostIpcOwnerStamp(registration.owner, session.stamp)) unavailable('Registration owner changed');
        },
        abort,
        hold: ctx.hold,
        runId: null,
        phase: 'starting',
        silentCancel: false,
        cancelledEmitted: false,
        detachDoc: () => docSignal.removeEventListener('abort', onDocAbort),
        cancelProvider: () => {
          void invoker('feishuBot:registration-cancel', {
            ...(run.runId === null ? {} : { runId: run.runId }),
            assertWritable: () => undefined,
          }).catch(() => undefined);
        },
      };
      const onDocAbort = () => {
        if (run.phase !== 'committed' && run.phase !== 'done') finishFeishuRun(session, run, true);
      };
      if (docSignal.aborted) onDocAbort();
      else docSignal.addEventListener('abort', onDocAbort, { once: true });
      session.run = run;
      const onReqAbort = () => {
        if (run.phase === 'starting') finishFeishuRun(session, run, true);
      };
      if (ctx.scope.signal.aborted) onReqAbort();
      else ctx.scope.signal.addEventListener('abort', onReqAbort, { once: true });
      try {
        const assertRunWritable = () => {
          assertFeishuWrite(session, ctx.hold);
          if (run.phase === 'starting') ctx.scope.assertCurrent();
          if (run.phase === 'done' || run.abort.signal.aborted) unavailable('Feishu registration cancelled');
          run.assertDocumentCurrent();
        };
        const result = await invoker('feishuBot:registration-begin', {
          service,
          assertWritable: assertRunWritable,
        }) as { ok?: unknown; runId?: unknown };
        if (result?.ok !== true || !Number.isSafeInteger(result.runId)) {
          finishFeishuRun(session, run, true);
          ctx.deliver();
          return result;
        }
        run.runId = result.runId as number;
        run.phase = 'polling';
        ctx.scope.signal.removeEventListener('abort', onReqAbort);
        ctx.deliver();
        return result;
      } catch (error) {
        finishFeishuRun(session, run, true);
        throw error;
      } finally {
        ctx.scope.signal.removeEventListener('abort', onReqAbort);
      }
    });
  }

  async function runFeishuCancel(request: HostIpcHandlerContext, args: readonly unknown[]): Promise<{ ok: true }> {
    const ctx = captureRequestContext(request);
    ctx.write();
    const requestedRunId = parseOptionalRunId(args[0]);
    const session = feishuSession;
    const active = session && !session.retired && session.ownerId === ctx.owner.dataOwnerId && session.ownerGeneration === ctx.owner.ownerGeneration
      ? session.run : undefined;
    if (!session || !active || active.phase === 'done') {
      if (requestedRunId !== undefined) denied('Wrong IM registration');
      ctx.deliver();
      return { ok: true };
    }
    if (active.callerDocument !== request.callerDocument || active.registration !== ctx.scope.registration) {
      denied('Wrong IM registration');
    }
    if (requestedRunId !== undefined && active.runId !== requestedRunId) {
      denied('Wrong IM registration');
    }
    active.phase = 'cancelling';
    active.silentCancel = false;
    if (session.invoker) {
      await session.invoker('feishuBot:registration-cancel', {
        ...(active.runId === null ? {} : { runId: active.runId }),
        assertWritable: ctx.write,
      });
    }
    if (!active.cancelledEmitted && active.runId !== null) {
      active.cancelledEmitted = true;
      sendFeishuDocumentPush(session, active.registration, { status: 'cancelled', runId: active.runId }, ctx.deliver);
    }
    finishFeishuRun(session, active, true);
    ctx.deliver();
    return { ok: true };
  }

  function enqueueOfficial<T>(connection: OfficialConnection, work: () => Promise<T>): Promise<T> {
    const prior = officialQueues.get(connection) ?? Promise.resolve();
    const next = prior.then(work);
    const settled = next.then(() => undefined, () => undefined);
    officialQueues.set(connection, settled);
    return next.finally(() => {
      if (officialQueues.get(connection) === settled) officialQueues.delete(connection);
    });
  }

  function enqueuePrefs<T>(work: () => Promise<T>): Promise<T> {
    const next = prefsQueue.then(work);
    prefsQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  function runPrefs<T>(
    request: HostIpcHandlerContext,
    mode: 'read' | 'write',
    work: (ctx: ReturnType<typeof captureRequestContext>) => Promise<T> | T,
  ): Promise<T> {
    const ctx = captureRequestContext(request);
    if (mode === 'write') ctx.write();
    else ctx.deliver();
    return enqueuePrefs(async () => {
      if (mode === 'write') ctx.write();
      else ctx.deliver();
      const result = await work(ctx);
      ctx.deliver();
      return result;
    });
  }

  function runOfficial<T>(
    request: HostIpcHandlerContext,
    mode: 'read' | 'write',
    work: (
      ctx: ReturnType<typeof captureRequestContext>,
      official: ReturnType<OfficialConnection['officialSettings']>,
      admit: Check,
      deliver: Check,
      withWriter: <R>(action: () => R) => R,
      publishStatus: (view: SlackHookView) => void,
    ) => Promise<T> | T,
  ): Promise<T> {
    const ctx = captureRequestContext(request);
    if (mode === 'write') ctx.write();
    else ctx.deliver();
    const connection = ports.officialConnection();
    if (!connection) throwIpcError('HOOK_NOT_CONNECTED', 'Official IM connection is unavailable');
    const original = connection.officialSettings();
    const { store, manager } = original;
    const deliver = () => {
      ctx.deliver();
      if (ports.officialConnection() !== connection) unavailable('Official IM connection changed');
    };
    const admit = captureOfficialManager(manager, () => connection.officialSettings().manager, () => {
      ctx.write();
      deliver();
      original.assertCurrent();
      if (connection.officialSettings().store !== store) unavailable('Official IM settings changed');
    });
    const withWriter = <R>(action: () => R): R => {
      if (mode === 'write') admit();
      else deliver();
      if (!store.withWriteAdmission) return action();
      return store.withWriteAdmission(mode === 'write' ? admit : () => unavailable('Read operation cannot write'), action);
    };
    const publishStatus = (view: SlackHookView) => {
      if (!isValid(deliver)) return;
      ports.publish({
        type: 'plugin_push',
        channel: HOOK_CONTROL_EVENT.STATUS_CHANGED,
        payload: view,
        ownerStamp: ctx.owner,
      });
    };
    request.registerReplyCheck?.(() => isValid(deliver));
    return enqueueOfficial(connection, async () => {
      if (mode === 'write') admit();
      else deliver();
      const result = await work(ctx, original, admit, deliver, withWriter, publishStatus);
      deliver();
      return result;
    });
  }

  function invoke(request: HostIpcHandlerContext, channel: ImWindowRegistrationChannel): (args: readonly unknown[]) => Promise<unknown> {
    return async args => {
      try {
        switch (channel) {
          case 'feishuBot:registration-begin':
            return await runFeishuBegin(request, args);
          case 'feishuBot:registration-cancel':
            return await runFeishuCancel(request, args);
          case 'maker:hook-control:provider-open-action':
            return await runOfficial(request, 'write', (_ctx, { manager }) => resolveOfficialActionUrl(manager, args[0]));
          case 'maker:hook-control:set-lifecycle-announcement':
            return await runOfficial(request, 'write', (_ctx, { manager }, _admit, _deliver, withWriter, publishStatus) => {
              const p = requireObject(args[0]);
              if (typeof p.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
              const result = withWriter(() => setLifecycleAnnouncementFromIpc(manager, p.enabled as boolean, ports.log));
              publishStatus(result.hook);
              return result;
            });
          case 'maker:hook-control:set-slack-communications':
            return await runOfficial(request, 'write', async (_ctx, { manager }, _admit, deliver, _withWriter, publishStatus) => {
              const result = await setSlackCommunicationsFromIpc(manager, args[0]);
              deliver();
              publishStatus(result.hook);
              return result;
            });
          case 'maker:hook-control:set-x-companion':
            return await runOfficial(request, 'write', async (ctx, { store, manager }, admit, _deliver, withWriter, publishStatus) => {
              const p = requireObject(args[0]);
              const botId = requireNullableString(p.botId, 'botId');
              const expectedBotId = requireNullableString(p.expectedBotId, 'expectedBotId');
              const scopedStore = {
                get: () => withWriter(() => store.get()),
                setProviderDefaultWorkspace: store.setProviderDefaultWorkspace.bind(store),
                setCompanionBotId: (...rest: Parameters<typeof store.setCompanionBotId>) => withWriter(() => store.setCompanionBotId(...rest)),
                setXCompanionBotId: (id: string | null) => withWriter(() => store.setXCompanionBotId(id)),
              };
              const hook = await changeCompanionBinding({
                requireAvailable: admit,
                captureAccount: () => admit,
                instances: () => ({ store: scopedStore, manager }),
                async requireCompanion(id) {
                  if (!ctx.db) throwIpcError('PRECONDITION_FAILED', 'Account database unavailable');
                  const [row] = await ctx.db.client.drizzle.select({ status: botProfiles.status }).from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
                  admit();
                  if (row?.status !== 'active' || ports.isCompanionShadowed(id)) {
                    throwIpcError('INVALID_PARAMS', 'Companion is unavailable');
                  }
                },
                broadcast: publishStatus,
              }, { provider: 'x', botId, expectedBotId });
              return { hook };
            });
          case 'maker:hook-control:telegram-behavior-get':
            return await runOfficial(request, 'read', async (_ctx, { manager }) => {
              const bindingId = requireString(requireObject(args[0]).bindingId, 'bindingId');
              try {
                return { behavior: await manager.getTelegramBehavior(bindingId) };
              } catch (err) {
                throwHookPrefsError(err);
              }
            });
          case 'maker:hook-control:telegram-behavior-set':
            return await runOfficial(request, 'write', async (_ctx, { manager }) => {
              const { bindingId, patch } = parseTelegramBehaviorPatch(args[0]);
              try {
                return { behavior: await manager.setTelegramBehavior(bindingId, patch) };
              } catch (err) {
                throwHookPrefsError(err);
              }
            });
          case 'maker:hook-control:telegram-group-activation-set':
            return await runOfficial(request, 'write', async (_ctx, { manager }) => {
              const p = requireObject(args[0]);
              const bindingId = requireString(p.bindingId, 'bindingId');
              const chatId = requireString(p.chatId, 'chatId');
              if (chatId.length > 32 || !/^-?[0-9]+$/.test(chatId)) {
                throwIpcError('INVALID_PARAMS', 'chatId is invalid');
              }
              if (p.mode !== 'mention' && p.mode !== 'always') {
                throwIpcError('INVALID_PARAMS', 'mode must be mention or always');
              }
              try {
                return { behavior: await manager.setTelegramGroupActivation(bindingId, chatId, p.mode) };
              } catch (err) {
                throwHookPrefsError(err);
              }
            });
          case 'maker:hook-control:shared-prefs-get':
            return await runPrefs(request, 'read', () => ({
              prefs: { prefs: listSharedProjectPrefs() } satisfies SharedProjectPrefsView,
            }));
          case 'maker:hook-control:shared-prefs-set':
            return await runPrefs(request, 'write', async ctx => {
              const parsed = parseWorkspacePrefsWrite(args[0]);
              const committed = await commitHostWorkspacePrefs([{
                channel: 'shared',
                teamId: null,
                workspace: parsed.workspace,
                patch: parsed.patch,
              }], { assertWritable: ctx.write });
              ctx.deliver();
              const view: SharedProjectPrefsView = {
                prefs: committed.value.entries
                  .filter(e => e.channel === 'shared')
                  .map(e => ({
                    workspace: e.workspace,
                    model: e.model,
                    effort: e.effort,
                    agentKind: e.agentKind,
                    permissionMode: e.permissionMode,
                    teamId: e.teamId,
                  }))
                  .filter(row => row.model !== null || row.effort !== null || row.agentKind !== null || row.permissionMode !== null),
              };
              if (isValid(ctx.deliver)) {
                ports.publish({
                  type: 'plugin_push',
                  channel: HOOK_CONTROL_EVENT.SHARED_PREFS_CHANGED,
                  payload: view,
                  ownerStamp: ctx.owner,
                });
              }
              return { prefs: view };
            });
          case 'maker:hook-control:workspace-provider-source-get':
            return await runPrefs(request, 'read', () => ({ entries: listWorkspaceProviderSources() }));
          case 'maker:hook-control:workspace-provider-source-set':
            return await runPrefs(request, 'write', async ctx => {
              const parsed = parseWorkspaceProviderSourceWrite(args[0]);
              const trimmedGroup = typeof parsed.modelGroup === 'string' && parsed.modelGroup.trim() ? parsed.modelGroup.trim() : null;
              const committed = await getHostWorkspaceProviderSourceStore().commitAtomic(current => {
                const existing = current.value.entries;
                const isReplace = existing.some(e => sameSourceKey(e, parsed.channel, parsed.teamId, parsed.workspace));
                if (parsed.providerId !== null && !isReplace && existing.length >= HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES) {
                  throwIpcError('INVALID_PARAMS', 'too many workspace provider source entries');
                }
                const rest = existing.filter(e => !sameSourceKey(e, parsed.channel, parsed.teamId, parsed.workspace));
                const next: WorkspaceProviderSourceEntry[] = parsed.providerId === null
                  ? rest
                  : [
                      ...rest,
                      {
                        channel: parsed.channel,
                        teamId: parsed.teamId,
                        workspace: parsed.workspace,
                        providerId: parsed.providerId,
                        ...(parsed.agentDeviceId ? { agentDeviceId: parsed.agentDeviceId } : {}),
                        ...(trimmedGroup ? { modelGroup: trimmedGroup } : {}),
                      },
                    ];
                return { set: { entries: next } };
              }, { assertWritable: ctx.write });
              if (parsed.channel === 'shared') {
                await getHostWorkspacePrefsStore().commitAtomic(current => {
                  const pending = (['slack', 'telegram', 'x', 'feishu'] as const).some(ch => current.value.sharedAdopted?.[ch] !== true);
                  const nextOrigin = pending ? SHARED_PREF_EDITED : null;
                  if ((current.value.sharedOrigin?.[parsed.workspace] ?? null) === nextOrigin) return {};
                  const sharedOrigin = { ...(current.value.sharedOrigin ?? {}) };
                  if (nextOrigin === null) delete sharedOrigin[parsed.workspace];
                  else sharedOrigin[parsed.workspace] = nextOrigin;
                  return Object.keys(sharedOrigin).length === 0 ? { clear: ['sharedOrigin'] } : { set: { sharedOrigin } };
                }, { assertWritable: ctx.write });
              }
              ctx.deliver();
              const entries = committed.value.entries;
              if (isValid(ctx.deliver)) {
                ports.publish({
                  type: 'plugin_push',
                  channel: HOOK_CONTROL_EVENT.WORKSPACE_PROVIDER_SOURCE_CHANGED,
                  payload: entries,
                  ownerStamp: ctx.owner,
                });
              }
              return { entries };
            });
          default:
            throwIpcError('UNSUPPORTED_CAPABILITY', `Unsupported IM window channel: ${String(channel)}`);
        }
      } catch (error) {
        mapKnownCode(error);
      }
    };
  }

  function dispose(): void {
    disposed = true;
    unsubHold?.();
    unsubOwner?.();
    retireFeishuSession();
  }

  return {
    invoke,
    retireFeishuSession,
    dispose,
  };
}

export type ImWindowRegistrationCore = ReturnType<typeof createImWindowRegistrationCore>;
