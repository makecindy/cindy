import { randomUUID } from 'node:crypto';
import type {
  ProviderShareInvitation, ProviderShareLinkPreview, ProviderShareOwned, ProviderShareReceived, ProviderShareRequestState,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import { PROVIDER_SHARE_IPC } from '../../../../desktop/src/shared/providerShare.js';
import type { ProviderShareApprovalWindows } from '../../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import type { ProviderShareWatchedRequest, ProviderShareWatchedSnapshot } from '../../../../desktop/src/main/device-link/providerShareHost.js';
import { providerShareInvitationNotifyKey } from '../../../../desktop/src/main/device-link/providerShareInvitationNotifyCore.js';
import type { ProviderShareReshareRecord } from '../../../../desktop/src/main/device-link/providerShareReshareStore.js';
import type { ProviderShareHostPush, ProviderShareNotice }
  from '../../../../desktop/src/main/host-window-adapters/providerShareWindowPushCore.js';

type Unsubscribe = () => void;

export interface ShareEventsReceived {
  list: readonly ProviderShareReceived[];
  invitations?: readonly ProviderShareInvitation[];
  confirmed: boolean;
  sequence: number;
}

export interface ShareEventsSources {
  generation(): string | null;
  ownerStamp(): DataOwnerPushStamp | null;
  owned(): readonly ProviderShareOwned[] | null;
  received(): ShareEventsReceived | null;
  onOwnedChanged(listener: () => void): Unsubscribe;
  onReceivedChanged(listener: () => void): Unsubscribe;
  windows(): ProviderShareApprovalWindows | null;
  publish(channel: string, push: ProviderShareHostPush, owner: DataOwnerPushStamp): void;
  now(): number;
  epoch?: string;
  limit?: number;
}

interface OwnerState {
  key: string;
  requests: Set<string>;
  quiet: Set<string>;
  watchedSeen: Set<string>;
  watched: Map<string, ProviderShareWatchedRequest>;
  settled: Set<string>;
  reshares: Set<string>;
  invitations: Set<string>;
  owned?: string;
  received?: string;
}

interface Context {
  generation: string;
  owner: DataOwnerPushStamp;
  state: OwnerState;
}

function quietFor(windows: ProviderShareApprovalWindows | null, providerId: string, linkId: string | undefined, now: number) {
  if (!windows) return false;
  if (linkId) return (windows.quietLinks ?? []).some(item => item.providerId === providerId && item.linkId === linkId && item.until > now);
  return Object.hasOwn(windows.quietUntil, providerId) && windows.quietUntil[providerId] > now;
}

const ownerKey = (owner: DataOwnerPushStamp | null) =>
  owner?.dataOwnerId ? JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]) : null;

export function createShareEvents(sources: ShareEventsSources) {
  const epoch = sources.epoch ?? randomUUID();
  const limit = sources.limit ?? 4096;
  let seq = 0;
  let state: OwnerState | null = null;
  let shown: { key: string; generation: string; owner: DataOwnerPushStamp } | null = null;
  let stopped = true;
  let detach: Unsubscribe[] = [];

  const remember = (set: Set<string>, id: string) => {
    set.add(id);
    while (set.size > limit) set.delete(set.values().next().value!);
  };

  function emit(channel: string, event: unknown, owner: DataOwnerPushStamp, notice?: ProviderShareNotice): boolean {
    if (stopped || ownerKey(sources.ownerStamp()) !== ownerKey(owner)) return false;
    seq += 1;
    try {
      sources.publish(channel, { v: 1, epoch, seq, event, ...(notice ? { notice } : {}) }, owner);
      return true;
    } catch {
      return false;
    }
  }

  function retire(): void {
    const last = shown;
    if (stopped || !last || sources.generation() === last.generation) return;
    shown = null;
    if (ownerKey(sources.ownerStamp()) !== last.key) return;
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null, last.owner);
    emit(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [], last.owner);
  }

  function context(): Context | null {
    if (stopped) return null;
    retire();
    const generation = sources.generation(), stamp = sources.ownerStamp(), key = ownerKey(stamp);
    if (!generation || !stamp || !key) return null;
    if (state?.key !== key) {
      state = {
        key,
        requests: new Set(),
        quiet: new Set(),
        watchedSeen: new Set(),
        watched: new Map(),
        settled: new Set(),
        reshares: new Set(),
        invitations: new Set(),
      };
    }
    const owner = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
    if (shown?.generation !== generation || shown.key !== key) shown = { key, generation, owner };
    return { generation, owner, state };
  }

  function send(ctx: Context, channel: string, event: unknown, notice?: ProviderShareNotice): boolean {
    if (state !== ctx.state || sources.generation() !== ctx.generation) return false;
    return emit(channel, event, ctx.owner, notice);
  }

  function observeOwned(): void {
    const ctx = context();
    const shares = ctx && sources.owned();
    if (!ctx || !shares) return;
    const windows = sources.windows(), now = sources.now(), pending = new Set<string>();
    for (const share of shares) {
      for (const request of share.requests) {
        pending.add(request.requestId);
        if (ctx.state.requests.has(request.requestId)) continue;
        const quiet = quietFor(windows, share.providerId, request.linkId, now);
        const event = {
          request, share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel },
          ...(quiet ? { quiet: true as const } : {}),
        };
        const notice = quiet ? undefined
          : { kind: 'request' as const, name: request.displayName, provider: share.providerLabel, providerId: share.providerId };
        if (!send(ctx, PROVIDER_SHARE_IPC.REQUESTED, structuredClone(event), notice)) continue;
        remember(ctx.state.requests, request.requestId);
        if (quiet) ctx.state.quiet.add(request.requestId);
      }
    }
    for (const requestId of ctx.state.quiet) if (!pending.has(requestId)) ctx.state.quiet.delete(requestId);
    const fingerprint = JSON.stringify([ctx.generation, shares]);
    if (ctx.state.owned === fingerprint) return;
    if (send(ctx, PROVIDER_SHARE_IPC.OWNED_CHANGED, null)) ctx.state.owned = fingerprint;
  }

  function observeReceived(): void {
    const ctx = context();
    const received = ctx && sources.received();
    if (!ctx || !received || received.sequence < 1) return;
    const invitations = received.invitations ?? [];
    if (!received.confirmed && !received.list.length && !invitations.length) return;
    const unseenInvitations = invitations.filter(invitation => !ctx.state.invitations.has(providerShareInvitationNotifyKey(invitation)));
    const notice: ProviderShareNotice | undefined = unseenInvitations.length === 1
      ? { kind: 'invitation', name: unseenInvitations[0]!.owner.displayName, provider: unseenInvitations[0]!.providerLabel }
      : unseenInvitations.length > 1
        ? { kind: 'invitation-multiple', name: '', provider: '', count: Math.min(unseenInvitations.length, 10_000) }
        : undefined;
    const fingerprint = JSON.stringify([ctx.generation, received.list, invitations, received.confirmed]);
    if (ctx.state.received === fingerprint && !notice) return;
    if (!send(ctx, PROVIDER_SHARE_IPC.RECEIVED_CHANGED, structuredClone(received.list), notice)) return;
    ctx.state.received = fingerprint;
    for (const invitation of unseenInvitations) {
      remember(ctx.state.invitations, providerShareInvitationNotifyKey(invitation));
    }
  }

  function bound(): (() => Context | null) {
    const pinned = context();
    return () => {
      const ctx = pinned && context();
      return ctx && ctx.generation === pinned.generation && ctx.state === pinned.state ? ctx : null;
    };
  }

  function settled(ctx: Context, request: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): boolean {
    const key = JSON.stringify([request.requestId, request.status]);
    if (ctx.state.settled.has(key)) return false;
    const notice = request.status === 'approved' || request.status === 'rejected'
      ? { kind: request.status, name: preview?.owner.displayName ?? '', provider: preview?.providerLabel ?? '' } : undefined;
    if (!send(ctx, PROVIDER_SHARE_IPC.SETTLED, structuredClone({ state: request, preview }), notice)) return false;
    remember(ctx.state.settled, key);
    return true;
  }

  function reshareRequested(records: readonly ProviderShareReshareRecord[]): boolean {
    const ctx = context();
    if (!ctx || !send(ctx, PROVIDER_SHARE_IPC.OWNED_CHANGED, null)) return false;
    const fresh = records.filter(record => !ctx.state.reshares.has(record.id));
    const first = fresh[0];
    if (!first) return false;
    const share = sources.owned()?.find(item => item.shareId === first.shareId);
    const owner = share?.members.find(member => member.memberId === first.memberId)?.displayName ?? '';
    const notice = share
      ? { kind: 'reshare' as const, owner, name: first.name, provider: share.providerLabel, providerId: share.providerId } : undefined;
    if (!send(ctx, PROVIDER_SHARE_IPC.RESHARE_REQUESTED, null, notice)) return false;
    for (const record of fresh) remember(ctx.state.reshares, record.id);
    return true;
  }

  function observeWatched(ctx: Context, hostDeviceId: string, shares: readonly ProviderShareWatchedSnapshot[]): void {
    const present = new Set(shares.flatMap(share => share.requests.map(request => request.requestId)));
    for (const [requestId, item] of ctx.state.watched) {
      if (item.hostDeviceId === hostDeviceId && !present.has(requestId)) ctx.state.watched.delete(requestId);
    }
    const now = sources.now();
    const watches = (sources.windows()?.watches ?? []).filter(watch => watch.hostDeviceId === hostDeviceId && watch.until > now);
    for (const share of shares) {
      const live = watches.filter(watch => watch.providerId === share.providerId);
      for (const request of share.requests) {
        if (!live.some(watch => watch.linkId === request.linkId) || ctx.state.watchedSeen.has(request.requestId)) continue;
        const item: ProviderShareWatchedRequest = {
          request, share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel }, hostDeviceId,
        };
        const notice = { kind: 'watched-request' as const, name: request.displayName, provider: share.providerLabel };
        if (!send(ctx, PROVIDER_SHARE_IPC.REQUESTED, structuredClone(item), notice)) continue;
        remember(ctx.state.watchedSeen, request.requestId);
        ctx.state.watched.set(request.requestId, item);
      }
    }
  }

  const live = () => (context() ? state : null);

  return {
    start(): void {
      if (!stopped) return;
      stopped = false;
      detach = [sources.onOwnedChanged(observeOwned), sources.onReceivedChanged(observeReceived)];
      observeOwned();
      observeReceived();
    },
    stop(): void {
      stopped = true;
      for (const off of detach.splice(0)) off();
      if (state) { state.owned = undefined; state.received = undefined; }
      shown = null;
    },
    guestEventsFor(current: () => boolean) {
      const key = ownerKey(sources.ownerStamp());
      return {
        settled(request: ProviderShareRequestState, preview: ProviderShareLinkPreview | null): void {
          if (!key || !current() || ownerKey(sources.ownerStamp()) !== key) return;
          const ctx = context();
          if (ctx?.state.key === key) settled(ctx, request, preview);
        },
      };
    },
    reshare: { requested: reshareRequested, changed: () => { const ctx = context(); return !!ctx && send(ctx, PROVIDER_SHARE_IPC.OWNED_CHANGED, null); } },
    watchedObserver() {
      const pinned = bound();
      return (hostDeviceId: string, shares: readonly ProviderShareWatchedSnapshot[]): void => {
        const ctx = pinned();
        if (ctx) observeWatched(ctx, hostDeviceId, shares);
      };
    },
    forgetWatched: (requestId: string) => { live()?.watched.delete(requestId); },
    quietRequestIds: (): string[] => [...live()?.quiet ?? []],
    watchedRequests: (): ProviderShareWatchedRequest[] => structuredClone([...live()?.watched.values() ?? []]),
  };
}

export type ShareEvents = ReturnType<typeof createShareEvents>;
