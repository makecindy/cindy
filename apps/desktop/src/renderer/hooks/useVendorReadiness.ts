/**
 * useVendorReadiness — M33: Vendor 就绪状态 hook（F7-mini）
 * ---------------------------------------------------------------------------
 * 输出统一的 Readiness 枚举。判定分两条**正交**的轴：
 *
 *   1. 有没有可用来源（与 agent 类型无关，唯一真相）：
 *        connectedProvidersForAgent(providers, agent).length > 0 → 'ready' | 'unauthenticated'
 *      cc 由 XD 网关 key / claude.ai 订阅满足；codex 由 codex OAuth / XD key 满足 —— 同一条规则，
 *      与 useConnectedSource（渲染期空態判定）同源，这里在 send 门禁时刻现拉一次避免 stale。
 *   2. 运行时前提（cc / codex / pi）：本地二进制缺失时先拦截。
 *      断网首装时三者都可能尚未安装，联网后在后台补装。
 *
 * revalidate() 供 send 门禁 / DropdownMenu onOpenChange(true) 时手动触发，不自动轮询。
 */

import { useCallback, useEffect, useState } from 'react';

import { connectedProvidersForAgent, type AgentKind, type ProviderView } from '@cindy/model-providers';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { getCachedProvidersSnapshot } from '@/lib/providersSnapshotStore';

export type Readiness = 'ready' | 'unauthenticated' | 'binary-missing' | 'loading';

/**
 * 三个 agent 都依赖 Cindy 管理的本地运行时。二进制缺失和模型来源未连接是
 * 两种不同的恢复路径，不能把缺包状态伪装成未授权。
 */
export function readinessFromBinaryStatus(
  vendorKey: 'cc' | 'codex' | 'pi',
  binaryReady: boolean,
): Readiness | null {
  return binaryReady ? null : 'binary-missing';
}

let inflightListProviders: {
  ownerGen: DataOwnerGeneration;
  promise: Promise<{ providers: ProviderView[] }>;
} | null = null;

function listProvidersForReadiness(allowDedupe: boolean): Promise<{ providers: ProviderView[] }> {
  const ownerGen = getDataOwnerGeneration();
  if (allowDedupe && inflightListProviders && isDataOwnerGenerationCurrent(inflightListProviders.ownerGen)) {
    return inflightListProviders.promise;
  }
  const promise = window.electronAPI.maker.listProviders().finally(() => {
    if (inflightListProviders?.promise === promise) {
      inflightListProviders = null;
    }
  });
  if (allowDedupe) {
    inflightListProviders = { ownerGen, promise };
  } else if (inflightListProviders && isDataOwnerGenerationCurrent(inflightListProviders.ownerGen)) {
    // Explicit fresh revalidation supersedes any earlier background/mount read.
    inflightListProviders = null;
  }
  return promise;
}

export function useVendorReadiness(
  vendorKey: 'cc' | 'codex' | 'pi',
  options?: { eager?: boolean; trackState?: boolean },
): {
  readiness: Readiness;
  revalidate: (opts?: { includeSuspended?: boolean; skipBinary?: boolean }) => Promise<Readiness>;
} {
  const eager = options?.eager !== false;
  const trackState = options?.trackState !== false;
  const [readiness, setReadiness] = useState<Readiness>('loading');

  const commitReadiness = useCallback(
    (next: Readiness): Readiness => {
      if (trackState) {
        setReadiness((prev) => (prev === next ? prev : next));
      }
      return next;
    },
    [trackState],
  );

  const runRevalidate = useCallback(
    async (
      opts?: { includeSuspended?: boolean; skipBinary?: boolean },
      allowDedupe = false,
    ): Promise<Readiness> => {
      const agent: AgentKind = vendorKey === 'cc' ? 'claude-code' : vendorKey === 'pi' ? 'pi' : 'codex';
      const includeSuspended = opts?.includeSuspended === true;

      // 轴 1 快速通道(对齐 device-link 远端快照复用策略):本地 owner-scoped 快照已显示存在
      // 可用来源时直接复用,跳过热发送路径上的重型 maker:provider:list(含 allowSideEffects、
      // 订阅池与 Windows DPAPI 解密)。快照缺失或显示未就绪时仍实时探测——旧快照只放行、不误拦。
      const cachedSnapshot = getCachedProvidersSnapshot();
      const cachedSourceReady =
        cachedSnapshot !== null &&
        connectedProvidersForAgent(cachedSnapshot.providers, agent, { includeSuspended }).length > 0;

      // 轴 2(正交于来源):本地二进制是运行时前提,缺了连发都发不了 → 优先返回 binary-missing。
      // binary 状态走 maker:agent:status(..., { binaryOnly: true }),只取同步 binaryReady,
      // 不触发 agent.getAuthState() 子进程探测(`claude auth status` / Codex auth link 对账)。
      // skipBinary:SSH 任务在远端主机运行、使用远端运行时,本机缺包不应拦截。
      const needBinary = !opts?.skipBinary;
      const needProviders = !cachedSourceReady;

      if (needBinary && trackState && eager) {
        setReadiness((prev) => (prev === 'ready' || prev === 'loading' ? prev : 'loading'));
      }

      const [statusResult, providersResult] = await Promise.allSettled([
        needBinary
          ? window.electronAPI.maker.agent.getStatus(agent, { binaryOnly: true })
          : Promise.resolve(null),
        needProviders
          ? listProvidersForReadiness(allowDedupe)
          : Promise.resolve(null),
      ]);

      if (needBinary) {
        if (statusResult.status === 'fulfilled') {
          const status = statusResult.value as {
            binaryReady: boolean;
            authReady: boolean;
          };
          const missing = readinessFromBinaryStatus(vendorKey, status.binaryReady);
          if (missing) return commitReadiness(missing);
        } else {
          // status 查询失败(罕见 IPC 错):codex / pi 保守判未就绪,引导用户去连接,不误放行。
          // cc 原本不依赖此查询,失败时只看来源轴,缺失运行时仍由启动任务时报错兜底。
          if (vendorKey !== 'cc') return commitReadiness('unauthenticated');
        }
      }

      if (cachedSourceReady) return commitReadiness('ready');

      let providers: ProviderView[] = [];
      if (providersResult.status === 'fulfilled' && providersResult.value) {
        providers = providersResult.value.providers;
      }
      // includeSuspended:已建会话的发送门禁传 true —— 供应商级停用是准入轴,不打断
      // 运行中会话,门禁只回答「凭证还连着吗」;全停时把继续发送判成 unauthenticated
      // 会误堵旧会话(PR #744 review 第十七轮)。新路由(草稿)保持准入口径。
      const next: Readiness =
        connectedProvidersForAgent(providers, agent, { includeSuspended }).length > 0
          ? 'ready'
          : 'unauthenticated';
      return commitReadiness(next);
    },
    [commitReadiness, eager, trackState, vendorKey],
  );

  const revalidate = useCallback(
    (opts?: { includeSuspended?: boolean; skipBinary?: boolean }) => runRevalidate(opts, false),
    [runRevalidate],
  );

  useEffect(() => {
    if (!eager) return;
    void runRevalidate(undefined, true);
  }, [eager, runRevalidate]);

  return { readiness, revalidate };
}
