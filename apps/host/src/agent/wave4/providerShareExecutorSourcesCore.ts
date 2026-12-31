import { parseProviderSharePeer, type ProviderShareOwned } from '@cindy/device-link';
import type { ApiFetchOptions } from '../../../../desktop/src/main/serverApiClient.js';
import {
  classifyStandbySyncFailure, expectedErrorsForStandbyProbe, isStandbyDisabledConverged, isStandbyUsageAbsentConverged,
  markStandbyUsageAbsentConverged, standbyUsageImportBackoff,
} from '../../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';
import { PROVIDER_SHARE_ACTIONABLE_CODES } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import type { createGroupFastPolicyStore } from '../../../../desktop/src/main/provider-group/fastPolicyStore.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { sharedTaskRecoveryError } from '../../../../desktop/src/shared/sharedTaskRecovery.js';
import { hostSessionIdFor } from '../../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import type { DelegationScope } from './providerShareDelegationCore.js';
import type { DirectJournal } from './providerShareDirectJournalCore.js';
import type { ShareDirectSourcePorts } from './providerShareDirectSourcesCore.js';
import type { DelegatedExecutor, ExecutorEpoch, ExecutorProofInputs, ExecutorTransition } from './providerShareExecutorProofCore.js';
import type { ShareLeaseScope } from './providerShareLeaseCore.js';
import type { StandbyGuestsScope } from './providerShareStandbyGuestsCore.js';
import type { StandbyUsageScope } from './providerShareStandbyUsageCore.js';

export const PROVIDER_SHARE_EXECUTOR_SOURCES_NOTES = {
  encrypted: '走加密连接的分享由 encrypted 端口授权和核对。端口没接时，加密分享的授权按“不支持”直接拒绝，不改走普通授权，用户点名换到别的电脑时看到的就是这个原因；备用直连要加密证明，同样不可用。',
  route: '备用准备只认属主名单里由另一台电脑分享的那一行。名单读不到按不可用报错，不当成“没有这个分享”。',
  proof: '四份清单取自同一次读取：直接执行日志里的授权、路由表和关联表。任何一处读不到就整份不可用。内容变化、撤销来宾或策略变化都换新的一代，被撤的只影响当时那一代，同一分享的其他来宾重新核对后照常可用。',
  usage: '备用电脑上报的用量按分享逐页导入属主账本，同一笔累计只记一次；分享走加密连接时不导入。',
} as const;

const DELEGATIONS = '/api/device-link/provider-shares/delegations';
const AVAILABILITY = '/api/device-link/provider-shares/availability';
const RETRYABLE = new Set(['prepare', 'usage-read']);
const MAX_LEASE_MS = 30 * 60_000;

type Encrypted = Pick<DelegationScope, 'origin' | 'writer' | 'routes' | 'private' | 'linked' | 'cleanup'>;
type FastStore = Pick<ReturnType<typeof createGroupFastPolicyStore>, 'receive' | 'requireOrigin' | 'suppress'>;
type Send = { beforeSend(): void; signal: AbortSignal; expectedErrors?: readonly { status: number }[] };
type Total = Parameters<ProviderShareUsageStore['importStandbyTotal']>[1];
type Held = { stamp: string; epoch: ExecutorEpoch; delegations: DelegatedExecutor[]; transitions: ExecutorTransition[] };

export interface ShareExecutorSourcePorts extends Pick<ShareDirectSourcePorts, 'device' | 'policyRevision' | 'settings'> {
  providerAllowed(providerId: string): boolean;
  serverApi<T>(path: string, init: ApiFetchOptions): Promise<T>;
  endpoint(): string;
  ownerScope(): string;
  shareOwner(): string;
  controlEpoch(): number;
  providerEpoch(providerId: string): string;
  running(): Promise<ReadonlyMap<string, number> | null>;
  roster(): readonly ProviderShareOwned[] | null;
  routes(): { allowsLegacy(): boolean; route(shareId: string): unknown } | null;
  linked(shareId: string): boolean;
  journal(): DirectJournal | null;
  runtimeKey(): string | null;
  importUsage(work: (store: ProviderShareUsageStore, check: () => void) => Promise<void>): Promise<void>;
  readonly fastPolicies: FastStore;
  fastPolicyChanged(): void;
  readonly encrypted: Encrypted | null;
}

function unavailable(): never {
  throw Object.assign(new Error('[SERVICE_UNAVAILABLE] Shared executor source is unavailable'), { code: 'SERVICE_UNAVAILABLE' });
}

export function createShareExecutorSources(ports: ShareExecutorSourcePorts) {
  const { device, encrypted } = ports;
  const settings = () => ports.settings() ?? unavailable();
  const routes = () => ports.routes() ?? unavailable();
  const usesLegacy = (shareId: string) => routes().allowsLegacy() && !routes().route(shareId);
  const requireLegacy = (shareId: string) => { if (!usesLegacy(shareId)) unavailable(); };

  async function request<T>(path: string, label: string, body: unknown, send: Send, options: Partial<ApiFetchOptions>) {
    const endpoint = ports.endpoint();
    const before = () => {
      send.signal.throwIfAborted();
      send.beforeSend();
      if (!endpoint || ports.endpoint() !== endpoint) unavailable();
    };
    before();
    return ports.serverApi<T>(path, {
      method: 'POST', body, baseUrl: () => { before(); return endpoint; }, beforeDispatch: before, signal: send.signal,
      cache: 'no-store', logLabel: label, redactErrorDetails: true, ...options,
      ...(send.expectedErrors ? { expectedErrors: send.expectedErrors } : {}),
    });
  }

  const delegate = <T>(action: '' | '/revoke' | '/check', { shareId, ...rest }: { shareId: string }, guard: Send & { timeoutMs: number }) =>
    request<T>(DELEGATIONS + action, DELEGATIONS + action, { shareId, ...rest },
      { ...guard, beforeSend() { guard.beforeSend(); requireLegacy(shareId); } },
      { timeoutMs: guard.timeoutMs, transientGatewayRetries: 1, allowedRedactedErrorCodes: Object.keys(PROVIDER_SHARE_ACTIONABLE_CODES) });

  const available = <T>(shareId: string, action: string, body: unknown, send: Send) =>
    request<T>(`${AVAILABILITY}/${encodeURIComponent(shareId)}/${action}`, AVAILABILITY, body,
      { ...send, beforeSend() { send.beforeSend(); requireLegacy(shareId); } },
      { timeoutMs: 15_000, allowedRedactedErrorCodes: ['NOT_FOUND'], ...(RETRYABLE.has(action) ? { transientGatewayRetries: 1 } : {}) });

  const plain: Encrypted = {
    origin: () => null,
    writer: () => ({
      private: {
        async grant(input) {
          if (!usesLegacy(input.shareId)) throw sharedTaskRecoveryError('capability', 'unsupported');
          return null;
        },
        revoke: async () => false,
      },
      linked: { grant: async () => null, revoke: async () => false },
    }),
    routes: { proof: () => null, check: async input => usesLegacy(input.shareId) ? null : { active: false } },
    private: { proof: () => null, wait: () => null },
    linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
    cleanup: async () => unavailable(),
  };

  const legacy: DelegationScope['legacy'] = {
    grant: (input, guard) => delegate('', input, guard),
    async revoke({ linkedShareAgentNet: _linked, ...input }, guard) { await delegate('/revoke', input, guard); },
    check: (input, guard) => delegate('/check', input, guard),
  };

  const delegation: Omit<DelegationScope, 'owner' | 'device' | 'revision' | 'capture'> = {
    ...(encrypted ?? plain), legacy,
    allowLegacy: () => routes().allowsLegacy(),
    legacyEndpoint: () => ports.endpoint(),
    async cleanup(task, beforeSend, signal = new AbortController().signal) {
      if (task.kind !== 'legacy') return (encrypted ?? plain).cleanup(task, beforeSend, signal);
      if (task.endpoint !== ports.endpoint()) unavailable();
      await legacy.revoke({ ...task.input, generation: task.generation }, { beforeSend, signal, timeoutMs: 15_000 });
    },
  };

  const revokeUnsourced: ShareDirectSourcePorts['revokeUnsourced'] = async (route, guard) => {
    const { shareId, memberId, guestDeviceId, executorDeviceId, generation } = route;
    await legacy.revoke({ shareId, memberId, guestDeviceId, executorDeviceId, generation },
      { beforeSend: guard.check, signal: guard.signal, timeoutMs: 15_000 });
  };

  const lease: Pick<ShareLeaseScope, 'control' | 'provider' | 'running' | 'origin' | 'receive' | 'suppress'> = {
    control() {
      const { remoteControlEnabled: enabled, revokedControllers } = settings();
      return { enabled, epoch: ports.controlEpoch(), revoked: owner => revokedControllers.includes(owner) };
    },
    provider: id => ({ allowed: ports.providerAllowed(id), epoch: ports.providerEpoch(id) }),
    running: () => ports.running(),
    origin(peer, session, owner, beforeWrite) {
      beforeWrite();
      ports.fastPolicies.requireOrigin(hostSessionIdFor(peer, session), owner);
    },
    async receive(peer, session, owner, policy, beforeWrite) {
      await ports.fastPolicies.receive(owner, { ...policy, binding: { sessionId: session } }, device, beforeWrite, hostSessionIdFor(peer, session));
      ports.fastPolicyChanged();
    },
    suppress(peer, session, owner, group, beforeWrite) {
      beforeWrite();
      ports.fastPolicies.suppress(hostSessionIdFor(peer, session), owner, group);
    },
  };

  const standby: Pick<StandbyGuestsScope, 'route' | 'enabled' | 'prepare' | 'accept' | 'complete'> = {
    route(peer) {
      const shareId = parseProviderSharePeer(peer)?.shareId ?? unavailable();
      if (!usesLegacy(shareId)) return null;
      const share = (ports.roster() ?? unavailable()).find(row => row.shareId === shareId);
      return share && share.hostDeviceId !== device
        ? { ownerDeviceId: share.hostDeviceId, revision: JSON.stringify([share.createdAt, share.hostDeviceId, ports.policyRevision()]) }
        : null;
    },
    enabled: () => settings().remoteControlEnabled,
    prepare: (shareId, input, options) => available(shareId, 'prepare', input, options),
    accept: (shareId, input, options) => available(shareId, 'accept', input, options),
    complete: (shareId, input, options) => available(shareId, 'complete', input, options),
  };

  const usage: Pick<StandbyUsageScope, 'send'> = {
    send: (shareId, row, options) => available(shareId, 'usage-report', { usage: row }, options),
  };

  async function importUsage(shareId: string, send: Send) {
    const key = JSON.stringify([ports.ownerScope(), ports.shareOwner(), ports.endpoint(), shareId]);
    if (!usesLegacy(shareId) || isStandbyUsageAbsentConverged(key) || standbyUsageImportBackoff.remaining(key) > 0) return;
    const expectedErrors = expectedErrorsForStandbyProbe(standbyUsageImportBackoff.kind(key));
    for (let cursor = ''; ;) {
      let rows: Total[];
      try {
        rows = await available<Total[]>(shareId, 'usage-read', { cursor }, { ...send, ...(expectedErrors ? { expectedErrors } : {}) });
      } catch (error) {
        send.beforeSend();
        const kind = classifyStandbySyncFailure(error);
        if (!kind) throw error;
        if (kind === 'not_found' && !cursor && isStandbyDisabledConverged(key)) {
          markStandbyUsageAbsentConverged(key);
          standbyUsageImportBackoff.success(key);
        } else standbyUsageImportBackoff.fail(key, kind);
        return;
      }
      send.beforeSend();
      if (!Array.isArray(rows)) throw new Error('Invalid standby usage page');
      if (rows.length) await ports.importUsage(async (store, check) => {
        for (const row of rows) {
          check();
          send.beforeSend();
          await store.importStandbyTotal(shareId, row);
        }
      });
      if (rows.length < 100) {
        standbyUsageImportBackoff.success(key);
        return;
      }
      const next = rows.at(-1)!.id;
      if (next <= cursor) throw new Error('Invalid standby usage cursor');
      cursor = next;
    }
  }

  const held = new Map<string, Held>();
  const withdrawn = new Map<string, number>();
  let revision = 0;

  function inventory(shareId: string) {
    const { operations } = ports.journal() ?? unavailable();
    const store = operations.scope.openUsage(() => { throw new Error('Read-only executor inventory'); });
    const latest = new Map<string, ReturnType<typeof operations.rows>[number]>();
    for (const row of operations.rows(store)) {
      if (row.shareId !== shareId) continue;
      latest.set(JSON.stringify([row.memberId, row.guestDeviceId, row.executorDeviceId]), row);
    }
    return [...latest.values()];
  }

  function epoch(shareId: string): ExecutorEpoch | null {
    const scope = ports.runtimeKey();
    if (!scope || !usesLegacy(shareId) || ports.linked(shareId)) return null;
    const rows = inventory(shareId);
    const stamp = JSON.stringify([scope, ports.policyRevision(), withdrawn.get(shareId) ?? 0,
      rows.map(row => [row.memberId, row.guestDeviceId, row.executorDeviceId, row.generation, row.committedAt, row.expiresAt, row.delegationSource])]);
    const previous = held.get(shareId);
    if (previous?.stamp === stamp) return previous.epoch;
    const deadline = new Map(previous?.delegations.map(row => [row.generation, row.monotonicUntil]));
    const delegations: DelegatedExecutor[] = [];
    const transitions: ExecutorTransition[] = [];
    for (const row of rows) {
      const source = (['legacy', 'private', 'linked'] as const).find(kind => row.delegationSource?.startsWith(kind + ':'));
      if (!source) return null;
      const target = { memberId: row.memberId, guestDeviceId: row.guestDeviceId, executorDeviceId: row.executorDeviceId, generation: row.generation };
      delegations.push({ ...target, source, ownerDeviceId: device, active: true, expiresAt: row.expiresAt,
        monotonicUntil: deadline.get(row.generation) ?? performance.now() + Math.min(row.expiresAt - Date.now(), MAX_LEASE_MS) });
      transitions.push({ ...target, source: source === 'legacy' ? 'legacy' : 'agent-net', state: row.committedAt === undefined ? 'granting' : 'current' });
    }
    const next = Object.freeze({ scope, shareId, deviceId: device, revision: ++revision });
    held.set(shareId, { stamp, epoch: next, delegations, transitions });
    return next;
  }

  const pinned = <T>(value: ExecutorEpoch, rows: (row: Held) => T[]) => {
    const row = held.get(value.shareId);
    return row?.epoch === value ? { epoch: value, complete: true, rows: rows(row) } : null;
  };

  const executors: ExecutorProofInputs = {
    epoch,
    private: value => pinned(value, () => []),
    linked: value => pinned(value, () => []),
    delegations: value => pinned(value, row => row.delegations),
    transitions: value => pinned(value, row => row.transitions),
    wallTime: () => Date.now(),
    monotonicTime: () => performance.now(),
  };

  return {
    delegation, lease, standby, usage, importUsage, executors, revokeUnsourced,
    withdraw(shareId: string) { withdrawn.set(shareId, (withdrawn.get(shareId) ?? 0) + 1); },
  };
}

export type ShareExecutorSources = ReturnType<typeof createShareExecutorSources>;
