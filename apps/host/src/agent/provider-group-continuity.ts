import {
  CATALOG_SOURCE_PUSH_CHANNELS,
  MetadataContinuityReader,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  PROVIDER_SHARE_GROUP_STATUS_REQUEST,
  REMOTE_CATALOG_FRESH_MS,
  mayRereadInterruptedCatalog,
  readProviderMetadataContinuity,
  type InvokeResultPayload,
  type MetadataContinuityScope,
} from '@cindy/device-link';
import {
  isProviderMetadataCapabilityRefusal,
  isProviderMetadataDenial,
  isProviderMetadataNotReady,
  isTemporaryProviderMetadataFailure,
} from '../../../desktop/src/main/device-link/providerMetadataFailureCore.js';
import { MODEL_CATALOG_READ_CHANNELS } from '../../../desktop/src/shared/controlledModelCatalog.js';
import { DEVICE_LINK_PUSH } from '../../../desktop/src/shared/deviceLinkIpc.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';

const READ_CHANNELS = new Set<string>(MODEL_CATALOG_READ_CHANNELS);
const FRESH_WINDOW_CHANNELS = new Set<string>(['maker:provider:list', 'maker:get-capabilities', 'maker:list-available-agents']);
const TARGET_CAP = 1024;

class ProviderMetadataBudgetExpiredError extends Error {
  constructor() { super('Provider metadata budget expired'); }
}

class ProviderMetadataFailureError extends Error {
  readonly code: string;
  readonly payload: Extract<InvokeResultPayload, { ok: false }>;
  constructor(payload: Extract<InvokeResultPayload, { ok: false }>) {
    super(payload.error.message);
    this.name = 'ProviderMetadataFailureError';
    this.code = payload.error.code;
    this.payload = payload;
  }
}

function metadataRead(channel: string, args: unknown[]): { freshEligible: boolean } | null {
  if (READ_CHANNELS.has(channel)) {
    const options = args.length === 1 ? args[0] : undefined;
    const shareGroupStatus = channel === 'maker:provider:list' && !!options && typeof options === 'object'
      && !Array.isArray(options) && (options as Record<string, unknown>)[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true;
    return { freshEligible: FRESH_WINDOW_CHANNELS.has(channel) && !shareGroupStatus };
  }
  if (channel === PROVIDER_GROUP_REMOTE_CHANNEL && args.length === 1 && !!args[0] && typeof args[0] === 'object'
    && (args[0] as { action?: unknown }).action === 'view') return { freshEligible: false };
  return null;
}

export interface HostContinuityLink {
  getRemoteLinkCloseEpoch(deviceId: string): number;
}

export interface HostProviderGroupContinuityDeps {
  ownerKey(): string;
  isBoundaryPending(): boolean;
  deviceLinkEndpoint(): string | undefined;
  deviceLink(): HostContinuityLink | null;
  onReadDenied?(deviceId: string): void;
}

export interface HostContinuityRead {
  deviceId: string;
  link: HostContinuityLink;
  channel: string;
  args: unknown[];
  ownFreshness?: boolean;
  allowed(): boolean;
  request(): Promise<InvokeResultPayload>;
}

type TargetEvent =
  | { kind: 'revoked' }
  | { kind: 'source-changed' }
  | { kind: 'read-failed'; error: unknown; authorized: () => boolean; live?: true };

export function createHostProviderGroupContinuity(deps: HostProviderGroupContinuityDeps) {
  const reader = new MetadataContinuityReader({ retryable: isTemporaryProviderMetadataFailure });
  let generation = 0;
  let owner: string | undefined;
  const targets = new Map<string, { permission: number; source: number; closeEpoch?: number }>();
  const keysByTarget = new Map<string, Set<string>>();
  const linkIds = new WeakMap<object, number>();
  let nextLinkId = 0;

  function linkId(link: HostContinuityLink): number {
    let id = linkIds.get(link);
    if (id === undefined) linkIds.set(link, id = ++nextLinkId);
    return id;
  }

  function clearAll(): void {
    generation += 1;
    reader.clear();
    targets.clear();
    keysByTarget.clear();
  }

  function syncOwner(): void {
    const current = deps.ownerKey();
    if (owner !== current) {
      owner = current;
      clearAll();
    }
  }

  function target(deviceId: string) {
    let entry = targets.get(deviceId);
    if (!entry) {
      if (targets.size >= TARGET_CAP) clearAll();
      entry = { permission: 0, source: 0 };
      targets.set(deviceId, entry);
    }
    return entry;
  }

  function dropSnapshots(deviceId: string): void {
    for (const key of keysByTarget.get(deviceId) ?? []) reader.invalidate({ key } as MetadataContinuityScope);
    keysByTarget.delete(deviceId);
  }

  function settleTarget(deviceId: string, event: TargetEvent): void {
    const entry = targets.get(deviceId);
    if (event.kind === 'source-changed') {
      if (entry) entry.source += 1;
      return;
    }
    if (event.kind === 'read-failed') {
      if (!event.authorized()) return;
      if (!isProviderMetadataDenial(event.error)) {
        if (!event.live && !(event.error instanceof ProviderMetadataBudgetExpiredError)
          && !isTemporaryProviderMetadataFailure(event.error)
          && !isProviderMetadataCapabilityRefusal(event.error)
          && !isProviderMetadataNotReady(event.error)) {
          dropSnapshots(deviceId);
        }
        return;
      }
    }
    if (entry) entry.permission += 1;
    dropSnapshots(deviceId);
    if (event.kind === 'read-failed') deps.onReadDenied?.(deviceId);
  }

  function syncCloseEpoch(deviceId: string, link: HostContinuityLink): number {
    const epoch = link.getRemoteLinkCloseEpoch(deviceId);
    const entry = target(deviceId);
    if (entry.closeEpoch !== undefined && entry.closeEpoch !== epoch) settleTarget(deviceId, { kind: 'revoked' });
    entry.closeEpoch = epoch;
    return epoch;
  }

  function trackSnapshot(deviceId: string, key: string): void {
    let keys = keysByTarget.get(deviceId);
    if (!keys) keysByTarget.set(deviceId, keys = new Set());
    for (const old of keys) {
      if (old === key) continue;
      reader.invalidate({ key: old } as MetadataContinuityScope);
      keys.delete(old);
    }
    keys.add(key);
  }

  function scope(read: HostContinuityRead, closeEpoch: number, ignoreSource: boolean): MetadataContinuityScope & { authorized(): boolean } {
    const capturedOwner = deps.ownerKey();
    const endpoint = deps.deviceLinkEndpoint();
    const capturedGeneration = generation;
    const { permission, source } = target(read.deviceId);
    const key = JSON.stringify([capturedOwner, endpoint ?? null, capturedGeneration, read.deviceId, linkId(read.link), permission, source]);
    const still = (withSource: boolean): boolean => {
      const now = targets.get(read.deviceId);
      if (deps.isBoundaryPending() || deps.ownerKey() !== capturedOwner || deps.deviceLinkEndpoint() !== endpoint
        || generation !== capturedGeneration || deps.deviceLink() !== read.link
        || read.link.getRemoteLinkCloseEpoch(read.deviceId) !== closeEpoch
        || now?.permission !== permission || (withSource && now.source !== source)) return false;
      try { return read.allowed(); } catch { return false; }
    };
    return {
      key,
      signalingAvailable: () => true,
      current: () => still(!ignoreSource),
      authorized: () => still(false),
    };
  }

  async function readOnce(read: HostContinuityRead, closeEpoch: number, freshEligible: boolean): Promise<InvokeResultPayload> {
    const captured = scope(read, closeEpoch, false);
    trackSnapshot(read.deviceId, captured.key);
    captured.remainingTrustMs = (value: unknown): number => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
      return readProviderMetadataContinuity(value)?.remainingMs ?? 0;
    };
    if (freshEligible && !read.ownFreshness) captured.freshForMs = REMOTE_CATALOG_FRESH_MS;
    const resource = JSON.stringify([read.channel, read.args]);
    try {
      const result = await reader.read(captured, resource, async () => {
        try {
          const reply = await read.request();
          if (!reply.ok) {
            throw new ProviderMetadataFailureError(reply);
          }
          const forwarded = readProviderMetadataContinuity(reply.result);
          if (forwarded && forwarded.remainingMs <= 0) throw new ProviderMetadataBudgetExpiredError();
          return reply.result;
        } catch (error) {
          settleTarget(read.deviceId, { kind: 'read-failed', error, authorized: captured.authorized });
          throw error;
        }
      });
      const value = result.value;
      const forwarded = value && typeof value === 'object' && !Array.isArray(value)
        ? readProviderMetadataContinuity(value) : undefined;
      if (!result.stale && !forwarded && value && typeof value === 'object' && !Array.isArray(value)) {
        reader.invalidate(captured, resource);
      }
      return { ok: true, result: forwarded && value && typeof value === 'object' && !Array.isArray(value)
        ? { ...value, providerContinuity: { stale: result.stale
          || (value as { providerContinuity?: { stale?: unknown } }).providerContinuity?.stale === true,
        remainingMs: result.remainingMs } } : value };
    } catch (error) {
      if (error instanceof ProviderMetadataFailureError) return error.payload;
      throw error;
    }
  }

  return {
    applies: (channel: string, args: unknown[]) => metadataRead(channel, args) !== null,
    async readLive(read: HostContinuityRead): Promise<InvokeResultPayload> {
      if (!metadataRead(read.channel, read.args)) return read.request();
      syncOwner();
      const captured = scope(read, syncCloseEpoch(read.deviceId, read.link), true);
      const settleFailure = (error: unknown) =>
        settleTarget(read.deviceId, { kind: 'read-failed', error, authorized: captured.authorized, live: true });
      let reply: InvokeResultPayload;
      try {
        reply = await read.request();
      } catch (error) {
        settleFailure(error);
        throw error;
      }
      if (!reply.ok) settleFailure(reply.error);
      else if (!captured.authorized()) throw new Error('Metadata scope changed');
      return reply;
    },
    async read(read: HostContinuityRead): Promise<InvokeResultPayload> {
      syncOwner();
      const resolved = metadataRead(read.channel, read.args);
      if (!resolved) return read.request();
      const closeEpoch = syncCloseEpoch(read.deviceId, read.link);
      const permissionScope = scope(read, closeEpoch, true);
      const sourceAt = () => targets.get(read.deviceId)?.source;
      const startedAt = performance.now();
      for (let interruptions = 1; ; interruptions += 1) {
        const originalSource = sourceAt();
        try {
          return await readOnce(read, closeEpoch, resolved.freshEligible);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'Metadata scope changed') throw error;
          if (!permissionScope.current() || sourceAt() === originalSource
            || !mayRereadInterruptedCatalog(interruptions, performance.now() - startedAt)) throw error;
        }
      }
    },
    onPush(deviceId: string, channel: string): void {
      if (channel === DEVICE_LINK_PUSH.ACCESS_REVOKED) settleTarget(deviceId, { kind: 'revoked' });
      else if (CATALOG_SOURCE_PUSH_CHANNELS.has(channel)) settleTarget(deviceId, { kind: 'source-changed' });
    },
    onLinkClosed(deviceId: string, link: HostContinuityLink): void {
      if (deps.deviceLink() !== link || !targets.has(deviceId)) return;
      syncOwner();
      syncCloseEpoch(deviceId, link);
    },
    captureAccess(deviceId: string): () => boolean {
      syncOwner();
      const link = deps.deviceLink();
      if (link) syncCloseEpoch(deviceId, link);
      else target(deviceId);
      return captureReplyIdentity(
        deps.isBoundaryPending,
        deps.ownerKey,
        deps.deviceLink,
        () => link?.getRemoteLinkCloseEpoch(deviceId),
        () => generation,
        () => targets.get(deviceId)?.permission,
      );
    },
    generation: () => {
      syncOwner();
      return generation;
    },
  };
}
