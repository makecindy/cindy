import type { IpcRenderer } from 'electron';
import type { LinkAcceptPayload } from '@cindy/device-link';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH } from '../shared/deviceLinkIpc';
import { extractRemoteOptionalReadMiss } from '../shared/ipcError';

const MAX_CACHED_PEERS = 256;
const MAX_UNMATCHED_OWN_CLOSE_TOKENS = 256;

const missingHandlerReads = new Set([
  'maker:remote-resources:list', 'local-db:history:query',
  'maker:schedule:list-sidebar-index-runs', 'maker:schedule:list',
  'maker:git-safety:get', 'model-groups:get',
]);

const scheduleReadyChannels = new Set([
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
]);

// `maker:model-context-limit:get` 在 `registerMakerIpcsAfterSplash` 才注册：
// 只记远端 `REMOTE_INVOKE_ALLOWLIST` 明确拒绝，不记冷启动期间的 `NOT_FOUND` 缺 handler。
// 下列周期读取（侧栏 PR 徽标与顶栏分支 60–90 秒、远程任务状态栏后台模式 15 秒，另加聚焦）在 Cindy Host 上
// 没有 handler：Host 按建链前定好的注册表答 `channel '<channel>' not allowed remotely`，旧桌面由 allowlist 答同一句。
// `local-db:sessions:get-many` 不在此列：Host 按请求形态放行，数组请求被拒是改走逐条读取的兼容信号。
const optionalReads = new Set([
  ...missingHandlerReads,
  'maker:model-context-limit:get',
  'git-context:get-for-session',
  'git-context:pr-refs:list',
  'git-context:pr-status',
  'git-context:mr-status',
  'maker:session-background-activity',
  'maker:session-background-tasks:list',
]);

interface PeerReads {
  missing: Map<string, string>;
  confirmed: Set<string>;
  version?: string;
  offer?: string;
}

type ProbeOutcome =
  | { kind: 'miss'; message: string }
  | { kind: 'confirmed' }
  | { kind: 'transient' }
  | { kind: 'invalidated' };

interface ActiveOp {
  readonly deviceId: string;
  readonly channel: string;
  readonly startedVersion: string | undefined;
  readonly startedOffer: string | undefined;
  readonly isProbe: boolean;
  invalidated: boolean;
}

interface ProbeEntry extends ActiveOp {
  readonly isProbe: true;
  readonly token: string;
  settled: boolean;
  outcome: ProbeOutcome | null;
  readonly waiters: Set<Waiter>;
}

interface Waiter {
  readonly deviceId: string;
  readonly channel: string;
  readonly originProbeToken: string;
  waitVersion: string | undefined;
  waitOffer: string | undefined;
  invalidated: boolean;
  cancelled: boolean;
  cancelError: Error | null;
  probe: ProbeEntry | null;
  resolveWait: ((outcome: ProbeOutcome) => void) | null;
  rejectWait: ((error: Error) => void) | null;
}

type OptionalReadProbeHint = { token?: string; followToken?: string };

interface OpenLinkEntry {
  readonly seq: number;
  readonly deviceId: string;
  readonly startedVersion: string | undefined;
  invalidated: boolean;
}

type BridgeIpc = Pick<IpcRenderer, 'invoke'> & { on: (...args: Parameters<IpcRenderer['on']>) => void };

function addToDeviceSet<T>(map: Map<string, Set<T>>, deviceId: string, item: T): void {
  let set = map.get(deviceId);
  if (!set) {
    set = new Set<T>();
    map.set(deviceId, set);
  }
  set.add(item);
}

function removeFromDeviceSet<T>(map: Map<string, Set<T>>, deviceId: string, item: T): void {
  const set = map.get(deviceId);
  if (!set) return;
  set.delete(item);
  if (set.size === 0) map.delete(deviceId);
}

function normalizeDeviceId(deviceId: string): string {
  return typeof deviceId === 'string' ? deviceId.trim() : '';
}

export function createRemoteReadBridge(ipc: BridgeIpc) {
  // Layer 1: 256-slot LRU caches holding ONLY settled capability state and versions.
  const peers = new Map<string, PeerReads>();
  const knownVersions = new Map<string, string>();

  // Layer 2: Active in-flight registries strictly cleaned up on settle/finally.
  // Decoupled from Layer 1 LRU eviction so in-flight probes, waiters, and closeLink
  // cancellations are never evicted by unrelated peer traffic.
  const inFlightProbes = new Map<string, Map<string, ProbeEntry>>();
  const activeOps = new Map<string, Set<ActiveOp>>();
  const activeWaiters = new Map<string, Set<Waiter>>();
  const activeOpenLinks = new Map<string, Set<OpenLinkEntry>>();
  const pendingLocalCloseTokens = new Map<string, Set<string>>();
  // Bounded LRU of our own CLOSE_LINK tokens whose webContents.send echo has not yet arrived.
  // Electron delivers invoke replies and webContents.send pushes on separate Mojo pipes, so our own
  // echo may arrive after closeLink() resolves; matching exact tokens avoids cancelling post-close
  // reads without ever swallowing foreign PEER_LINK_CLOSED broadcasts from other windows or main.
  const unmatchedOwnCloseTokens = new Map<string, string>();
  const bridgeId =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `bridge-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  let openLinkSeq = 0;
  let probeSeq = 0;
  let closeSeq = 0;

  function setLru<V>(cache: Map<string, V>, key: string, value: V, maxEntries = MAX_CACHED_PEERS): void {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= maxEntries) {
      cache.delete(cache.keys().next().value!);
    }
    cache.set(key, value);
  }

  function getPeer(deviceId: string): PeerReads | undefined {
    const existing = peers.get(deviceId);
    if (!existing) return undefined;
    peers.delete(deviceId);
    peers.set(deviceId, existing);
    return existing;
  }

  function ensurePeerForWrite(
    deviceId: string,
    startedVersion: string | undefined,
    startedOffer: string | undefined,
  ): PeerReads {
    const existing = getPeer(deviceId);
    if (existing) {
      if (existing.version === undefined && startedVersion !== undefined) existing.version = startedVersion;
      if (existing.offer === undefined && startedOffer !== undefined) existing.offer = startedOffer;
      return existing;
    }
    const peer: PeerReads = {
      missing: new Map<string, string>(),
      confirmed: new Set<string>(),
      version: knownVersions.get(deviceId) ?? startedVersion,
      offer: startedOffer,
    };
    setLru(peers, deviceId, peer);
    return peer;
  }

  function recordMiss(
    deviceId: string, channel: string, message: string,
    startedVersion: string | undefined, startedOffer: string | undefined,
  ): void {
    const peer = ensurePeerForWrite(deviceId, startedVersion, startedOffer);
    peer.confirmed.delete(channel);
    peer.missing.set(channel, message);
  }

  function recordConfirmed(
    deviceId: string, channel: string,
    startedVersion: string | undefined, startedOffer: string | undefined,
  ): void {
    const peer = ensurePeerForWrite(deviceId, startedVersion, startedOffer);
    peer.missing.delete(channel);
    peer.confirmed.add(channel);
  }

  function setInFlightProbe(probe: ProbeEntry): void {
    let byChannel = inFlightProbes.get(probe.deviceId);
    if (!byChannel) {
      byChannel = new Map<string, ProbeEntry>();
      inFlightProbes.set(probe.deviceId, byChannel);
    }
    byChannel.set(probe.channel, probe);
  }

  function removeInFlightProbe(probe: ProbeEntry): void {
    const byChannel = inFlightProbes.get(probe.deviceId);
    if (!byChannel || byChannel.get(probe.channel) !== probe) return;
    byChannel.delete(probe.channel);
    if (byChannel.size === 0) inFlightProbes.delete(probe.deviceId);
  }

  function invalidateOpenLinksForDevice(deviceId: string, predicate: (entry: OpenLinkEntry) => boolean): void {
    const entries = activeOpenLinks.get(deviceId);
    if (!entries) return;
    for (const entry of [...entries]) {
      if (predicate(entry)) {
        entry.invalidated = true;
        entries.delete(entry);
      }
    }
    if (entries.size === 0) activeOpenLinks.delete(deviceId);
  }

  function unregisterWaiter(waiter: Waiter): void {
    if (waiter.probe) {
      waiter.probe.waiters.delete(waiter);
      waiter.probe = null;
    }
    waiter.resolveWait = null;
    waiter.rejectWait = null;
    removeFromDeviceSet(activeWaiters, waiter.deviceId, waiter);
  }

  function cancelWaiter(waiter: Waiter, error: Error): void {
    if (waiter.cancelled) return;
    waiter.cancelled = true;
    waiter.cancelError = error;
    if (waiter.probe) waiter.probe.waiters.delete(waiter);
    const rejectWait = waiter.rejectWait;
    waiter.probe = null;
    waiter.resolveWait = null;
    waiter.rejectWait = null;
    rejectWait?.(error);
  }

  function cancelWaitersForDevice(deviceId: string, error: Error): void {
    const set = activeWaiters.get(deviceId);
    if (!set) return;
    activeWaiters.delete(deviceId);
    for (const waiter of [...set]) cancelWaiter(waiter, error);
  }

  function cancelAllWaiters(error: Error): void {
    const sets = [...activeWaiters.values()];
    activeWaiters.clear();
    for (const set of sets) {
      for (const waiter of [...set]) cancelWaiter(waiter, error);
    }
  }

  function settleProbe(probe: ProbeEntry, outcome: ProbeOutcome): void {
    if (probe.settled) return;
    probe.settled = true;
    probe.outcome = outcome;
    removeInFlightProbe(probe);
    const waiters = [...probe.waiters];
    probe.waiters.clear();
    for (const waiter of waiters) waiter.resolveWait?.(outcome);
  }

  function invalidateOp(op: ActiveOp): void {
    op.invalidated = true;
    if (op.isProbe) settleProbe(op as ProbeEntry, { kind: 'invalidated' });
  }

  function invalidateOpsAndWaitersForDevice(
    deviceId: string,
    matchOp: (op: ActiveOp) => boolean,
    matchWaiter: (waiter: Waiter) => boolean,
  ): void {
    const ops = activeOps.get(deviceId);
    if (ops) {
      for (const op of [...ops]) {
        if (matchOp(op)) invalidateOp(op);
      }
    }
    const waiters = activeWaiters.get(deviceId);
    if (waiters) {
      for (const waiter of waiters) {
        if (matchWaiter(waiter)) waiter.invalidated = true;
      }
    }
  }

  function forgetPeer(deviceId: string): void {
    peers.delete(deviceId);
    knownVersions.delete(deviceId);
    invalidateOpenLinksForDevice(deviceId, () => true);
    invalidateOpsAndWaitersForDevice(deviceId, () => true, () => true);
  }

  function forgetAll(): void {
    peers.clear();
    knownVersions.clear();
    for (const entries of activeOpenLinks.values()) {
      for (const entry of entries) entry.invalidated = true;
    }
    activeOpenLinks.clear();
    for (const ops of [...activeOps.values()]) {
      for (const op of [...ops]) invalidateOp(op);
    }
    for (const waiters of activeWaiters.values()) {
      for (const waiter of waiters) waiter.invalidated = true;
    }
  }

  function waitForProbe(waiter: Waiter, probe: ProbeEntry): Promise<ProbeOutcome> {
    if (waiter.cancelled) return Promise.reject(waiter.cancelError!);
    if (probe.settled) return Promise.resolve(probe.outcome!);
    return new Promise<ProbeOutcome>((resolve, reject) => {
      waiter.probe = probe;
      waiter.waitVersion = probe.startedVersion;
      waiter.waitOffer = probe.startedOffer;
      waiter.resolveWait = (outcome) => {
        waiter.probe = null;
        waiter.resolveWait = null;
        waiter.rejectWait = null;
        resolve(outcome);
      };
      waiter.rejectWait = (error) => {
        waiter.probe = null;
        waiter.resolveWait = null;
        waiter.rejectWait = null;
        reject(error);
      };
      probe.waiters.add(waiter);
    });
  }

  async function runConfirmedSend(
    deviceId: string, channel: string, send: () => Promise<unknown>,
    startedVersion: string | undefined, startedOffer: string | undefined,
  ): Promise<unknown> {
    const op: ActiveOp = {
      deviceId, channel, startedVersion, startedOffer, isProbe: false, invalidated: false,
    };
    addToDeviceSet(activeOps, deviceId, op);
    try {
      const result = await send();
      if (!op.invalidated) recordConfirmed(deviceId, channel, op.startedVersion, op.startedOffer);
      return result;
    } catch (error) {
      if (!op.invalidated) {
        const remembered = extractRemoteOptionalReadMiss(error, channel, {
          allowMissingHandler: missingHandlerReads.has(channel),
        });
        if (remembered) recordMiss(deviceId, channel, remembered, op.startedVersion, op.startedOffer);
      }
      throw error;
    } finally {
      removeFromDeviceSet(activeOps, deviceId, op);
    }
  }

  async function runProbeLeader(
    deviceId: string, channel: string, send: (probeToken: string) => Promise<unknown>,
    startedVersion: string | undefined, startedOffer: string | undefined,
  ): Promise<unknown> {
    const token = `${bridgeId}:${++probeSeq}`;
    const probe: ProbeEntry = {
      deviceId, channel, startedVersion, startedOffer,
      isProbe: true, token, invalidated: false, settled: false, outcome: null, waiters: new Set<Waiter>(),
    };
    addToDeviceSet(activeOps, deviceId, probe);
    setInFlightProbe(probe);
    try {
      const result = await send(token);
      if (!probe.invalidated) {
        recordConfirmed(deviceId, channel, probe.startedVersion, probe.startedOffer);
        settleProbe(probe, { kind: 'confirmed' });
      } else {
        settleProbe(probe, { kind: 'invalidated' });
      }
      return result;
    } catch (error) {
      if (!probe.invalidated) {
        const remembered = extractRemoteOptionalReadMiss(error, channel, {
          allowMissingHandler: missingHandlerReads.has(channel),
        });
        if (remembered) {
          recordMiss(deviceId, channel, remembered, probe.startedVersion, probe.startedOffer);
          settleProbe(probe, { kind: 'miss', message: remembered });
        } else {
          settleProbe(probe, { kind: 'transient' });
        }
      } else {
        settleProbe(probe, { kind: 'invalidated' });
      }
      throw error;
    } finally {
      removeFromDeviceSet(activeOps, deviceId, probe);
      if (!probe.settled) settleProbe(probe, { kind: 'transient' });
    }
  }

  function observe(): void {
    for (const event of [DEVICE_LINK_PUSH.PEER_LINK_RESET, DEVICE_LINK_PUSH.PEER_LINK_REOPENED]) {
      ipc.on(event, (_event, payload) => {
        const key = normalizeDeviceId(payload?.deviceId);
        if (key) forgetPeer(key);
      });
    }
    ipc.on(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, (_event, payload) => {
      const key = normalizeDeviceId(payload?.deviceId);
      if (!key) return;
      const closeToken = typeof payload?.closeToken === 'string' ? payload.closeToken : undefined;
      if (closeToken && unmatchedOwnCloseTokens.get(closeToken) === key) {
        unmatchedOwnCloseTokens.delete(closeToken);
        removeFromDeviceSet(pendingLocalCloseTokens, key, closeToken);
        return;
      }
      const pending = pendingLocalCloseTokens.get(key);
      if (pending && pending.size > 0) {
        // Main -> renderer push IPC is FIFO: any non-matching PEER_LINK_CLOSED arriving while
        // our own CLOSE_LINK RPC is still in flight occurred strictly before our local closeLink
        // (which already cancelled all pre-close waiters synchronously) and must not cancel post-close reads.
        return;
      }
      cancelWaitersForDevice(
        key,
        new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting for capability probe'),
      );
      forgetPeer(key);
    });
    ipc.on(DEVICE_LINK_PUSH.ACCESS_REVOKED, (_event, payload) => {
      const key = normalizeDeviceId(payload?.deviceId);
      if (!key) return;
      cancelWaitersForDevice(
        key,
        new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked while waiting for capability probe'),
      );
      forgetPeer(key);
    });
    ipc.on(DEVICE_LINK_PUSH.CONTROL_TARGET_CHANGED, (_event, payload) => {
      const key = normalizeDeviceId(payload?.deviceId);
      if (!key) return;
      if (payload.enabled === false) {
        cancelWaitersForDevice(
          key,
          new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally'),
        );
      }
      forgetPeer(key);
    });
    ipc.on(DEVICE_LINK_PUSH.PRESENCE_CHANGED, (_event, payload) => {
      const key = normalizeDeviceId(payload?.deviceId);
      if (!key) return;
      const { online, remoteControlEnabled, appVersion } = payload;
      if (!online || remoteControlEnabled === false) {
        forgetPeer(key);
        return;
      }
      if (typeof appVersion !== 'string') return;
      setLru(knownVersions, key, appVersion);
      const peer = peers.get(key);
      if (peer && peer.version !== appVersion) {
        setLru(peers, key, {
          missing: new Map<string, string>(),
          confirmed: new Set<string>(),
          version: appVersion,
        });
      }
      invalidateOpenLinksForDevice(key, (entry) => entry.startedVersion !== appVersion);
      invalidateOpsAndWaitersForDevice(
        key,
        (op) => op.startedVersion !== appVersion,
        (waiter) => waiter.waitVersion !== appVersion,
      );
    });
    ipc.on(DEVICE_LINK_PUSH.STATUS_CHANGED, (_event, payload) => {
      const changedKey = normalizeDeviceId(payload?.dataPathChangedDeviceId);
      if (changedKey) {
        forgetPeer(changedKey);
      } else if (payload?.status !== 'online') {
        forgetAll();
      }
    });
    ipc.on(DEVICE_LINK_PUSH.REMOTE_PUSH, (_event, payload) => {
      if (!payload || payload.channel !== 'maker:schedule:event' || payload.payload?.type !== 'ready') return;
      const key = normalizeDeviceId(payload.deviceId);
      if (!key) return;
      const peer = getPeer(key);
      if (peer) {
        for (const ch of scheduleReadyChannels) peer.missing.delete(ch);
      }
      invalidateOpsAndWaitersForDevice(
        key,
        (op) => scheduleReadyChannels.has(op.channel),
        (waiter) => scheduleReadyChannels.has(waiter.channel),
      );
    });
    for (const event of ['auth:state-change', 'auth:session-expired', DEVICE_LINK_PUSH.OWNERSHIP_CHANGED]) {
      ipc.on(event, () => {
        cancelAllWaiters(new Error('[DEVICE_LINK_NOT_CONNECTED] session changed while waiting for capability probe'));
        forgetAll();
      });
    }
  }

  // Presence can arrive before the first read or openLink call.
  observe();

  return {
    async openLink(deviceId: string): Promise<LinkAcceptPayload> {
      const key = normalizeDeviceId(deviceId);
      if (!key) return ipc.invoke(DEVICE_LINK_INVOKE.OPEN_LINK, { deviceId });
      const existingAtStart = peers.get(key);
      const startedVersion = existingAtStart ? existingAtStart.version : knownVersions.get(key);
      const openEntry: OpenLinkEntry = {
        seq: ++openLinkSeq,
        deviceId: key,
        startedVersion,
        invalidated: false,
      };
      addToDeviceSet(activeOpenLinks, key, openEntry);
      try {
        const accepted: LinkAcceptPayload = await ipc.invoke(DEVICE_LINK_INVOKE.OPEN_LINK, { deviceId });
        if (openEntry.invalidated) return accepted;
        invalidateOpenLinksForDevice(key, (entry) => entry.seq < openEntry.seq);
        const offer = JSON.stringify([
          accepted.allowlistHash,
          Array.isArray(accepted.capabilities) ? [...accepted.capabilities].sort() : [],
        ]);
        if (typeof accepted.appVersion === 'string') setLru(knownVersions, key, accepted.appVersion);
        const currentPeer = getPeer(key);
        if (!currentPeer || currentPeer.version !== accepted.appVersion || currentPeer.offer !== offer) {
          setLru(peers, key, {
            missing: new Map<string, string>(),
            confirmed: new Set<string>(),
            version: accepted.appVersion,
            offer,
          });
        }
        invalidateOpsAndWaitersForDevice(
          key,
          (op) => op.startedVersion !== accepted.appVersion || op.startedOffer !== offer,
          (waiter) => waiter.waitVersion !== accepted.appVersion || waiter.waitOffer !== offer,
        );
        return accepted;
      } finally {
        removeFromDeviceSet(activeOpenLinks, key, openEntry);
      }
    },
    closeLink(deviceId: string): Promise<{ ok: true }> {
      const key = normalizeDeviceId(deviceId);
      if (!key) return ipc.invoke(DEVICE_LINK_INVOKE.CLOSE_LINK, { deviceId });
      cancelWaitersForDevice(
        key,
        new Error('[DEVICE_LINK_NOT_CONNECTED] link closed while waiting for capability probe'),
      );
      forgetPeer(key);
      const closeToken = `${bridgeId}:c:${++closeSeq}`;
      addToDeviceSet(pendingLocalCloseTokens, key, closeToken);
      setLru(unmatchedOwnCloseTokens, closeToken, key, MAX_UNMATCHED_OWN_CLOSE_TOKENS);
      let result: Promise<unknown>;
      try {
        result = ipc.invoke(DEVICE_LINK_INVOKE.CLOSE_LINK, { deviceId, closeToken });
      } catch (error) {
        unmatchedOwnCloseTokens.delete(closeToken);
        removeFromDeviceSet(pendingLocalCloseTokens, key, closeToken);
        return Promise.reject(error);
      }
      return Promise.resolve(result)
        .catch((error) => {
          unmatchedOwnCloseTokens.delete(closeToken);
          throw error;
        })
        .finally(() => {
          removeFromDeviceSet(pendingLocalCloseTokens, key, closeToken);
        }) as Promise<{ ok: true }>;
    },
    async invoke(
      deviceId: string,
      channel: string,
      args: unknown[],
      scheduling?: { background?: boolean; requireStructuredHistoryMiss?: boolean },
    ): Promise<unknown> {
      const sendWithProbe = (optionalReadProbe?: OptionalReadProbeHint) => {
        const mergedScheduling = optionalReadProbe
          ? { ...(scheduling ?? {}), optionalReadProbe }
          : scheduling;
        return ipc.invoke(DEVICE_LINK_INVOKE.INVOKE, {
          deviceId,
          channel,
          args,
          ...(mergedScheduling ? { scheduling: mergedScheduling } : {}),
        });
      };
      const key = normalizeDeviceId(deviceId);
      if (!key || !optionalReads.has(channel)) return sendWithProbe();

      let waiter: Waiter | null = null;
      try {
        while (true) {
          if (waiter?.cancelled) throw waiter.cancelError!;

          const peer = getPeer(key);
          const missing = peer?.missing.get(channel);
          if (missing) throw new Error(missing);

          if (peer?.confirmed.has(channel)) {
            const followToken = waiter?.originProbeToken;
            if (waiter) {
              unregisterWaiter(waiter);
              waiter = null;
            }
            return await runConfirmedSend(
              key,
              channel,
              () => sendWithProbe(followToken ? { followToken } : undefined),
              peer.version,
              peer.offer,
            );
          }

          const existingProbe = inFlightProbes.get(key)?.get(channel);
          if (existingProbe) {
            if (!waiter) {
              waiter = {
                deviceId: key, channel,
                originProbeToken: existingProbe.token,
                waitVersion: existingProbe.startedVersion, waitOffer: existingProbe.startedOffer,
                invalidated: false, cancelled: false, cancelError: null,
                probe: null, resolveWait: null, rejectWait: null,
              };
              addToDeviceSet(activeWaiters, key, waiter);
            }
            waiter.invalidated = false;
            const outcome = await waitForProbe(waiter, existingProbe);
            if (waiter.cancelled) throw waiter.cancelError!;
            if (outcome.kind === 'miss' && !waiter.invalidated) throw new Error(outcome.message);
            if (outcome.kind === 'confirmed' && !waiter.invalidated) {
              const currentPeer = getPeer(key);
              const startedVersion = currentPeer ? currentPeer.version : (knownVersions.get(key) ?? existingProbe.startedVersion);
              const startedOffer = currentPeer ? currentPeer.offer : existingProbe.startedOffer;
              const followToken = waiter.originProbeToken;
              unregisterWaiter(waiter);
              waiter = null;
              return await runConfirmedSend(
                key,
                channel,
                () => sendWithProbe({ followToken }),
                startedVersion,
                startedOffer,
              );
            }
            continue;
          }

          const followToken = waiter?.originProbeToken;
          if (waiter) {
            unregisterWaiter(waiter);
            waiter = null;
          }
          const startedVersion = peer ? peer.version : knownVersions.get(key);
          const startedOffer = peer?.offer;
          return await runProbeLeader(
            key,
            channel,
            (token) => sendWithProbe(followToken ? { token, followToken } : { token }),
            startedVersion,
            startedOffer,
          );
        }
      } finally {
        if (waiter) {
          unregisterWaiter(waiter);
          waiter = null;
        }
      }
    },
  };
}
