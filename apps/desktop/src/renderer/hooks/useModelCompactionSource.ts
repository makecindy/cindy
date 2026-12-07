import { useEffect, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useModelSettingsSource } from '@/components/settings/modelSettingsSource';
import {
  type GlobalCompactionView,
} from '@/lib/modelCompactionSource';
import type {
  ModelCompactionSource,
  ModelContextLimitView,
} from '../../shared/modelContextLimit';

/**
 * 压缩比例的生效来源（模型自定义 > 继承全局 > 内置默认，#12517）。
 *
 * model view 的 payload 只带有效 pct 与「是否模型自定义」；「继承全局」要拿
 * **本机**的全局设置（`maker:model-compaction:global:get`）推导。读取与订阅都在
 * 本 hook 内完成，与 GlobalCompactionSettings 同一拍：
 *   - 全局值写入后 main 广播 providersChanged → 重读（另一窗口改全局也走这里）；
 *   - 账号切换（owner 代次前进）→ 旧账号的值立刻作废，按新账号重读；
 *   - model view 来自另一台设备（云实例设置页的 ModelSettingsSource）时不读本机
 *     全局值 —— 远程端的全局设置不可用时，非自定义的来源保持未知；
 *   - 旧 preload 没有这条通道时，确认该能力不存在后按旧 payload 语义回退内置默认；
 *   - 支持该通道但读取尚未返回、失败或返回无效结果时，来源保持未知（null），不把
 *     未知状态误判为默认；下一条 providersChanged 会重试。
 */
export function useModelCompactionSource(
  compaction: ModelContextLimitView['compaction'],
  localSettingsAvailable = true,
): ModelCompactionSource | null {
  const remote = useModelSettingsSource() !== null || !localSettingsAvailable;
  const [globalState, setGlobalState] = useState<
    { status: 'loading' | 'error' | 'unsupported' } | { status: 'available'; value: GlobalCompactionView }
  >({ status: 'loading' });
  useEffect(() => {
    if (remote) {
      setGlobalState({ status: 'unsupported' });
      return;
    }
    let stale = false;
    let latest = 0;
    const getGlobal = window.electronAPI?.maker?.getGlobalModelCompaction;
    if (typeof getGlobal !== 'function') {
      setGlobalState({ status: 'unsupported' });
      return;
    }
    const read = async () => {
      const request = ++latest;
      const owner = getDataOwnerGeneration();
      setGlobalState({ status: 'loading' });
      try {
        const next = await getGlobal();
        if (!stale && request === latest && isDataOwnerGenerationCurrent(owner)) {
          if (next && Number.isFinite(next.pct) && (next.source === 'global' || next.source === 'default'))
            setGlobalState({ status: 'available', value: next });
          else
            setGlobalState({ status: 'error' });
        }
      } catch {
        // 读取失败为未知；下一条 providersChanged 再试，不保留可能已过期的来源。
        if (!stale && request === latest && isDataOwnerGenerationCurrent(owner))
          setGlobalState({ status: 'error' });
      }
    };
    void read();
    const unsubscribeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      void read();
    });
    const unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      // 同步清空当前值，旧 owner 的来源不能跨账号显示；read 会捕获新 owner。
      setGlobalState({ status: 'loading' });
      void read();
    });
    return () => {
      stale = true;
      latest += 1;
      unsubscribeProviders?.();
      unsubscribeOwner();
    };
  }, [remote]);
  if (!compaction) return null;
  if (compaction.isCustomized) return 'custom';
  if (remote) return null;
  if (globalState.status === 'unsupported') return 'default';
  if (globalState.status !== 'available') return null;
  return globalState.value.source === 'global' ? 'global' : 'default';
}
