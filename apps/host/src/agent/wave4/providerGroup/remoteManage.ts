import { DeviceLinkError, PROVIDER_GROUP_REMOTE_CHANNEL, PROVIDER_SHARE_LINK_TTL_MS, type InvokeResultPayload, type ProviderShareReceived } from '@cindy/device-link';
import { DeviceLinkRevocationError } from '@cindy/maker-shared/device-link-revocation';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { configureProviderShareApprovalWindows, PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS, updateProviderShareApprovalWindows, type ProviderShareApprovalWatch } from '../../../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { parseProviderShareAgentDeviceId, PROVIDER_SHARE_UNAVAILABLE_MESSAGE } from '../../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { markMembersUnreachableHere, parseProviderGroupCommand } from '../../../../../desktop/src/main/provider-group/ipcCore.js';
import { recoverProviderGroupViewShares, type ProviderGroupRemoteInvoke } from '../../../../../desktop/src/main/provider-group/remoteClient.js';
import { rememberIssuedClipboardText } from '../../../../../desktop/src/main/textClipboard.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../../desktop/src/shared/ipc-errors.js';
import { parseProviderGroupRemoteView, type ProviderGroupView } from '../../../../../desktop/src/shared/providerGroup.js';
import type { ProviderManagementReply, ProviderManagementRequest } from '../../../../../desktop/src/shared/providerManagement.js';
import { isProviderShareAgentDeviceId, type ProviderShareOwnerState } from '../../../../../desktop/src/shared/providerShare.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import type { ProviderShareGuestReads } from '../../m7/providerShareOwner.js';
import type { HostShareDirectory, HostShareDirectoryDeps } from '../../provider-share-directory.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../../session-control-admission.js';

const GROUP_LOCAL_REFRESH_INTERVAL_MS = 30_000;
const LINK_ID_PATTERN = /^[a-f0-9]{64}$/;
type RemoteReply = Awaited<ReturnType<ProviderGroupRemoteInvoke>>;
type DeliveryLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { readonly assertDeliveryCurrent?: () => void };
export type ProviderGroupRemoteCaller = Pick<HostIpcHandlerContext, 'caller' | 'owner' | 'signal' | 'callerDocument' | 'assertCallerAuthorized' | 'registerReplyCheck' | 'onReplyFinished'>;
export interface ProviderGroupShareGuestPort extends ProviderShareGuestReads {
  list(options?: { retainUnavailable: true }): readonly ProviderShareReceived[];
  refresh?(reason?: string): Promise<void>;
  restoreCrossRegion?(shareIds: readonly string[]): Promise<void>;
  isShareUnavailable?(shareId: string): boolean;
  captureGroupRecovery?(): (agentDeviceIds: readonly string[]) => Promise<void>;
}
export interface ProviderGroupRemoteLinkPort { getRemoteLinkCloseEpoch(deviceId: string): number; invokeRemote: ProviderGroupRemoteInvoke; invokeBackground?: ProviderGroupRemoteInvoke; }
export interface ProviderGroupRemoteManageSources {
  readonly sessionControl: SessionControlAdmission;
  readonly lifetime: AbortSignal;
  readonly readOwner: () => HostIpcOwnerStamp | null;
  readonly ownerKey?: () => string;
  readonly isBoundaryPending?: () => boolean;
  readonly isProfileHeld: () => boolean;
  readonly holdGeneration: () => number;
  readonly localDeviceId: () => string | null;
  readonly captureDocument: (ctx: ProviderGroupRemoteCaller, readOwner: () => HostIpcOwnerStamp | null, delivery: { assertCurrent(): void }) => (RequestDocumentScope & { assertBeforeCommit?(): void }) | null;
  readonly deviceLink: () => ProviderGroupRemoteLinkPort | null;
  readonly captureRemoteAccess?: (deviceId: string) => () => boolean;
  readonly revocation?: HostShareDirectoryDeps['revocation'];
  readonly readDeviceCatalog: (agentDeviceId: string) => Promise<ProviderView[]>;
  readonly shareGuest?: ProviderGroupShareGuestPort | null;
  readonly shareDirectory?: Pick<HostShareDirectory, 'readCatalog' | 'captureShareGuestAccess'> | null;
  readonly invalidateCatalog?: (agentDeviceId: string) => void;
  readonly approvalWindowsFile?: () => string;
  readonly onApprovalWatchRegistered?: (watch: ProviderShareApprovalWatch & { readShares: () => Promise<ProviderShareOwnerState['shares']> }) => void;
  readonly forgetWatchedRequest?: (requestId: string) => void;
  readonly rememberClipboardText?: (text: string, expiresAt: string) => void;
  readonly now?: () => number;
}

const valid = (check: () => void) => { try { check(); return true; } catch { return false; } };
const shareUnavailable = (): never => { throw new DeviceLinkError('ACCESS_REVOKED', PROVIDER_SHARE_UNAVAILABLE_MESSAGE); };
const admitted = <T>(run: () => T): T => { try { return run(); } catch (e) { if (isIpcError(e)) throw e; return throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed'); } };
function unwrapManagementReply(request: ProviderManagementRequest, response: RemoteReply): ProviderManagementReply {
  if (!response.ok) {
    const message = response.error?.message ?? '';
    if (response.error?.code === 'CHANNEL_NOT_ALLOWED' || /unknown provider group action/.test(message) || (request.action === 'manage-share' && /\[INVALID_PARAMS\] Unknown command/.test(message))) throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider management requires an update on the computer with the group');
    throw new Error(/^\[[A-Z_]+\]/.test(message) ? message : '[REMOTE_AGENT_UNAVAILABLE] Provider management failed');
  }
  const reply = response.result as ProviderManagementReply | null;
  if (!reply || typeof reply !== 'object' || !Object.hasOwn(reply, 'result') || !Number.isFinite(reply.respondedAt)) throwIpcError('PRECONDITION_FAILED', 'Invalid provider management response');
  return reply;
}

export function createProviderGroupRemoteManage(sources: ProviderGroupRemoteManageSources) {
  const now = sources.now ?? Date.now, readOwnerKey = sources.ownerKey ?? activeOwnerScopeKey;
  const boundaryPending = sources.isBoundaryPending ?? isAppSessionBoundaryPending, rememberClipboard = sources.rememberClipboardText ?? rememberIssuedClipboardText;
  const db = getCurrentDbClientSnapshot() ?? throwIpcError('PRECONDITION_FAILED', 'Database authority is unavailable');
  const initialOwner = sources.readOwner();
  if (!initialOwner?.dataOwnerId || initialOwner.dataOwnerId !== db.userId) throwIpcError('PRECONDITION_FAILED', 'Active account authority is unavailable');
  const owner: HostIpcOwnerStamp = { dataOwnerId: initialOwner.dataOwnerId, ownerGeneration: initialOwner.ownerGeneration };
  const ownerScope = readOwnerKey();
  const lease: DeliveryLease = sources.sessionControl.current() ?? throwIpcError('PRECONDITION_FAILED', 'Session writer admission is required');
  if (lease.profile !== sources.sessionControl.profile) throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
  const shutdown = new AbortController(), recoveries = new Set<Promise<void>>();
  let nextGroupLocalRefreshAt = 0, refreshing: Promise<void> | null = null;
  const close = () => { if (shutdown.signal.aborted) return; shutdown.abort(); sources.lifetime.removeEventListener('abort', close); recoveries.clear(); };
  sources.lifetime.throwIfAborted();
  sources.lifetime.addEventListener('abort', close, { once: true });
  configureProviderShareApprovalWindows({ filePath: sources.approvalWindowsFile ?? (() => ownerScopedUserDataPath('provider-share-approval-windows.json')), scopeKey: () => readOwnerKey() });
  const failShare = (id: string, error?: unknown): never => { sources.invalidateCatalog?.(id); if (error !== undefined) throw error; return shareUnavailable(); };
  const activeShareRow = (shareId: string) => sources.shareGuest?.state() === 'confirmed' ? sources.shareGuest.list().find(item => item.shareId === shareId && item.status === 'active') : undefined;
  const needsDiscovery = (shareId: string) => !!sources.shareGuest && valid(assertRuntimeDeliverable) && (sources.shareGuest.isShareUnavailable?.(shareId) === true || !activeShareRow(shareId));

  function assertRuntimeDeliverable(): void {
    if (shutdown.signal.aborted || sources.lifetime.aborted) throwIpcError('PRECONDITION_FAILED', 'Provider management retired');
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Provider groups are local only');
    if (boundaryPending()) throwIpcError('PRECONDITION_FAILED', 'The account changed during provider management');
    const currentOwner = sources.readOwner();
    if (!currentOwner || !matchesHostIpcOwnerStamp(currentOwner, owner) || readOwnerKey() !== ownerScope) throwIpcError('OWNER_CHANGED', 'Active account changed');
    const currentDb = getCurrentDbClientSnapshot();
    if (!currentDb || currentDb.client !== db.client || currentDb.clientEpoch !== db.clientEpoch || currentDb.userId !== db.userId) throwIpcError('PRECONDITION_FAILED', 'Database authority changed');
    if (sources.sessionControl.current() !== lease || lease.profile !== sources.sessionControl.profile) throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
    admitted(() => (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease));
  }

  function captureRequestScope(ctx: ProviderGroupRemoteCaller, mode: 'read' | 'write') {
    assertRuntimeDeliverable();
    if (ctx.caller !== 'local' || !ctx.callerDocument || !ctx.assertCallerAuthorized || !ctx.registerReplyCheck || !ctx.onReplyFinished) throwIpcError('PERMISSION_DENIED', 'Local document required');
    if (!matchesHostIpcOwnerStamp(ctx.owner, owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    const holdGen = sources.holdGeneration();
    const docScope = sources.captureDocument(ctx, sources.readOwner, { assertCurrent: assertRuntimeDeliverable });
    if (!docScope || docScope.registration.document !== ctx.callerDocument || !matchesHostIpcOwnerStamp(docScope.registration.owner, owner)) throwIpcError('PRECONDITION_FAILED', 'Request document retired');
    const signal = AbortSignal.any([docScope.signal, shutdown.signal]);
    const deliverable = () => { ctx.signal.throwIfAborted(); assertRuntimeDeliverable(); docScope.assertCurrent(); };
    const writeLease = mode === 'write' ? admitted(() => captureSessionControlLease(sources.sessionControl, lease)) : null;
    const beforeCommit = () => {
      deliverable();
      docScope.assertBeforeCommit?.();
      admitted(() => (writeLease ? writeLease() : lease.assertCurrent()));
      if (sources.isProfileHeld() || sources.holdGeneration() !== holdGen) throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
    };
    (mode === 'write' ? beforeCommit : deliverable)();
    ctx.registerReplyCheck(() => valid(deliverable));
    return { deliverable, beforeCommit, signal, registerReplyCheck: ctx.registerReplyCheck };
  }

  function capturePeerAccess(deviceId: string) {
    const link = sources.deviceLink();
    if (!link) throw new DeviceLinkError('NOT_CONNECTED', 'device link unavailable');
    const closeEpoch = link.getRemoteLinkCloseEpoch(deviceId), remoteAccess = sources.captureRemoteAccess?.(deviceId), revocation = sources.revocation?.() ?? null;
    const captured = revocation ? revocation.capture(['device', deviceId] as const) : null;
    if (captured && captured.state !== 'current') throw new DeviceLinkRevocationError(captured);
    const assertCurrent = () => {
      if (sources.deviceLink() !== link || link.getRemoteLinkCloseEpoch(deviceId) !== closeEpoch) throwIpcError('PRECONDITION_FAILED', 'ACCESS_REVOKED: remote provider group connection changed');
      if (remoteAccess && !remoteAccess()) throwIpcError('PRECONDITION_FAILED', 'ACCESS_REVOKED: remote provider group access changed');
      if (revocation && captured) { if (sources.revocation?.() !== revocation) throwIpcError('PRECONDITION_FAILED', 'ACCESS_REVOKED: revocation authority changed'); revocation.assertCurrent(captured); }
    };
    assertCurrent();
    return { link, assertCurrent };
  }

  function captureShareRecovery(guard?: () => void): (agentDeviceIds: readonly string[]) => Promise<void> {
    const assertGuard = () => { assertRuntimeDeliverable(); guard?.(); }, delegated = sources.shareGuest?.captureGroupRecovery?.();
    return agentDeviceIds => {
      if (!valid(assertGuard) || !sources.shareGuest) return Promise.resolve();
      const run = delegated ? Promise.resolve().then(() => { assertGuard(); return delegated(agentDeviceIds); }) : (async () => {
        const missing = [...new Set(agentDeviceIds.map(parseProviderShareAgentDeviceId).filter((id): id is string => !!id && needsDiscovery(id)))];
        if (!missing.length || !valid(assertGuard)) return;
        if (now() >= nextGroupLocalRefreshAt) {
          nextGroupLocalRefreshAt = now() + GROUP_LOCAL_REFRESH_INTERVAL_MS;
          if (sources.shareGuest?.refresh) { const pending = sources.shareGuest.refresh('remote-group'); refreshing = pending; try { await pending; } finally { if (refreshing === pending) refreshing = null; } }
        } else if (refreshing) await refreshing;
        if (!valid(assertGuard)) return;
        const stillMissing = missing.filter(needsDiscovery);
        if (stillMissing.length && sources.shareGuest?.restoreCrossRegion) await sources.shareGuest.restoreCrossRegion(stillMissing);
      })();
      const tracked = run.catch(() => undefined);
      recoveries.add(tracked);
      return tracked.finally(() => { recoveries.delete(tracked); });
    };
  }
  async function awaitPendingRecoveries(signal: AbortSignal, assertCurrent: () => void): Promise<void> {
    if (!recoveries.size) return;
    const cancelled = Promise.withResolvers<void>(), onAbort = () => cancelled.resolve();
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    try { await Promise.race([Promise.allSettled([...recoveries]), cancelled.promise]); } finally { signal.removeEventListener('abort', onAbort); }
    assertCurrent();
  }
  function captureShareMemberAccess(agentDeviceId: string): (() => void) | undefined {
    const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
    if (!shareId) return undefined;
    assertRuntimeDeliverable();
    const { shareGuest: guest, shareDirectory: directory } = sources;
    if (!guest || !directory) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot reach shared computers yet');
    const row = activeShareRow(shareId) ?? failShare(agentDeviceId), epoch = guest.accessEpoch(shareId);
    let access: ReturnType<Pick<HostShareDirectory, 'captureShareGuestAccess'>['captureShareGuestAccess']>;
    try { access = directory.captureShareGuestAccess(shareId); } catch (e) { failShare(agentDeviceId, e); }
    return () => {
      assertRuntimeDeliverable();
      const current = activeShareRow(shareId);
      if (!current || current.memberId !== row.memberId || current.hostDeviceId !== row.hostDeviceId || guest.accessEpoch(shareId) !== epoch) failShare(agentDeviceId);
      try { access.assertCurrent(); } catch (e) { failShare(agentDeviceId, e); }
    };
  }
  async function invokePeer(invoke: ProviderGroupRemoteInvoke, deviceId: string, payload: unknown, preSend: () => void, assertDelivery: () => void): Promise<RemoteReply> {
    let response: RemoteReply;
    try { response = await invoke(deviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [payload], { preSend }); } catch (error) { assertDelivery(); throw error; }
    assertDelivery();
    return response;
  }
  async function finalizeView(raw: unknown, providerId: string, signal: AbortSignal, recover: ((ids: readonly string[]) => Promise<void>) | undefined, assertDelivery: () => void) {
    const remote = parseProviderGroupRemoteView(raw, providerId);
    recoverProviderGroupViewShares(remote, recover);
    const view = await markMembersUnreachableHere(remote, {
      async readDeviceCatalog(agentDeviceId: string): Promise<ProviderView[]> {
        assertDelivery();
        if (!isProviderShareAgentDeviceId(agentDeviceId)) { const views = await sources.readDeviceCatalog(agentDeviceId); assertDelivery(); return views; }
        await awaitPendingRecoveries(signal, assertDelivery);
        const assertShare = captureShareMemberAccess(agentDeviceId)!;
        try { const views = await sources.readDeviceCatalog(agentDeviceId); assertDelivery(); assertShare(); return views; } catch (error) { return failShare(agentDeviceId, error); }
      },
    }, sources.localDeviceId());
    assertDelivery();
    return view;
  }
  async function readSharedMember(agentDeviceId: string, args: unknown[], ctx: ProviderGroupRemoteCaller): Promise<InvokeResultPayload> {
    const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
    if (!shareId) throwIpcError('INVALID_PARAMS', 'Invalid shared computer identifier');
    const scope = captureRequestScope(ctx, 'read');
    await awaitPendingRecoveries(scope.signal, scope.deliverable);
    const assertShare = captureShareMemberAccess(agentDeviceId)!, assertCurrent = () => { scope.deliverable(); assertShare(); };
    scope.registerReplyCheck(() => valid(assertCurrent));
    try { const reply = await sources.shareDirectory!.readCatalog(shareId, args, { signal: scope.signal, assertCurrent }); assertCurrent(); return reply; }
    catch (error) { sources.invalidateCatalog?.(agentDeviceId); assertCurrent(); throw error; }
  }
  async function remoteView(raw: unknown, ctx: ProviderGroupRemoteCaller): Promise<ProviderGroupView> {
    const command = parseProviderGroupCommand(raw);
    if (command.action !== 'remote-view') throwIpcError('INVALID_PARAMS', 'remote-view command required');
    const scope = captureRequestScope(ctx, 'read'), peer = capturePeerAccess(command.deviceId);
    const assertDelivery = () => { scope.deliverable(); peer.assertCurrent(); };
    scope.registerReplyCheck(() => valid(assertDelivery));
    const response = await invokePeer(peer.link.invokeBackground ?? peer.link.invokeRemote, command.deviceId, { action: 'view', providerId: command.providerId, includeGuestSupport: true, ...(command.display ? { display: command.display } : {}) }, assertDelivery, assertDelivery);
    if (!response.ok) {
      if (response.error?.code === 'CHANNEL_NOT_ALLOWED') throwIpcError('UNSUPPORTED_CAPABILITY', 'the computer with the provider group does not support it');
      const message = response.error?.message ?? 'provider group request failed';
      throw Object.assign(new Error(/^\[[A-Z_]+\]/.test(message) ? message : `[REMOTE_AGENT_UNAVAILABLE] ${message}`), { code: response.error?.code });
    }
    return finalizeView(response.result, command.providerId, scope.signal, captureShareRecovery(assertDelivery), assertDelivery);
  }
  async function handleCreateLink(deviceId: string, providerId: string, reply: ProviderManagementReply, peer: ReturnType<typeof capturePeerAccess>, assertBeforeCommit: () => void, assertDelivery: () => void) {
    if (!providerId) throwIpcError('INVALID_PARAMS', 'providerId required');
    const created = reply.result as { link?: unknown; linkId?: unknown; expiresAt?: unknown } | null;
    if (created && created.linkId === undefined) throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote share links require an update on the provider computer and provider share server');
    if (!created || typeof created.link !== 'string' || !created.link || created.link.length > 4096 || typeof created.linkId !== 'string' || !LINK_ID_PATTERN.test(created.linkId) || typeof created.expiresAt !== 'string' || !Number.isFinite(Date.parse(created.expiresAt))) throwIpcError('PRECONDITION_FAILED', 'Invalid provider share link');
    const responseReceivedAt = now(), remoteRemaining = Math.max(0, Math.min(PROVIDER_SHARE_LINK_TTL_MS, Date.parse(created.expiresAt) - reply.respondedAt)), { linkId } = created, until = now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
    let committed = false, abortReason: unknown;
    const checkBeforeWrite = () => { try { assertBeforeCommit(); } catch (e) { abortReason = e; throw e; } };
    try {
      await updateProviderShareApprovalWindows(value => { checkBeforeWrite(); committed = true; return { ...value, watches: [...value.watches.filter(w => w.hostDeviceId !== deviceId || w.providerId !== providerId || w.linkId !== linkId), { hostDeviceId: deviceId, providerId, linkId, until }] }; }, () => (committed ? assertDelivery() : checkBeforeWrite()));
    } catch (error) { if (abortReason !== undefined) throw abortReason; throw error; }
    assertDelivery();
    const readInvoke = peer.link.invokeBackground ?? peer.link.invokeRemote;
    sources.onApprovalWatchRegistered?.({
      hostDeviceId: deviceId, providerId, linkId, until,
      readShares: async () => {
        const check = () => { assertRuntimeDeliverable(); peer.assertCurrent(); }, req: ProviderManagementRequest = { action: 'manage-share', command: { action: 'owned', range: '7d' } };
        check();
        const snapshot = unwrapManagementReply(req, await invokePeer(readInvoke, deviceId, req, check, check)).result as ProviderShareOwnerState | null;
        if (!snapshot?.ready || !Array.isArray(snapshot.shares)) throwIpcError('PRECONDITION_FAILED', 'Provider share snapshot is not available on the managing computer');
        return snapshot.shares;
      },
    });
    const expiresAt = new Date(now() + Math.max(0, remoteRemaining - Math.max(0, now() - responseReceivedAt))).toISOString();
    rememberClipboard(created.link, expiresAt);
    return { link: created.link, linkId, expiresAt };
  }
  async function remoteManage(raw: unknown, ctx: ProviderGroupRemoteCaller): Promise<unknown> {
    const command = parseProviderGroupCommand(raw);
    if (command.action !== 'remote-manage') throwIpcError('INVALID_PARAMS', 'remote-manage command required');
    const scope = captureRequestScope(ctx, 'write'), peer = capturePeerAccess(command.deviceId);
    const assertDelivery = () => { scope.deliverable(); peer.assertCurrent(); }, assertBeforeCommit = () => { scope.beforeCommit(); peer.assertCurrent(); };
    scope.registerReplyCheck(() => valid(assertDelivery));
    assertBeforeCommit();
    const recover = command.request.action === 'manage-group' && command.request.command.action !== 'candidates' ? captureShareRecovery(assertDelivery) : undefined;
    const reply = unwrapManagementReply(command.request, await invokePeer(peer.link.invokeRemote, command.deviceId, command.request, assertBeforeCommit, assertDelivery));
    if (command.request.action === 'manage-share' && command.request.command.action === 'create-link') return handleCreateLink(command.deviceId, command.request.command.providerId, reply, peer, assertBeforeCommit, assertDelivery);
    if (command.request.action === 'manage-share' && (command.request.command.action === 'approve' || command.request.command.action === 'reject')) { sources.forgetWatchedRequest?.(command.request.command.requestId); return reply.result; }
    if (command.request.action !== 'manage-group' || command.request.command.action === 'candidates') return reply.result;
    return finalizeView(reply.result, command.request.command.providerId, scope.signal, recover, assertDelivery);
  }
  const captureConnection = (deviceId: string) => capturePeerAccess(deviceId).assertCurrent;
  return { captureConnection, remoteManage, remoteView, readSharedMember, captureShareMemberAccess, captureShareRecovery, close };
}
