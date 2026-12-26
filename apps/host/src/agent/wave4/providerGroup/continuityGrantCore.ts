import { isProviderAccessDeniedError, parseRemoteAgentCaps, PROVIDER_GROUP_REMOTE_CHANNEL, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { isTemporaryProviderMetadataFailure } from '../../../../../desktop/src/main/device-link/providerMetadataFailureCore.js';
import type { ProviderGroupRemoteHandlerDeps } from '../../../../../desktop/src/main/provider-group/remoteHandler.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import { GROUP_CONTINUITY_MS, parseGroupContinuityAck, type GroupContinuityGrant } from '../../../../../desktop/src/shared/providerGroupContinuity.js';

export const PROVIDER_GROUP_CONTINUITY_GRANT_NOTES = {
  gate: '属主一侧的续接授权：每一次真正写出（能力探测、核验旧授权、发续接授权）都在 preSend 里现核路由（属主、hold 代次、未 hold、链接纪元、分组指纹与代次、远端许可）和这次入站请求的 assertBeforeCommit，任何一项不过就不写出。',
  late: '迟到回复：发出后才变的情况（hold、换属主、断线、写权丢失、等待超时被放弃、被别的请求取代）一律撤回已发授权，不进缓存、不回给对端。',
  cache: '缓存：已备授权按属主、hold 代次、路由与分组指纹捕获，任一变化后不再复用，下次准备时作废并撤回；复用前先向执行电脑核验，返回前再过一次本请求的门禁。传输必须关闭结果缓存，避免旧回包冒充新确认。',
  retire: '撤回只能由发出授权的属主决定：调 revoke 的那一刻属主键必须还是发出时的，之后链接打开、排队再写出时不再复核属主，撤回只会收窄权限，同账号由链接自己核。hold 开始时调 invalidateAll 立刻撤回全部已发授权；换属主要在属主键变化之前调 invalidateAll（或 close），属主键变了之后才发现的旧授权不再撤回，只能等执行电脑按期限过期（最长 30 分钟）。',
  refuse: '缺依赖（本机设备号、传输、能力）一律不给续接信息，pick 照常走但不带 continuity。',
} as const;

export const PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS = 40_000;
export const PROVIDER_GROUP_CONTINUITY_WAIT_MS = 2_000;
const PREPARED_LIMIT = 512;
const UNSUPPORTED_LIMIT = 512;

export interface ProviderGroupContinuityGate {
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertBeforeSend(): void;
}

type PrepareContinuity = NonNullable<ProviderGroupRemoteHandlerDeps['prepareContinuity']>;
export type ProviderGroupContinuityPickRequest = Parameters<PrepareContinuity>[1];
export type ProviderGroupContinuityOffer = Awaited<ReturnType<PrepareContinuity>>;
export type ProviderGroupContinuityPrepare = (
  controller: string, request: ProviderGroupContinuityPickRequest, member: ProviderGroupMember, gate: ProviderGroupContinuityGate,
) => Promise<ProviderGroupContinuityOffer>;

export interface ProviderGroupContinuityReply {
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

export interface ProviderGroupContinuityWait {
  readonly done: Promise<void>;
  cancel(): void;
}

export interface ProviderGroupContinuityGrantPorts {
  selfDeviceId(): string | null;
  ownerKey(): string;
  holdGeneration(): number;
  isProfileHeld(): boolean;
  readGroup(group: string): ProviderGroupConfig | null;
  isRemoteAllowed(group: string): boolean;
  isScopedPeer(deviceId: string): boolean;
  captureRoute(controller: string, target: string, group: string): () => boolean;
  captureDevice(deviceId: string): () => boolean;
  fastPolicyRequired(group: string): boolean;
  invoke(target: string, channel: string, args: unknown[], preSend: () => void): Promise<ProviderGroupContinuityReply>;
  wall(): number;
  mono(): number;
  newId(): string;
  wait(ms: number): ProviderGroupContinuityWait;
}

interface Row {
  owner: string;
  controller: string;
  target: string;
  grant: GroupContinuityGrant;
  fingerprint: string;
  wall: number;
  mono: number;
  missing?: true;
  current(): boolean;
}

type Attempt = { row?: Row; transient?: true; refused?: true };
type Flight = { group: string; controller: string; target: string; promise: Promise<Attempt> };

class GateRefused extends Error {}

const errorCode = (error: unknown): string | undefined => {
  const row = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  const message = typeof error === 'string' ? error : typeof row.message === 'string' ? row.message : '';
  return typeof row.code === 'string' && row.code !== 'IPC_ERROR' ? row.code : /^\[([A-Z0-9_]+)\]/.exec(message)?.[1];
};
const transientFailure = (error: unknown): boolean => {
  if (error instanceof GateRefused) return true;
  const code = errorCode(error);
  return isTemporaryProviderMetadataFailure(error) || code === 'REMOTE_AGENT_UNAVAILABLE' || code === 'UNAVAILABLE';
};
const unsupportedFailure = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'REMOTE_AGENT_UNSUPPORTED' || code === 'REMOTE_AGENT_PEER_TOO_OLD' || code === 'UNSUPPORTED_CAPABILITY';
};
const replyError = (reply: ProviderGroupContinuityReply): Error =>
  Object.assign(new Error(reply.error?.message ?? 'continuity request failed'), { code: reply.error?.code });

export function createProviderGroupContinuityGrants(ports: ProviderGroupContinuityGrantPorts) {
  let closed = false;
  const prepared = new Map<string, Row>();
  const preparing = new Map<string, Flight>();
  const generations = new Map<string, number>();
  const unsupported = new Map<string, { wall: number; mono: number; owner: string; alive(): boolean }>();
  const generation = (group: string) => generations.get(group) ?? 0;
  const expired = (row: { wall: number; mono: number }) => ports.wall() >= row.wall || ports.mono() >= row.mono;
  const passes = (gate: ProviderGroupContinuityGate) => { try { gate.assertBeforeSend(); return true; } catch { return false; } };

  function revoke(row: Pick<Row, 'owner' | 'target' | 'grant'>) {
    if (row.owner !== ports.ownerKey()) return;
    void ports.invoke(row.target, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'continuity-revoke', id: row.grant.id }], () => {}).catch(() => undefined);
  }

  function invalidatePrepared(key: string, previous: Row | undefined) {
    if (!previous || prepared.get(key) !== previous) return;
    prepared.delete(key);
    revoke(previous);
  }

  async function race<T>(work: Promise<T>): Promise<{ value: T } | null> {
    const timer = ports.wait(PROVIDER_GROUP_CONTINUITY_WAIT_MS);
    try {
      return await Promise.race([work.then(value => ({ value })), timer.done.then(() => null)]);
    } finally {
      timer.cancel();
    }
  }

  const prepare: ProviderGroupContinuityPrepare = async (controller, request, member, gate) => {
    if (closed || !passes(gate)) return undefined;
    if (ports.isScopedPeer(controller) || member.kind !== 'device' || !member.agentDeviceId || ports.isScopedPeer(member.agentDeviceId)) return undefined;
    const target = member.agentDeviceId;
    const group = request.providerId;
    const self = ports.selfDeviceId();
    const config = ports.readGroup(group);
    if (!self || !config || !ports.isRemoteAllowed(group) || ports.isProfileHeld()) return undefined;
    const fingerprint = JSON.stringify(config);
    const owner = ports.ownerKey();
    const hold = ports.holdGeneration();
    const supportKey = JSON.stringify([owner, target]);
    const oldPeer = unsupported.get(supportKey);
    if (oldPeer && oldPeer.owner === owner && oldPeer.alive() && !expired(oldPeer)) return undefined;
    if (oldPeer) unsupported.delete(supportKey);
    const route = ports.captureRoute(controller, target, group);
    const attemptGeneration = generation(group);
    const current = () => !closed && !ports.isProfileHeld() && ports.ownerKey() === owner && ports.holdGeneration() === hold
      && route() && attemptGeneration === generation(group) && fingerprint === JSON.stringify(ports.readGroup(group)) && ports.isRemoteAllowed(group);
    const preSend = () => {
      if (!current()) throw new GateRefused('Group routing context changed');
      try { gate.assertBeforeSend(); } catch { throw new GateRefused('Inbound request is no longer current'); }
    };
    const key = JSON.stringify([owner, controller, group, target, member.providerId, request.agentKind, request.model]);
    for (const [rowKey, row] of prepared) {
      if (expired(row)) { prepared.delete(rowKey); continue; }
      if (!row.current()) { prepared.delete(rowKey); revoke(row); }
    }
    let row = prepared.get(key);
    const previous = row;
    let verified = false;

    if (row && !row.missing) {
      const checked = row;
      const verifyWall = ports.wall(), verifyMono = ports.mono();
      const missingReply = (value: unknown) => {
        const absent = value as { id?: unknown; remainingMs?: unknown } | null;
        return absent?.id === checked.grant.id && absent.remainingMs === 0;
      };
      const retireChecked = () => { if (current() && prepared.get(key) === checked) invalidatePrepared(key, checked); };
      let gateRefused = false;
      const inspect = ports.invoke(target, PROVIDER_GROUP_REMOTE_CHANNEL, [{
        action: 'continuity-inspect', id: checked.grant.id, ownerDeviceId: self, sessionId: 'continuity-verify',
      }], () => { try { preSend(); } catch (error) { gateRefused = true; throw error; } }).then(reply => {
        if (reply.ok && missingReply(reply.result) && current() && prepared.get(key) === checked) checked.missing = true;
        if (!reply.ok && isProviderAccessDeniedError(replyError(reply))) retireChecked();
        return reply;
      }, (error: unknown) => {
        if (isProviderAccessDeniedError(error)) retireChecked();
        throw error;
      });
      void inspect.catch(() => undefined);
      let reply: { value: ProviderGroupContinuityReply } | null;
      try {
        reply = await race(inspect);
      } catch (error) {
        if (gateRefused || !current() || !passes(gate)) return undefined;
        if (!transientFailure(error)) { retireChecked(); return undefined; }
        reply = null;
      }
      if (!current() || !passes(gate) || prepared.get(key) !== checked) return undefined;
      if (!reply) {
        verified = true;
      } else if (!reply.value.ok) {
        if (transientFailure(replyError(reply.value))) verified = true;
        else { retireChecked(); return undefined; }
      } else {
        const ack = parseGroupContinuityAck(reply.value.result, checked.grant.id);
        if (ack) {
          checked.wall = Math.min(checked.wall, verifyWall + ack.remainingMs);
          checked.mono = Math.min(checked.mono, verifyMono + ack.remainingMs);
          verified = true;
        } else if (!missingReply(reply.value.result)) {
          retireChecked();
          return undefined;
        }
      }
    }

    if (!verified) {
      let flight = preparing.get(key);
      if (!flight) {
        const created: Flight = { group, controller, target, promise: Promise.resolve<Attempt>({ transient: true }) };
        created.promise = (async (): Promise<Attempt> => {
          if (!current() || (!previous && prepared.size >= PREPARED_LIMIT)) return { transient: true };
          const requestedWall = ports.wall(), requestedMono = ports.mono();
          const owns = () => preparing.get(key) === created;
          const fail = (error: unknown): Attempt => {
            if (error instanceof GateRefused) return { transient: true };
            if (isProviderAccessDeniedError(error) || unsupportedFailure(error)) {
              invalidatePrepared(key, previous);
              return { refused: true };
            }
            return transientFailure(error) ? { transient: true } : { refused: true };
          };
          let caps: ProviderGroupContinuityReply;
          try {
            caps = await ports.invoke(target, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }], preSend);
          } catch (error) {
            return fail(error);
          }
          if (!current() || !passes(gate)) return { transient: true };
          if (!caps.ok) return fail(replyError(caps));
          let parsed: ReturnType<typeof parseRemoteAgentCaps>;
          try {
            parsed = parseRemoteAgentCaps(caps.result);
          } catch (error) {
            return fail(error);
          }
          if (!parsed.groupContinuity) {
            if (owns()) {
              if (unsupported.size >= UNSUPPORTED_LIMIT) unsupported.delete(unsupported.keys().next().value!);
              unsupported.set(supportKey, { wall: requestedWall + GROUP_CONTINUITY_MS, mono: requestedMono + GROUP_CONTINUITY_MS,
                owner, alive: ports.captureDevice(target) });
            }
            invalidatePrepared(key, previous);
            return { refused: true };
          }
          if (!parsed.agents.some(agent => agent.kind === request.agentKind && agent.available)) return { transient: true };
          if (!owns()) return { transient: true };
          const remainingWindowMs = () => Math.min(
            requestedWall + GROUP_CONTINUITY_MS - ports.wall(),
            requestedMono + GROUP_CONTINUITY_MS - ports.mono(),
            previous ? previous.wall - ports.wall() : Infinity,
            previous ? previous.mono - ports.mono() : Infinity,
          );
          if (remainingWindowMs() <= PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS) return { transient: true };
          let sentAt: { wall: number; mono: number } | undefined;
          let delivered = false;
          let frozen: GroupContinuityGrant | undefined;
          const fields = { id: ports.newId(), group, controller, providerId: member.providerId, agentKind: request.agentKind,
            model: request.model, fastPolicyRequired: ports.fastPolicyRequired(group) };
          const mark = () => { sentAt ??= { wall: ports.wall(), mono: ports.mono() }; };
          const grant = {
            ...fields,
            remainingMs: remainingWindowMs() - PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS,
            toJSON(): GroupContinuityGrant {
              if (frozen) return frozen;
              const remaining = remainingWindowMs() - PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS;
              if (remaining <= 0) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Group continuity window expired before send');
              mark();
              grant.remainingMs = remaining;
              frozen = { ...fields, remainingMs: remaining };
              return frozen;
            },
          } as GroupContinuityGrant & { toJSON(): GroupContinuityGrant };
          const revokeDelivered = () => { if (delivered) revoke({ owner, target, grant }); };
          let result: ProviderGroupContinuityReply;
          try {
            result = await ports.invoke(target, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'continuity-prepare', grant }], () => {
              preSend();
              if (!owns()) throw new GateRefused('Group continuity attempt was superseded');
              if (remainingWindowMs() - PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS <= 0) {
                throw new Error('[REMOTE_AGENT_UNAVAILABLE] Group continuity window expired before send');
              }
              mark();
              delivered = true;
            });
          } catch (error) {
            revokeDelivered();
            return fail(error);
          }
          if (!result.ok) {
            revokeDelivered();
            return fail(replyError(result));
          }
          const sent = sentAt;
          if (!delivered || !sent || ports.wall() - sent.wall > PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS
            || ports.mono() - sent.mono > PROVIDER_GROUP_CONTINUITY_DELIVERY_BUDGET_MS) {
            revokeDelivered();
            return { transient: true };
          }
          const ack = parseGroupContinuityAck(result.result, grant.id);
          const ackRemainingMs = ack?.remainingMs ?? 0;
          const row: Row = { owner, controller, target, grant: frozen ?? { ...fields, remainingMs: grant.remainingMs }, fingerprint,
            wall: Math.min(previous?.wall ?? requestedWall + GROUP_CONTINUITY_MS, sent.wall + ackRemainingMs),
            mono: Math.min(previous?.mono ?? requestedMono + GROUP_CONTINUITY_MS, sent.mono + ackRemainingMs), current };
          if (!ack || !current() || !passes(gate) || !owns() || expired(row)) { revoke(row); return { transient: true }; }
          const latest = prepared.get(key);
          if (latest && latest !== previous) { revoke(row); return { transient: true }; }
          prepared.set(key, row);
          if (previous && previous.grant.id !== row.grant.id) revoke(previous);
          return { row };
        })();
        flight = created;
        preparing.set(key, created);
        const cleanup = () => { if (preparing.get(key) === created) preparing.delete(key); };
        void created.promise.then(cleanup, cleanup);
      }
      const outcome = await race(flight.promise);
      if (!outcome && preparing.get(key) === flight) preparing.delete(key);
      if (outcome?.value.row) row = outcome.value.row;
      else if (!outcome || outcome.value.transient) row = prepared.get(key);
      else row = undefined;
    }

    if (!row || row.missing || !current() || !row.current() || expired(row) || !passes(gate)) return undefined;
    const remainingMs = Math.min(row.wall - ports.wall(), row.mono - ports.mono());
    return remainingMs > 0 ? { id: row.grant.id, remainingMs, config: JSON.parse(row.fingerprint) as ProviderGroupConfig } : undefined;
  };

  function dropWhere(match: (row: Pick<Row, 'controller' | 'target'> & { group: string }) => boolean) {
    for (const [key, row] of prepared) {
      if (!match({ controller: row.controller, target: row.target, group: row.grant.group })) continue;
      prepared.delete(key);
      revoke(row);
    }
    for (const [key, flight] of preparing) if (match(flight)) preparing.delete(key);
  }

  return {
    prepare,
    invalidateGroup(group: string) {
      generations.set(group, generation(group) + 1);
      dropWhere(row => row.group === group);
    },
    invalidateDevice(deviceId: string) {
      dropWhere(row => row.controller === deviceId || row.target === deviceId);
      for (const [key, row] of unsupported) if (key === JSON.stringify([row.owner, deviceId])) unsupported.delete(key);
    },
    invalidateAll() {
      for (const group of new Set([...prepared.values()].map(row => row.grant.group))) generations.set(group, generation(group) + 1);
      for (const flight of preparing.values()) generations.set(flight.group, generation(flight.group) + 1);
      dropWhere(() => true);
    },
    retireStale() {
      for (const [key, row] of prepared) {
        if (expired(row)) { prepared.delete(key); continue; }
        if (!row.current()) { prepared.delete(key); revoke(row); }
      }
    },
    size: () => prepared.size,
    close() {
      if (closed) return;
      dropWhere(() => true);
      closed = true;
      unsupported.clear();
    },
  };
}

export type ProviderGroupContinuityGrants = ReturnType<typeof createProviderGroupContinuityGrants>;
