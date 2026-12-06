/**
 * useCloudComputers —— 「我的设备」云主机状态读取、受控轮询与操作编排。
 * ---------------------------------------------------------------------------
 * - 仅在组织账号登录时按需拉取一次 `/api/model-access/personal/cloud-computer/requests`。
 * - 静默不轮询：仅当有云主机处于开机/关机/重启/开通/重装/删除过渡态，或存在未过期的
 *   reconnect 窗口，且当前窗口可见时，才每 10 秒轮询一次。
 * - 按账号与 dataOwnerGeneration 隔离结果，切换账号 / 登出后绝不残留旧数据。
 * - 幂等电源操作：同一 `(computerId, action, revision)` 在 revision 变更前复用同一个 operationId。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOptionalAuthUser, useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { recordKnownCloudDeviceIds } from '@/features/remote-device/deviceIconStore';
import {
  hasActiveReconnectWindow,
  isCloudComputerTransitioning,
  type CloudComputerListResult,
  type CloudComputerMachine,
  type CloudComputerPowerAction,
} from '../../../shared/cloudComputer';

const TRANSITION_POLL_MS = 10_000;

interface CachedCloudComputers {
  ownerKey: string;
  supported: boolean;
  machines: CloudComputerMachine[];
  maxComputers: number;
}

// 按 deviceLink bridge 引用与账号归属隔离的云主机缓存（stale-while-revalidate），
// 避免弹窗开关（Dialog.Portal 卸载重建）或弹窗↔设置页切换时云主机卡片先闪空再重拉。
let cloudComputersCacheByApi = new WeakMap<object, CachedCloudComputers>();
subscribeDataOwnerGeneration(() => {
  cloudComputersCacheByApi = new WeakMap<object, CachedCloudComputers>();
});

function readCloudComputersCache(ownerKey: string): CachedCloudComputers | null {
  const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
  if (!api) return null;
  const cached = cloudComputersCacheByApi.get(api);
  return cached && cached.ownerKey === ownerKey ? cached : null;
}

function writeCloudComputersCache(api: object, entry: CachedCloudComputers): void {
  cloudComputersCacheByApi.set(api, entry);
}

type PendingPower = { action: CloudComputerPowerAction; revision: number; afterRead: number };

type CloudComputerWriteError = 'ACCOUNT_REAUTH_REQUIRED' | 'PRECONDITION_FAILED' | 'PERMISSION_DENIED' | 'RESULT_UNKNOWN' | 'FAILED';

export type CloudComputerPowerOutcome =
  | { ok: true }
  | { ok: false; code: 'STATE_CHANGED' | CloudComputerWriteError };

export type CloudComputerReconnectOutcome =
  | { ok: true; expiresAt: string }
  | { ok: false; code: 'UNAVAILABLE' | CloudComputerWriteError };

export interface UseCloudComputersState {
  supported: boolean;
  loading: boolean;
  error: boolean;
  machines: readonly CloudComputerMachine[];
  maxComputers: number;
  pendingPower: Readonly<Record<string, CloudComputerPowerAction>>;
  powerSubmittingId: string | null;
  refresh: () => Promise<void>;
  runPower: (
    machine: CloudComputerMachine,
    action: CloudComputerPowerAction,
  ) => Promise<CloudComputerPowerOutcome>;
  requestReconnect: (machine: CloudComputerMachine) => Promise<CloudComputerReconnectOutcome>;
}

function classifyError(error: unknown): 'STATE_CHANGED' | CloudComputerWriteError {
  const code = extractIpcError(error)?.code;
  switch (code) {
    case 'CLOUD_COMPUTER_STATE_CHANGED':
      return 'STATE_CHANGED';
    case 'ACCOUNT_REAUTH_REQUIRED':
    case 'PRECONDITION_FAILED':
    case 'PERMISSION_DENIED':
    case 'RESULT_UNKNOWN':
      return code;
    default:
      return 'FAILED';
  }
}

function createOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

export function useCloudComputers(options: {
  enabled: boolean;
  onlineDeviceIds?: ReadonlySet<string>;
}): UseCloudComputersState {
  const { enabled, onlineDeviceIds } = options;
  const user = useOptionalAuthUser();
  const generation = useOptionalDataOwnerGeneration();
  const member = enabled && user?.membershipKind === 'org' ? user.id : undefined;
  const org = enabled ? user?.orgId : undefined;
  const accountOwnerKey = JSON.stringify([
    user?.membershipKind === 'org' ? user.id : undefined,
    user?.orgId,
    generation,
  ]);
  const ownerKey = JSON.stringify([member, org, generation]);
  const ownerRef = useRef<string | null>(ownerKey);
  ownerRef.current = ownerKey;

  const initialCache = member && org ? readCloudComputersCache(accountOwnerKey) : null;
  const [state, setState] = useState<{
    owner: string;
    supported: boolean;
    loading: boolean;
    error: boolean;
    machines: CloudComputerMachine[];
    maxComputers: number;
  }>({
    owner: ownerKey,
    supported: initialCache?.supported ?? false,
    loading: Boolean(member && org) && !initialCache,
    error: false,
    machines: initialCache?.machines ?? [],
    maxComputers: initialCache?.maxComputers ?? 0,
  });

  const [pending, setPending] = useState<Record<string, PendingPower>>({});
  const [powerSubmittingId, setPowerSubmittingId] = useState<string | null>(null);
  const operationIdsRef = useRef(new Map<string, string>());
  const inflightRef = useRef<Promise<void> | null>(null);
  const readSequence = useRef(0);
  const prevOnlineRef = useRef<ReadonlySet<string>>(new Set());

  const applyResult = useCallback((
    targetOwner: string,
    api: object,
    ownerStamp: DataOwnerGeneration,
    result: CloudComputerListResult,
    readNumber: number,
  ) => {
    if (ownerRef.current !== targetOwner || !isDataOwnerGenerationCurrent(ownerStamp)) return;
    if (result.supported) {
      const accountKey = ownerStamp.dataOwnerId?.trim() || 'local';
      recordKnownCloudDeviceIds(
        result.machines.map((machine) => machine.deviceId).filter((id): id is string => Boolean(id)),
        accountKey,
      );
    }
    writeCloudComputersCache(api, {
      ownerKey: targetOwner,
      supported: result.supported,
      machines: result.machines,
      maxComputers: result.maxComputers,
    });
    setState({
      owner: targetOwner,
      supported: result.supported,
      loading: false,
      error: false,
      machines: result.machines,
      maxComputers: result.maxComputers,
    });
    setPending((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      const next: Record<string, PendingPower> = {};
      for (const [key, operation] of Object.entries(prev)) {
        if (readNumber <= operation.afterRead) next[key] = operation;
      }
      for (const machine of result.machines) {
        const key = machine.computerId ?? machine.id;
        const operation = prev[key];
        if (!operation || next[key]) continue;
        const power = machine.power;
        const settled = power && power.revision > operation.revision && (
          power.failed || (!isCloudComputerTransitioning(machine) &&
            power.state === (operation.action === 'stop' ? 'stopped' : 'running'))
        );
        if (!settled) next[key] = operation;
      }
      return next;
    });
  }, []);

  const refresh = useCallback(async (afterPowerWrite = false) => {
    if (!member || !org) return;
    const api = window.electronAPI?.deviceLink;
    const read = api?.cloudComputerList;
    if (!api || !read) return;
    const targetOwner = ownerRef.current;
    if (targetOwner !== ownerKey) return;
    if (afterPowerWrite && inflightRef.current) await inflightRef.current;
    if (ownerRef.current !== targetOwner) return;
    if (inflightRef.current) return inflightRef.current;

    const readNumber = ++readSequence.current;
    const ownerStamp = getDataOwnerGeneration();
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const result = await read();
        applyResult(targetOwner, api, ownerStamp, result, readNumber);
      } catch {
        if (ownerRef.current === targetOwner) {
          setState((prev) =>
            prev.owner === targetOwner
              ? { ...prev, loading: false, error: true }
              : {
                  owner: targetOwner,
                  supported: false,
                  loading: false,
                  error: true,
                  machines: [],
                  maxComputers: 0,
                },
          );
        }
      } finally {
        if (inflightRef.current === task) inflightRef.current = null;
      }
    })();
    inflightRef.current = task;
    return task;
  }, [applyResult, member, org, ownerKey]);

  useEffect(() => {
    ownerRef.current = ownerKey;
    operationIdsRef.current.clear();
    setPending({});
    setPowerSubmittingId(null);
    if (!member || !org) {
      setState({
        owner: ownerKey,
        supported: false,
        loading: false,
        error: false,
        machines: [],
        maxComputers: 0,
      });
      return;
    }
    const cached = readCloudComputersCache(accountOwnerKey);
    setState({
      owner: ownerKey,
      supported: cached?.supported ?? false,
      loading: !cached,
      error: false,
      machines: cached?.machines ?? [],
      maxComputers: cached?.maxComputers ?? 0,
    });
    void refresh();
    return () => {
      if (ownerRef.current === ownerKey) ownerRef.current = null;
    };
  }, [accountOwnerKey, member, org, ownerKey, refresh]);

  const currentMachines = state.owner === ownerKey ? state.machines : [];
  const pendingPower = useMemo(() => Object.fromEntries(
    Object.entries(pending).map(([key, operation]) => [key, operation.action]),
  ), [pending]);

  const needsPolling = useMemo(() => {
    const now = Date.now();
    return currentMachines.some(
      (machine) =>
        isCloudComputerTransitioning(machine)
        || hasActiveReconnectWindow(machine, now)
        || Boolean(pendingPower[machine.computerId ?? machine.id]),
    );
  }, [currentMachines, pendingPower]);

  // Trigger an immediate refresh when a reconnecting machine comes back online on Device Link.
  useEffect(() => {
    const nextOnline = onlineDeviceIds ?? new Set<string>();
    const prevOnline = prevOnlineRef.current;
    prevOnlineRef.current = nextOnline;
    if (currentMachines.length === 0) return;
    const now = Date.now();
    const reconnected = currentMachines.some(
      (machine) =>
        machine.deviceId
        && hasActiveReconnectWindow(machine, now)
        && nextOnline.has(machine.deviceId)
        && !prevOnline.has(machine.deviceId),
    );
    if (reconnected) {
      void refresh();
    }
  }, [currentMachines, onlineDeviceIds, refresh]);

  // Controlled polling: 0 timers when idle or hidden.
  useEffect(() => {
    if (!member || !org || !needsPolling) return;
    let timer: ReturnType<typeof setInterval> | null = null;

    const start = () => {
      if (timer || document.visibilityState === 'hidden') return;
      timer = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        void refresh();
      }, TRANSITION_POLL_MS);
    };

    const stop = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        stop();
      } else {
        void refresh();
        start();
      }
    };

    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [member, needsPolling, org, refresh]);

  const runPower = useCallback(
    async (
      machine: CloudComputerMachine,
      action: CloudComputerPowerAction,
    ): Promise<CloudComputerPowerOutcome> => {
      const api = window.electronAPI?.deviceLink?.cloudComputerPower;
      if (!api || !machine.computerId || machine.power === undefined) {
        return { ok: false, code: 'FAILED' };
      }
      const computerId = machine.computerId;
      const revision = machine.power.revision;
      const opKey = `${computerId}:${action}:${revision}`;
      let operationId = operationIdsRef.current.get(opKey);
      if (!operationId) {
        operationId = createOperationId();
        operationIdsRef.current.set(opKey, operationId);
      }

      const targetOwner = ownerRef.current;
      setPowerSubmittingId(computerId);
      try {
        await api({ computerId, action, operationId, revision });
        if (ownerRef.current === targetOwner) {
          operationIdsRef.current.delete(opKey);
          const afterRead = readSequence.current;
          setPending((prev) => ({ ...prev, [computerId]: { action, revision, afterRead } }));
          void refresh(true);
        }
        return { ok: true };
      } catch (error) {
        const code = classifyError(error);
        if (code === 'RESULT_UNKNOWN' && ownerRef.current === targetOwner) {
          void refresh(true);
        }
        if (code === 'STATE_CHANGED' && ownerRef.current === targetOwner) {
          operationIdsRef.current.delete(opKey);
          void refresh();
        }
        return { ok: false, code };
      } finally {
        if (ownerRef.current === targetOwner) {
          setPowerSubmittingId((curr) => (curr === computerId ? null : curr));
        }
      }
    },
    [refresh],
  );

  const requestReconnect = useCallback(
    async (machine: CloudComputerMachine): Promise<CloudComputerReconnectOutcome> => {
      const api = window.electronAPI?.deviceLink?.cloudComputerReconnect;
      if (!api || !machine.computerId) {
        return { ok: false, code: 'FAILED' };
      }
      const targetOwner = ownerRef.current;
      try {
        const result = await api(machine.computerId);
        if (ownerRef.current === targetOwner) {
          setState((prev) =>
            prev.owner !== targetOwner
              ? prev
              : {
                  ...prev,
                  machines: prev.machines.map((item) =>
                    item.computerId === machine.computerId
                      ? { ...item, reconnect: { expiresAt: result.expiresAt } }
                      : item,
                  ),
                },
          );
          void refresh();
        }
        return { ok: true, expiresAt: result.expiresAt };
      } catch (error) {
        const code = classifyError(error);
        if (code === 'STATE_CHANGED') {
          if (ownerRef.current === targetOwner) void refresh();
          return { ok: false, code: 'UNAVAILABLE' };
        }
        if (code === 'RESULT_UNKNOWN' && ownerRef.current === targetOwner) {
          void refresh(true);
        }
        return { ok: false, code };
      }
    },
    [refresh],
  );

  return {
    supported: state.owner === ownerKey ? state.supported : false,
    loading: state.owner === ownerKey ? state.loading : false,
    error: state.owner === ownerKey ? state.error : false,
    machines: currentMachines,
    maxComputers: state.owner === ownerKey ? state.maxComputers : 0,
    pendingPower,
    powerSubmittingId,
    refresh,
    runPower,
    requestReconnect,
  };
}
