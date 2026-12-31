import { isDeepStrictEqual } from 'node:util';
import type { ProviderGroupBinding } from '../../../../../desktop/src/main/provider-group/bindings.js';
import {
  providerGroupBindingMatchesLocation,
  providerGroupLocalAccountKey,
} from '../../../../../desktop/src/shared/providerGroup.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_GROUP_BINDING_CLEAR_NOTES = {
  role: 'Host 运行时切换后的分组绑定清理核心：与桌面 register.ts 保持同一 keepLocalBinding 语义，同时在写锁前后与原子写盘回调内复核写权、hold 与属主代次，避免跨供应方定时切模型留下旧分组绑定，也避免在未接线、hold 或失权时落盘。',
  noop: '会话本来没有绑定、命中 keepLocalBinding 或盘上绑定已不是预期旧绑定时直接返回，不触碰写锁也不写盘。',
  fence: '需要清理时必须持有当前有效的分组写者句柄（writer() 非空），禁止落入无写者的只读分组存储的无锁直写分支；在 withWriter 互斥内重读当前绑定并传入 assertLive 与 expectedLocal，任一环节遇到 profile hold、属主切换或并发覆写立即拒绝且零写盘。',
  dualResidue: '若本地 expectedLocal 校验报 CONFLICT，只在复核 assertLive、盘上本地绑定仍与预期逐字段一致且远端绑定文件存在同会话历史残留时才执行本地加远端双清；并发改写本地绑定时仍原样抛 CONFLICT。',
  reconcile: '仅当本地绑定与数据库已提交位置不匹配、任务已切到不同的显式本机 providerId、且新 providerId 不再属于旧分组的本地成员时，才判定旧绑定确已陈旧并按 expectedBinding 执行 CAS 清理；仍属于该分组、命中 keepLocalBinding 或已被改写时一律不动。',
} as const;

export interface ProviderGroupBindingShape {
  providerId: string;
  memberKey: string;
  groupDeviceId?: string | null;
  at?: number;
}

export interface ProviderGroupBindingClearOptions {
  keepLocalBinding?: { agentDeviceId: string | null; providerId: string };
  expectedBinding?: ProviderGroupBindingShape;
}

export interface ProviderGroupBindingClearWriter {
  assertCurrent(): void;
}

export interface ProviderGroupBindingAtomicPorts {
  readBinding(sessionId: string): ProviderGroupBinding | null;
  readRemoteBinding?(sessionId: string): ProviderGroupBinding | null;
  writeBinding(
    sessionId: string,
    binding: null,
    now: number,
    assertWritable: () => void,
    expectedLocal?: ProviderGroupBinding | null,
  ): Promise<void>;
}

export interface ProviderGroupBindingClearPorts extends ProviderGroupBindingAtomicPorts {
  writer(): ProviderGroupBindingClearWriter | null;
  withWriter<T>(task: () => Promise<T>): Promise<T>;
  isProfileHeld(): boolean;
  assertWritable?(): void;
  now?: () => number;
}

function matchesKeepLocalBinding(
  binding: ProviderGroupBinding,
  keep: ProviderGroupBindingClearOptions['keepLocalBinding'],
): boolean {
  return Boolean(
    keep
    && binding.memberKey === 'local'
    && binding.providerId === keep.providerId
    && (binding.groupDeviceId ?? null) === keep.agentDeviceId,
  );
}

function matchesExpectedBinding(
  actual: ProviderGroupBinding,
  expected: ProviderGroupBindingShape,
): boolean {
  if (expected.at !== undefined) return isDeepStrictEqual(actual, expected);
  return actual.providerId === expected.providerId
    && actual.memberKey === expected.memberKey
    && (actual.groupDeviceId ?? null) === (expected.groupDeviceId ?? null);
}

export function isProvablyStaleLocalProviderGroupBinding(
  binding: ProviderGroupBindingShape | null | undefined,
  location: { agentDeviceId: string | null; providerId: string | null },
  readGroup: (providerId: string) => {
    readonly members: ReadonlyArray<{ readonly key: string }>;
    readonly localAccountIds?: readonly string[];
  } | null | undefined,
): boolean {
  if (!binding || binding.groupDeviceId) return false;
  if (providerGroupBindingMatchesLocation(binding, location)) return false;
  if (location.agentDeviceId !== null || !location.providerId || location.providerId === binding.providerId) return false;
  const config = readGroup(binding.providerId);
  if (config) {
    const localMemberKey = providerGroupLocalAccountKey(location.providerId);
    if (
      config.members.some(member => member.key === localMemberKey)
      || config.localAccountIds?.includes(location.providerId)
    ) return false;
  }
  return true;
}

export async function clearProviderGroupBindingAtomic(
  ports: ProviderGroupBindingAtomicPorts,
  sessionId: string,
  current: ProviderGroupBinding,
  assertLive: () => void,
  now: number,
): Promise<void> {
  const expectedLocal = typeof current.groupDeviceId === 'string' ? undefined : current;
  try {
    await ports.writeBinding(sessionId, null, now, assertLive, expectedLocal);
  } catch (error) {
    if (
      expectedLocal === undefined
      || (error as { code?: unknown } | null)?.code !== 'CONFLICT'
      || !ports.readRemoteBinding
    ) {
      throw error;
    }
    assertLive();
    const stillLocal = ports.readBinding(sessionId);
    if (!stillLocal || !isDeepStrictEqual(stillLocal, current) || !ports.readRemoteBinding(sessionId)) {
      throw error;
    }
    await ports.writeBinding(sessionId, null, now, assertLive);
  }
}

export function createProviderGroupBindingClear(ports: ProviderGroupBindingClearPorts) {
  const clock = ports.now ?? Date.now;
  return async (sessionId: string, options?: ProviderGroupBindingClearOptions): Promise<void> => {
    const initial = ports.readBinding(sessionId);
    if (!initial || matchesKeepLocalBinding(initial, options?.keepLocalBinding)) return;
    if (options?.expectedBinding && !matchesExpectedBinding(initial, options.expectedBinding)) return;
    const active = ports.writer();
    if (!active) throwIpcError('PRECONDITION_FAILED', 'Provider group write authority unavailable');
    const assertLive = () => {
      if (ports.isProfileHeld()) throwIpcError('PRECONDITION_FAILED', 'Profile is held for desktop');
      if (ports.writer() !== active) throwIpcError('PRECONDITION_FAILED', 'Provider group write authority changed');
      active.assertCurrent();
      ports.assertWritable?.();
    };
    assertLive();
    await ports.withWriter(async () => {
      assertLive();
      const current = ports.readBinding(sessionId);
      if (!current || matchesKeepLocalBinding(current, options?.keepLocalBinding)) return;
      if (options?.expectedBinding && !matchesExpectedBinding(current, options.expectedBinding)) return;
      assertLive();
      await clearProviderGroupBindingAtomic(ports, sessionId, current, assertLive, clock());
      assertLive();
    });
  };
}

export type ProviderGroupBindingClear = ReturnType<typeof createProviderGroupBindingClear>;
