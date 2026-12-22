import { providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';

export type ExecutorSource = 'legacy' | 'agent-net' | 'unknown';

export interface ExecutorEpoch {
  readonly scope: string;
  readonly shareId: string;
  readonly deviceId: string;
  readonly revision: number;
}

export interface ExecutorTarget {
  readonly memberId: string;
  readonly guestDeviceId: string;
  readonly executorDeviceId: string;
  readonly generation: string;
}

export interface ExecutorLease extends ExecutorTarget {
  readonly ownerDeviceId: string;
  readonly active: boolean;
  readonly expiresAt: number;
  readonly monotonicUntil: number;
}

export interface EncryptedExecutor extends ExecutorLease {
  readonly proofId: string;
}

export interface DelegatedExecutor extends ExecutorLease {
  readonly source: 'legacy' | 'private' | 'linked';
}

export interface ExecutorTransition extends ExecutorTarget {
  readonly state: 'current' | 'granting' | 'revoking' | 'retiring';
  readonly source: ExecutorSource;
}

export interface ExecutorInventory<T> {
  readonly epoch: ExecutorEpoch;
  readonly complete: boolean;
  readonly rows: readonly T[];
}

export interface ExecutorProofInputs {
  epoch(shareId: string): ExecutorEpoch | null;
  private(epoch: ExecutorEpoch): ExecutorInventory<EncryptedExecutor> | null;
  linked(epoch: ExecutorEpoch): ExecutorInventory<EncryptedExecutor> | null;
  delegations(epoch: ExecutorEpoch): ExecutorInventory<DelegatedExecutor> | null;
  transitions(epoch: ExecutorEpoch): ExecutorInventory<ExecutorTransition> | null;
  wallTime(): number;
  monotonicTime(): number;
}

export const EXECUTOR_PROOF_CONTRACT = {
  epoch: '同一份冻结对象只属于一个分享的一次授权。属主、设备、运行时、路由、名单或任一执行者来源变化时替换对象，恢复旧值也不可复用。',
  coverage: '只读已核实的同代本地快照。私有与关联需分别证明覆盖完整，单次 proof 没有命中不能算空集。委托来源取实际授予路径，不能按没有 proofId 推断。换代目录独立列出全部现任与交接中的执行者。',
  deadline: '调用方在验证租约时一次性固定两个截止点，不随重读延长。未确认、超时和不完整均不可用。',
} as const;

function token(value: string) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

export function validExecutorEpoch(epoch: ExecutorEpoch | null, shareId: string): epoch is ExecutorEpoch {
  if (!epoch || !Object.isFrozen(epoch) || !token(epoch.scope) || !token(epoch.deviceId) || epoch.shareId !== shareId ||
    !Number.isSafeInteger(epoch.revision) || epoch.revision < 0) return false;
  providerShareHostPeer(shareId, epoch.deviceId);
  return true;
}

function targetKey(epoch: ExecutorEpoch, row: ExecutorTarget) {
  const peer = providerShareGuestPeer(epoch.shareId, row.memberId, row.guestDeviceId);
  providerShareHostPeer(epoch.shareId, row.executorDeviceId);
  if (!token(row.guestDeviceId) || !token(row.executorDeviceId) || row.guestDeviceId === row.executorDeviceId || !token(row.generation)) return null;
  return JSON.stringify([peer, row.executorDeviceId, row.generation]);
}

function inventory<T>(epoch: ExecutorEpoch, read: () => ExecutorInventory<T> | null) {
  try {
    const result = read();
    if (!result || result.epoch !== epoch || !Array.isArray(result.rows)) return null;
    return { complete: result.complete === true, rows: result.rows.map(row => ({ ...row })) as T[] };
  } catch {
    return null;
  }
}

export interface LegacyExecution {
  readonly epoch: ExecutorEpoch;
  readonly members: ReadonlySet<string>;
  readonly signature: string;
  readonly expiresAt: number;
  readonly monotonicUntil: number;
  includes(target: ExecutorTarget): boolean;
}

type Decision = { source: 'legacy'; execution: LegacyExecution } | { source: 'agent-net' | 'unknown' };
const unknown = Object.freeze({ source: 'unknown' } as const);
const encrypted = Object.freeze({ source: 'agent-net' } as const);

export function createExecutorProof(inputs: ExecutorProofInputs) {
  function live(execution: Pick<LegacyExecution, 'expiresAt' | 'monotonicUntil'>) {
    const wall = inputs.wallTime();
    const mono = inputs.monotonicTime();
    return Number.isSafeInteger(wall) && wall >= 0 && Number.isFinite(mono) && mono >= 0 &&
      wall < execution.expiresAt && mono < execution.monotonicUntil;
  }

  function resolve(epoch: ExecutorEpoch): Decision {
    const direct = inventory(epoch, () => inputs.private(epoch));
    const linked = inventory(epoch, () => inputs.linked(epoch));
    const grants = inventory(epoch, () => inputs.delegations(epoch));
    const changes = inventory(epoch, () => inputs.transitions(epoch));
    const valid = (row: ExecutorLease) => row.active === true && row.ownerDeviceId === epoch.deviceId &&
      Number.isSafeInteger(row.expiresAt) && Number.isFinite(row.monotonicUntil) &&
      targetKey(epoch, row) !== null && live(row);
    for (const snapshot of [direct, linked]) {
      if (snapshot?.rows.some(row => token(row.proofId) && valid(row))) return encrypted;
    }
    if (grants?.rows.some(row => (row.source === 'private' || row.source === 'linked') && valid(row))) return encrypted;
    if (changes?.rows.some(row => row.source === 'agent-net' && targetKey(epoch, row))) return encrypted;
    if (!direct?.complete || !linked?.complete || direct.rows.length || linked.rows.length ||
      !grants?.complete || !changes?.complete || !grants.rows.length ||
      changes.rows.length !== grants.rows.length) return unknown;

    const current = new Set<string>();
    const peers = new Set<string>();
    for (const row of changes.rows) {
      if (row.state !== 'current' || row.source !== 'legacy') return unknown;
      const key = targetKey(epoch, row);
      const peer = providerShareGuestPeer(epoch.shareId, row.memberId, row.guestDeviceId);
      if (!key || peers.has(peer)) return unknown;
      peers.add(peer);
      current.add(key);
    }

    const targets = new Set<string>();
    const members = new Set<string>();
    const signatures: string[] = [];
    let expiresAt = Infinity;
    let monotonicUntil = Infinity;
    for (const row of grants.rows) {
      if (row.source !== 'legacy' || !valid(row)) return unknown;
      const key = targetKey(epoch, row);
      if (!key || !current.has(key) || targets.has(key)) return unknown;
      targets.add(key);
      members.add(row.memberId);
      expiresAt = Math.min(expiresAt, row.expiresAt);
      monotonicUntil = Math.min(monotonicUntil, row.monotonicUntil);
      signatures.push(JSON.stringify([key, row.expiresAt, row.monotonicUntil]));
    }
    return { source: 'legacy', execution: {
      epoch, members, expiresAt, monotonicUntil, signature: JSON.stringify(signatures.sort()),
      includes(target) {
        const key = targetKey(epoch, target);
        return !!key && targets.has(key);
      },
    } };
  }

  function inspect(shareId: string): Decision {
    try {
      const epoch = inputs.epoch(shareId);
      if (!validExecutorEpoch(epoch, shareId)) return unknown;
      const result = resolve(epoch);
      if (result.source === 'legacy' && !live(result.execution)) return unknown;
      return inputs.epoch(shareId) === epoch ? result : unknown;
    } catch {
      return unknown;
    }
  }

  return {
    executorProof: (shareId: string) => inspect(shareId).source,
    inspect,
    current(execution: LegacyExecution) {
      return live(execution) && inputs.epoch(execution.epoch.shareId) === execution.epoch;
    },
  };
}
