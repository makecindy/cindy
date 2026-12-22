import type { ProviderShareOwned } from '@cindy/device-link';
import { PLUGIN_ENGINE_PROVIDER_PREFIX } from '../../../../desktop/src/shared/pluginEngines.js';
import type { createExecutorProof, ExecutorEpoch, ExecutorTarget, LegacyExecution } from './providerShareExecutorProofCore.js';

export interface PendingUsage extends ExecutorTarget {
  readonly shareId: string;
  readonly entryKey: string;
  readonly sessionId: string;
  readonly sequence: number;
}

export type ShareDispatch =
  | { readonly kind: 'publish'; readonly shareId: string }
  | { readonly kind: 'report'; readonly shareId: string; readonly usage: PendingUsage }
  | { readonly kind: 'import'; readonly shareId: string; readonly cursor: string };

interface Grant {
  readonly scope: string;
  check(): void;
  deliver(): void;
}

export interface ShareDispatchInputs {
  capture(): Grant;
  runtimeKey(): string | null;
  deviceId(): string | null;
  complete(): readonly ProviderShareOwned[] | null;
  pending(entryKey: string): PendingUsage | null;
}

interface DispatchEvidence {
  proof: ReturnType<typeof createExecutorProof>;
  legacy(shareId: string, execution: LegacyExecution): boolean;
}

export type DispatchResult<T> =
  | { status: 'denied' }
  | { status: 'stale' }
  | { status: 'delivered'; value: T };

export interface ShareDispatchTicket {
  send<T>(start: (request: ShareDispatch) => Promise<T>): Promise<DispatchResult<T>>;
}

export const SHARE_DISPATCH_CONTRACT = {
  plan: '在首次分类时为每项发布、每条待报用量和每页导入各捕获一次。不得在等待后为旧数据重建凭证。名单必须来自当前属主的 complete()，不能拿 loaded() 替代。',
  send: '队列、退避、载荷准备均在 send 前完成。start 在同一个同步段启动单次传输，不自行排队、重试或遍历。重试与下一页需重新分类。传输异常原样上抛。',
  delivery: 'denied 表示没有发出。stale 表示已经发出但回包失效，不能据此落盘、清出队列或判断未送达。落盘仍需写者自己的提交准入。',
} as const;

function text(value: string) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function snapshot(item: ShareDispatch): ShareDispatch | null {
  const { kind, shareId } = item;
  if (!text(shareId)) return null;
  if (kind === 'publish') return Object.freeze({ kind, shareId });
  if (kind === 'import') return typeof item.cursor === 'string' ? Object.freeze({ kind, shareId, cursor: item.cursor }) : null;
  if (kind !== 'report') return null;
  const { shareId: id, entryKey, memberId, guestDeviceId, executorDeviceId, generation, sequence, sessionId } = item.usage;
  if (id !== shareId || !text(entryKey) || !text(sessionId) || !Number.isSafeInteger(sequence) || sequence < 1) return null;
  const usage = Object.freeze({ shareId, entryKey, memberId, guestDeviceId, executorDeviceId, generation, sequence, sessionId });
  return Object.freeze({ kind, shareId, usage });
}

function matchesPending(usage: PendingUsage, row: PendingUsage | null) {
  return !!row && row.shareId === usage.shareId && row.entryKey === usage.entryKey &&
    row.memberId === usage.memberId && row.guestDeviceId === usage.guestDeviceId &&
    row.executorDeviceId === usage.executorDeviceId && row.generation === usage.generation &&
    row.sessionId === usage.sessionId && row.sequence === usage.sequence;
}

function ownerSnapshot(shares: readonly ProviderShareOwned[] | null, execution: LegacyExecution) {
  if (!Array.isArray(shares)) return null;
  const { shareId, deviceId } = execution.epoch;
  const matches = shares.filter(share => share.shareId === shareId);
  const row: ProviderShareOwned | undefined = matches[0];
  if (matches.length !== 1 || !row || row.hostDeviceId !== deviceId || !text(row.providerId) ||
    row.providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX) || !text(row.createdAt) || !Array.isArray(row.members)) return null;

  const members = new Map<string, string>();
  for (const member of row.members) {
    const { memberId, joinedAt, status } = member;
    if (!text(memberId) || !text(joinedAt) || members.has(memberId) || (status !== 'active' && status !== 'paused')) return null;
    if (execution.members.has(memberId) && status !== 'active') return null;
    members.set(memberId, JSON.stringify([memberId, joinedAt, status]));
  }
  for (const member of execution.members) if (!members.has(member)) return null;
  return JSON.stringify([row.providerId, row.createdAt, [...members.values()].sort()]);
}

interface Admission {
  readonly epoch: ExecutorEpoch;
  readonly roster: string;
  readonly signature: string;
}

export function createShareProofDispatch(inputs: ShareDispatchInputs, evidence: DispatchEvidence) {
  function inspect(item: ShareDispatch, grant: Grant, delivery: boolean): Admission | null {
    const check = () => delivery ? grant.deliver() : grant.check();
    check();
    const result = evidence.proof.inspect(item.shareId);
    if (result.source !== 'legacy') return null;
    const execution = result.execution;
    const { epoch, signature } = execution;
    if (epoch.scope !== grant.scope || epoch.scope !== inputs.runtimeKey() || epoch.deviceId !== inputs.deviceId()) return null;
    if (item.kind === 'report') {
      const { usage } = item;
      if (usage.executorDeviceId !== epoch.deviceId || !execution.includes(usage) ||
        !matchesPending(usage, inputs.pending(usage.entryKey))) return null;
    }
    const roster = ownerSnapshot(inputs.complete(), execution);
    if (!roster || !evidence.legacy(item.shareId, execution)) return null;
    if (inputs.runtimeKey() !== epoch.scope || inputs.deviceId() !== epoch.deviceId || !evidence.proof.current(execution)) return null;
    check();
    if (!evidence.proof.current(execution)) return null;
    return { epoch, signature, roster };
  }

  function prepare(value: ShareDispatch): ShareDispatchTicket | null {
    try {
      const grant = inputs.capture();
      const request = snapshot(value);
      if (!request) return null;
      const pinned = inspect(request, grant, false);
      if (!pinned) return null;
      const current = (delivery: boolean) => {
        try {
          const next = inspect(request, grant, delivery);
          return !!next && next.epoch === pinned.epoch && next.roster === pinned.roster && next.signature === pinned.signature;
        } catch {
          return false;
        }
      };
      let consumed = false;
      return Object.freeze({
        async send<T>(start: (request: ShareDispatch) => Promise<T>): Promise<DispatchResult<T>> {
          if (consumed) return { status: 'denied' };
          consumed = true;
          if (!current(false)) return { status: 'denied' };
          const value = await start(request);
          return current(true) ? { status: 'delivered', value } : { status: 'stale' };
        },
      });
    } catch {
      return null;
    }
  }
  return { prepare };
}
