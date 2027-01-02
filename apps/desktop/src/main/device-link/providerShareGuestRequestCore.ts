import { parseAgentNetSharingInvitation } from '@cindy/agent-net';
import type {
  ProviderShareAcceptResult,
  ProviderShareInvitationIntent,
  ProviderShareLinkPreview,
  ProviderShareReceived,
  ProviderShareRequestState,
} from '@cindy/device-link';

import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { ProviderShareGuestPendingRequest, ProviderShareGuestSession } from './providerShareGuestCore.js';
import { requiredText } from './providerShareManagementRuntimeCore.js';

type Region = 'cn' | 'global';

export const PROVIDER_SHARE_GUEST_REQUEST_ACTIONS = [
  'preview', 'send-request', 'get-request', 'withdraw', 'accept-invitation', 'leave', 'set-credential-consent',
] as const;

export type ProviderShareGuestRequestAction = typeof PROVIDER_SHARE_GUEST_REQUEST_ACTIONS[number];

export type ProviderShareGuestRequestCommand =
  | { action: 'preview' | 'send-request'; link: string }
  | { action: 'get-request' | 'withdraw'; requestId: string }
  | { action: 'accept-invitation'; memberId: string }
  | { action: 'leave'; memberId: string }
  | { action: 'set-credential-consent'; shareId: string; skip: boolean };

export function isProviderShareGuestRequestAction(action: unknown): action is ProviderShareGuestRequestAction {
  return (PROVIDER_SHARE_GUEST_REQUEST_ACTIONS as readonly unknown[]).includes(action);
}

export function parseProviderShareGuestRequestCommand(value: Readonly<Record<string, unknown>>): ProviderShareGuestRequestCommand {
  switch (value.action) {
    case 'preview':
    case 'send-request':
      return { action: value.action, link: requiredText(value.link, 'link', 4096) };
    case 'get-request':
    case 'withdraw':
      return { action: value.action, requestId: requiredText(value.requestId, 'requestId', 128) };
    case 'accept-invitation':
      return parseProviderShareAcceptInvitationCommand(value);
    case 'leave':
      return { action: 'leave', memberId: requiredText(value.memberId, 'memberId', 128) };
    case 'set-credential-consent':
      if (typeof value.skip !== 'boolean') throwIpcError('INVALID_PARAMS', 'skip is required');
      return { action: 'set-credential-consent', shareId: requiredText(value.shareId, 'shareId', 128), skip: value.skip };
    default:
      return throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

export function parseProviderShareAcceptInvitationCommand(
  value: Readonly<Record<string, unknown>>,
): { action: 'accept-invitation'; memberId: string } {
  return { action: 'accept-invitation', memberId: requiredText(value.memberId, 'memberId', 128) };
}

export interface ProviderShareGuestRequestApi {
  preview(invitation: string): Promise<ProviderShareLinkPreview>;
  sendRequest(invitation: string, identityCard: string): Promise<ProviderShareRequestState>;
}

export interface ProviderShareGuestResolvedLink {
  invitation: string;
  region: Region | null;
  api?: ProviderShareGuestRequestApi;
  identityCard?: string;
}

export interface ProviderShareGuestRequestSources {
  session(): ProviderShareGuestSession;
  resolveLink(link: string | ProviderShareInvitationIntent): Promise<ProviderShareGuestResolvedLink>;
  api: ProviderShareGuestRequestApi & {
    getRequest(requestId: string): Promise<ProviderShareRequestState>;
    withdraw(requestId: string): Promise<void>;
    acceptInvitation?(memberId: string): Promise<ProviderShareAcceptResult>;
    leave(memberId: string): Promise<void>;
  };
  identityCard(invitation: string): Promise<string>;
  crossRegion: {
    preview(region: Region, invitation: string): Promise<ProviderShareLinkPreview>;
    sendRequest(region: Region, invitation: string): Promise<{ state: ProviderShareRequestState; requestToken: string }>;
    getRequest(region: Region, requestId: string, requestToken: string): Promise<ProviderShareRequestState>;
    withdraw(region: Region, requestId: string, requestToken: string): Promise<void>;
    leave(memberId: string, onLeft: () => void): Promise<boolean>;
    refresh(region: Region): Promise<void>;
    waitForReceived(): Promise<boolean>;
  };
  refreshReceived(reason: string): Promise<void>;
  refreshReceivedAfterCurrent(reason: string): Promise<void>;
  prefs: {
    withLeave?(shareId: string, leave: () => Promise<void>): Promise<void>;
    forget(shareId: string, guard: () => void): Promise<void>;
    setCredentialConsent(shareId: string, region: Region, skip: boolean, guard: () => void): Promise<void>;
    credentialConsentSkipped(shareId: string): boolean;
  };
  findReceivedShare(shareId: string, options?: { confirmedOnly?: true }): ProviderShareReceived | null | undefined;
  directoryRegion(share: ProviderShareReceived): Region;
  remoteStatuses?: ProviderShareGuestRemoteStatuses;
  pollMs?: number;
  warn?(message: string, meta: Record<string, unknown>): void;
}

interface RemoteShareStatus {
  controllers: Set<string>;
  status: ProviderShareRequestState['status'];
  retireAt: number;
}

export type ProviderShareGuestRemoteStatuses = WeakMap<ProviderShareGuestSession['pending'], Map<string, RemoteShareStatus>>;

export function createProviderShareGuestRemoteStatuses(): ProviderShareGuestRemoteStatuses {
  return new WeakMap();
}

const REQUEST_POLL_MS = 4_000;

function accountChanged(): never {
  throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
}

function noGuard(): void {}

export function createProviderShareGuestRequests(sources: ProviderShareGuestRequestSources) {
  const pollMs = sources.pollMs ?? REQUEST_POLL_MS;

  function live(session: ProviderShareGuestSession, guard: () => void) {
    if (!session.current()) accountChanged();
    guard();
  }

  async function handleMembershipError(session: ProviderShareGuestSession, error: unknown): Promise<never> {
    if (isIpcError(error) && error.code === 'PROVIDER_SHARE_ALREADY_MEMBER') {
      if (session.current()) await session.refreshMembership();
      if (!session.current()) accountChanged();
    }
    throw error;
  }

  async function preview(link: string | ProviderShareInvitationIntent, guard: () => void = noGuard): Promise<ProviderShareLinkPreview> {
    const session = sources.session();
    const resolved = await sources.resolveLink(link);
    live(session, guard);
    if (resolved.region) return sources.crossRegion.preview(resolved.region, resolved.invitation);
    return (resolved.api ?? sources.api).preview(resolved.invitation).catch(error => handleMembershipError(session, error));
  }

  const remoteShareStatuses = sources.remoteStatuses ?? createProviderShareGuestRemoteStatuses();
  const REMOTE_SHARE_STATUS_LIMIT = 64;
  const REMOTE_SHARE_STATUS_GRACE_MS = 60_000;

  function syncRemoteStatus(session: ProviderShareGuestSession, requestId: string, status: ProviderShareRequestState['status']): void {
    const remote = remoteShareStatuses.get(session.pending)?.get(requestId);
    if (remote) remote.status = status;
  }

  function trackRemoteStatus(session: ProviderShareGuestSession, state: ProviderShareRequestState, controller: string): void {
    const requests = remoteShareStatuses.get(session.pending) ?? new Map<string, RemoteShareStatus>();
    for (const [id, entry] of requests) {
      if (entry.retireAt <= Date.now()) requests.delete(id);
    }
    const previous = requests.get(state.requestId);
    if (!previous && requests.size >= REMOTE_SHARE_STATUS_LIMIT) {
      const oldest = requests.keys().next().value;
      if (oldest !== undefined) requests.delete(oldest);
    }
    requests.set(state.requestId, {
      controllers: (previous?.controllers ?? new Set()).add(controller),
      status: state.status,
      retireAt: Date.parse(state.expiresAt) + REMOTE_SHARE_STATUS_GRACE_MS,
    });
    remoteShareStatuses.set(session.pending, requests);
  }

  async function receiveRemote(
    raw: { operation?: unknown; link?: unknown; requestId?: unknown },
    controller = '',
    guard: () => void = noGuard,
  ) {
    const { operation, link, requestId } = raw;
    if (operation === 'status') {
      if (typeof requestId !== 'string' || !requestId || requestId.length > 128) {
        throwIpcError('INVALID_PARAMS', 'Invalid share request');
      }
      const rt = sources.session();
      const entry = remoteShareStatuses.get(rt.pending)?.get(requestId);
      return { status: rt.current() && entry?.controllers.has(controller) && entry.retireAt > Date.now()
        ? entry.status : 'unknown' };
    }
    if ((operation !== 'preview' && operation !== 'accept') || typeof link !== 'string' || !link.trim() || link.length > 8192) {
      throwIpcError('INVALID_PARAMS', 'Invalid share invitation');
    }
    const rt = sources.session();
    try {
      if (operation === 'preview') {
        const result = await preview(link, guard);
        if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
        if (result.state !== 'unused') return { status: 'invalid' };
        return { status: 'preview', owner: result.owner.displayName, provider: result.providerLabel };
      }
      const result = await sendRequest(link, guard, controller);
      if (!rt.current()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
      if (result.status !== 'pending') return { status: result.status };
      return { status: 'pending', pairingCode: result.pairingCode, requestId: result.requestId, expiresAt: result.expiresAt };
    } catch (error) {
      if (rt.current() && isIpcError(error)) {
        switch (error.code) {
          case 'PROVIDER_SHARE_ALREADY_MEMBER': {
            const shareId = parseAgentNetSharingInvitation(link, 'provider-share')?.receipt.resourceId;
            const share = shareId && sources.findReceivedShare(shareId, { confirmedOnly: true });
            return { status: 'member', ...(share ? { memberStatus: share.status } : {}) };
          }
          case 'PROVIDER_SHARE_SELF': return { status: 'self' };
          case 'PROVIDER_SHARE_LINK_EXPIRED':
          case 'PROVIDER_SHARE_LINK_USED':
          case 'NOT_FOUND':
          case 'INVALID_PARAMS': return { status: 'invalid' };
        }
      }
      if (rt.current() && !(error instanceof Error && error.name === 'AbortError')) {
        sources.warn?.('remote provider share failed', { operation, code: isIpcError(error) ? error.code : 'INTERNAL' });
      }
      throwIpcError('SHARE_UNAVAILABLE', 'Could not receive provider share');
    }
  }

  function settle(
    session: ProviderShareGuestSession, requestId: string, entry: ProviderShareGuestPendingRequest,
    state: ProviderShareRequestState,
  ): void {
    if (!session.active() || session.pending.get(requestId) !== entry) return;
    if (!session.current()) {
      poll(session, requestId, entry, state);
      return;
    }
    session.pending.delete(requestId);
    syncRemoteStatus(session, requestId, state.status);
    session.settled(state, entry.preview);
  }

  function poll(
    session: ProviderShareGuestSession, requestId: string, entry: ProviderShareGuestPendingRequest,
    confirmedState?: ProviderShareRequestState,
  ): void {
    const isTracked = () => session.active() && session.pending.get(requestId) === entry;
    if (!isTracked()) return;
    entry.timer = setTimeout(() => {
      void (async () => {
        if (!isTracked()) return;
        entry.timer = null;
        if (!session.current()) {
          poll(session, requestId, entry, confirmedState);
          return;
        }
        try {
          const state = confirmedState ?? (entry.cross
            ? await sources.crossRegion.getRequest(entry.cross.region, requestId, entry.cross.requestToken)
            : await sources.api.getRequest(requestId));
          if (!isTracked()) return;
          if (!session.current()) {
            poll(session, requestId, entry, confirmedState);
            return;
          }
          entry.state = state;
          if (state.status === 'pending') {
            poll(session, requestId, entry);
            return;
          }
          if (!confirmedState && state.status === 'approved') {
            try {
              if (entry.cross) await sources.crossRegion.refresh(entry.cross.region);
              else await sources.refreshReceived('approved');
            } catch {
              sources.warn?.('provider share approval refresh failed', {});
            }
          }
          settle(session, requestId, entry, state);
        } catch (error) {
          sources.warn?.('provider share request status failed', { error: error instanceof Error ? error.message : String(error) });
          poll(session, requestId, entry, confirmedState);
        }
      })();
    }, pollMs);
    (entry.timer as { unref?: () => void }).unref?.();
  }

  function send(link: string | ProviderShareInvitationIntent, guard: () => void = noGuard): Promise<ProviderShareRequestState> {
    return sendRequest(link, guard, null);
  }

  async function sendRequest(
    link: string | ProviderShareInvitationIntent, guard: () => void, controller: string | null,
  ): Promise<ProviderShareRequestState> {
    const requestedLocally = controller === null;
    const session = sources.session();
    const resolved = await sources.resolveLink(link);
    live(session, guard);
    const { invitation, region } = resolved;
    let state: ProviderShareRequestState;
    let cross: ProviderShareGuestPendingRequest['cross'] = null;
    let linkPreview: ProviderShareLinkPreview | null;
    if (region) {
      linkPreview = await sources.crossRegion.preview(region, invitation).catch(() => null);
      live(session, guard);
      const sent = await sources.crossRegion.sendRequest(region, invitation);
      state = sent.state;
      cross = { region, requestToken: sent.requestToken };
    } else {
      const api = resolved.api ?? sources.api;
      linkPreview = await api.preview(invitation).catch(() => null);
      live(session, guard);
      const card = resolved.identityCard ?? await sources.identityCard(invitation);
      live(session, guard);
      state = await api.sendRequest(invitation, card).catch(error => handleMembershipError(session, error));
    }
    if (!session.current()) accountChanged();
    const previous = session.pending.get(state.requestId);
    if (previous?.timer) clearTimeout(previous.timer);
    session.pending.delete(state.requestId);
    syncRemoteStatus(session, state.requestId, state.status);
    const entry: ProviderShareGuestPendingRequest = {
      state, preview: linkPreview ?? previous?.preview ?? null, timer: null, cross,
      requestedLocally: requestedLocally || previous?.requestedLocally === true,
    };
    if (state.status === 'pending') {
      session.pending.set(state.requestId, entry);
      if (controller !== null) trackRemoteStatus(session, state, controller);
      poll(session, state.requestId, entry);
      return state;
    }
    const notifyDesktop = !requestedLocally && entry.requestedLocally;
    if (notifyDesktop) session.pending.set(state.requestId, entry);
    if (state.status === 'approved') {
      if (region) await sources.crossRegion.refresh(region).catch(() => undefined);
      else await sources.refreshReceived('approved').catch(() => undefined);
    }
    if (notifyDesktop) settle(session, state.requestId, entry, state);
    if (!session.current()) accountChanged();
    return state;
  }

  async function get(requestId: string): Promise<ProviderShareRequestState> {
    const session = sources.session();
    const local = session.pending.get(requestId);
    if (local?.cross) {
      local.state = await sources.crossRegion.getRequest(local.cross.region, requestId, local.cross.requestToken);
      return local.state;
    }
    const state = await sources.api.getRequest(requestId);
    if (local) local.state = state;
    return state;
  }

  async function withdraw(requestId: string, guard: () => void = noGuard): Promise<void> {
    const session = sources.session();
    const pending = session.pending.get(requestId);
    guard();
    if (pending?.cross) await sources.crossRegion.withdraw(pending.cross.region, requestId, pending.cross.requestToken);
    else await sources.api.withdraw(requestId);
    if (session.pending.get(requestId) !== pending) return;
    if (pending?.timer) clearTimeout(pending.timer);
    session.pending.delete(requestId);
    syncRemoteStatus(session, requestId, 'withdrawn');
  }

  async function leave(memberId: string, guard: () => void = noGuard): Promise<void> {
    const session = sources.session();
    let shareId = session.shareOfMember(memberId);
    if (!shareId) {
      await sources.refreshReceivedAfterCurrent('leave-lookup');
      if (!session.current()) accountChanged();
      guard();
      shareId = session.shareOfMember(memberId);
    }
    if (!shareId) {
      const crossReady = await sources.crossRegion.waitForReceived();
      if (!session.current()) accountChanged();
      guard();
      shareId = session.shareOfMember(memberId);
      if (!shareId && !crossReady) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
      if (!shareId) throwIpcError('NOT_FOUND', 'Could not verify which provider share to leave');
    }
    const departedShareId = shareId;
    live(session, guard);
    const leaveReceived = () => leaveReceivedShare(session, departedShareId, memberId, guard);
    return sources.prefs.withLeave ? sources.prefs.withLeave(departedShareId, leaveReceived) : leaveReceived();
  }

  async function leaveReceivedShare(
    session: ProviderShareGuestSession,
    departedShareId: string,
    memberId: string,
    guard: () => void,
  ): Promise<void> {
    try {
      await sources.prefs.forget(departedShareId, guard);
    } catch (error) {
      if (isIpcError(error) && error.code !== 'INTERNAL') throw error;
      throwIpcError('INTERNAL', 'Failed to save provider share credential consent');
    }
    live(session, guard);
    let left = false;
    const noteLeft = () => {
      if (left) return;
      left = true;
      session.noteLeft(departedShareId, memberId);
    };
    const crossRegion = await sources.crossRegion.leave(memberId, noteLeft);
    let refreshed: Promise<void> | undefined;
    let changed: Promise<void> | void = undefined;
    if (!crossRegion) {
      live(session, guard);
      await sources.api.leave(memberId);
      noteLeft();
      if (session.current()) {
        changed = session.dropMember(memberId);
        refreshed = sources.refreshReceived('left');
      }
    } else noteLeft();
    await Promise.all([changed, refreshed]);
  }

  async function setCredentialConsent(shareId: string, skip: boolean, guard: () => void = noGuard): Promise<{ skip: boolean }> {
    const share = sources.findReceivedShare(shareId);
    if (!share) throwIpcError('NOT_FOUND', 'This shared provider is no longer available');
    guard();
    try {
      await sources.prefs.setCredentialConsent(shareId, sources.directoryRegion(share), skip, guard);
    } catch (error) {
      if (isIpcError(error)) throw error;
      throwIpcError('INTERNAL', 'Failed to save provider share credential consent');
    }
    return { skip: sources.prefs.credentialConsentSkipped(shareId) };
  }

  async function acceptInvitation(memberId: string, guard: () => void = noGuard): Promise<ProviderShareAcceptResult> {
    const session = sources.session();
    live(session, guard);
    if (!sources.api.acceptInvitation) {
      throwIpcError('INVALID_PARAMS', 'Invitation acceptance is not available');
    }
    const result = await sources.api.acceptInvitation(memberId);
    if (session.current()) {
      const changed = session.dropInvitation?.(memberId);
      const refreshed = sources.refreshReceivedAfterCurrent('accepted-invitation').catch(() => undefined);
      await Promise.all([changed, refreshed]);
    }
    return result;
  }

  async function execute(command: ProviderShareGuestRequestCommand, guard: () => void = noGuard): Promise<unknown> {
    switch (command.action) {
      case 'preview':
        return preview(command.link, guard);
      case 'send-request':
        return send(command.link, guard);
      case 'get-request':
        return get(command.requestId);
      case 'withdraw':
        await withdraw(command.requestId, guard);
        return { ok: true };
      case 'accept-invitation':
        return acceptInvitation(command.memberId, guard);
      case 'leave':
        await leave(command.memberId, guard);
        return { ok: true };
      case 'set-credential-consent':
        return setCredentialConsent(command.shareId, command.skip, guard);
    }
  }

  return { preview, send, get, withdraw, acceptInvitation, leave, setCredentialConsent, execute, receiveRemote };
}

export type ProviderShareGuestRequests = ReturnType<typeof createProviderShareGuestRequests>;
