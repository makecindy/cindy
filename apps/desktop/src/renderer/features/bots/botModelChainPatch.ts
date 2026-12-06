/**
 * 改伙伴用哪个模型时，能力里要一起改的那几项。伙伴自己的「模型」页与「模型供应商 → 智能路由」页里的伙伴一栏
 * 都用这里，两处存下的形状一样(2026-11-26：伙伴的模型设置也放进智能路由页，不另写一套)。
 */
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { BotCapabilities } from './botStore';

/** Only the fields owned by a model selection belong in a partial profile update. */
export function modelSelectionPatch(previous: BotCapabilities, next: BotCapabilities) {
  const { modelChain, modelChainOverride, modelOverride, harness, model, providerId, effort, fastMode } = next;
  return {
    modelChain, modelChainOverride, modelOverride, harness, model, providerId, effort, fastMode,
    ...(previous.agentDeviceId != null || next.agentDeviceId != null ? { agentDeviceId: next.agentDeviceId ?? null } : {}),
  };
}

function scalarMirror(primary: BotModelRoute) {
  // `modelGroup` 只存在 modelChain / modelChainOverride 的路由项里，不泄漏到 capabilities 顶层(远程白名单会拒)。
  const { modelGroup: _group, ...scalar } = primary;
  return scalar;
}

function withoutTopLevelModelGroup(current: BotCapabilities): BotCapabilities {
  if (!('modelGroup' in current)) return current;
  const { modelGroup: _dropped, ...rest } = current as BotCapabilities & { modelGroup?: unknown };
  return rest;
}

/** 选成这个模型(伙伴只用一个模型，2026-11-26 起不再有备用)；是空的时不改。 */
export function capabilitiesWithModelChain(current: BotCapabilities, modelChain: BotModelRoute[]): BotCapabilities | null {
  const primary = modelChain[0];
  if (!primary) return null;
  const base = withoutTopLevelModelGroup(current);
  return {
    ...base,
    ...scalarMirror(primary),
    ...((base.agentDeviceId != null || primary.agentDeviceId != null)
      ? { agentDeviceId: primary.agentDeviceId ?? null } : {}),
    modelChain,
    modelChainOverride: modelChain,
    modelOverride: {
      model: primary.model,
      providerId: primary.providerId,
      effort: primary.effort,
      fastMode: primary.fastMode,
    },
  };
}

/** 恢复跟随默认：用此刻的默认链，之后默认变了跟着变。 */
export function capabilitiesFollowingDefault(current: BotCapabilities, defaultChain: BotModelRoute[]): BotCapabilities {
  const primary = defaultChain[0];
  const base = withoutTopLevelModelGroup(current);
  return {
    ...base,
    ...(primary ? scalarMirror(primary) : { model: '', providerId: null, effort: '', fastMode: false }),
    ...((base.agentDeviceId != null || primary?.agentDeviceId != null)
      ? { agentDeviceId: primary?.agentDeviceId ?? null } : {}),
    modelOverride: null,
    modelChain: defaultChain,
    modelChainOverride: null,
  };
}

/** 这位伙伴跟随默认模型(没有单独设置)。智能路由页的伙伴一栏与伙伴页都按这一个判断。 */
export function followsDefaultModel(capabilities: Pick<BotCapabilities, 'modelChainOverride'>): boolean {
  return capabilities.modelChainOverride === null;
}

/** 现在显示的链：跟随默认时是默认链。 */
export function displayedModelChain(capabilities: BotCapabilities, defaultChain: BotModelRoute[]): BotModelRoute[] {
  return capabilities.modelChainOverride === null ? defaultChain : capabilities.modelChain;
}

/**
 * 伙伴模型设置页的逐伙伴保存队列：
 * 1. 同一事件里的连续改动(合并供应商路由的 onUnifiedSelect + onAttach)合并为一次提交；
 * 2. 选模型组的两步写入(先记组、预览回来再补具体模型)按伙伴串行，避免并发撞上 profile 版本 CAS；
 * 3. 已由更新一次写入接替的中间态失败不再弹误报。
 */
export function createBuddyModelSaveQueue(options: {
  save(id: string, chain: BotModelRoute[] | null): Promise<void>;
  onError(): void;
  onBusyChange?(busy: boolean): void;
}) {
  const pending = new Map<string, BotModelRoute[] | null>();
  const inFlight = new Set<string>();
  let disposed = false;
  const flush = async (id: string) => {
    if (disposed || inFlight.has(id)) return;
    inFlight.add(id);
    if (inFlight.size === 1) options.onBusyChange?.(true);
    try {
      await Promise.resolve();
      while (!disposed && pending.has(id)) {
        const chain = pending.get(id) ?? null;
        pending.delete(id);
        try {
          await options.save(id, chain);
        } catch {
          if (!disposed && !pending.has(id)) options.onError();
        }
      }
    } finally {
      inFlight.delete(id);
      if (!disposed && inFlight.size === 0) options.onBusyChange?.(false);
    }
  };
  return {
    enqueue(id: string, chain: BotModelRoute[] | null) {
      if (disposed) return;
      pending.set(id, chain);
      void flush(id);
    },
    /** 页面卸载或切换目标时丢弃尚未发出的待写项，已发出的写入照常结束且不再回调旧页面。 */
    dispose() {
      disposed = true;
      pending.clear();
    },
  };
}
