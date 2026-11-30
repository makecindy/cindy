import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useModelSettingsSource } from '@/components/settings/modelSettingsSource';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import type {
  ModelCatalogThinkingTarget,
  ModelCatalogThinkingView,
} from '../../shared/modelCatalogThinking';

const log = createLogger('UseModelCatalogThinking');
const EMPTY: ModelCatalogThinkingView = { value: null, defaultEffort: null, isCustomized: false };

/**
 * 取给用户看的失败原因：main 的 `[CODE] message` 去掉机器码前缀。main 只在这条路径上带
 * 可执行指引（如「先修正 model-catalog-overrides.json」），把它吞掉会让用户反复保存失败
 * 却看不到唯一的修复方式。
 */
function toDisplayReason(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const message = raw.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();
  return message.length > 0 ? message : undefined;
}

/**
 * 单模型思考档位的本地目录 override。
 *
 * 与 `useModelCatalogImageInput` 同一套纪律：请求不跨 target 存活(generation 守卫)、
 * 不跨账号存活(owner 守卫)、失败时回读真值而不是把乐观值留在界面上。写入成功后 main 会
 * 广播 PROVIDER_CHANGED，这里同时订阅该事件，让「跟随供应商」的括注随目录变化刷新。
 *
 * 语义差异：档位是**数组**而非布尔，所以乐观值是整组档位 + 可选默认档；「跟随供应商」
 * 用 `null` 表达（与图片输入的 `value: null` 同义）。
 */
export function useModelCatalogThinking(target: ModelCatalogThinkingTarget | null) {
  const source = useModelSettingsSource();
  const sourceRef = useRef(source);
  sourceRef.current = source;
  // 远端设备的运行时若没有思考档位覆盖接口，就不能退回本机写入：入口由调用方禁用。
  const unavailable = Boolean(
    source &&
      (!source.maker.getModelCatalogThinking || !source.maker.setModelCatalogThinking),
  );
  const key = JSON.stringify(target);
  const stableTarget = useMemo<ModelCatalogThinkingTarget | null>(() => JSON.parse(key), [key]);
  const [state, setState] = useState({
    ...EMPTY,
    key,
    loading: true,
    saving: false,
    error: false,
    errorReason: undefined as string | undefined,
  });
  const generation = useRef(0);
  /** 在途写入数：广播触发的回读可能在写盘前拿到旧值，不得顶掉写入自己的回声。 */
  const writesInFlight = useRef(0);
  /** 在途写入的目标 key：只有在途写与本次读取是同一个 target 时才跳过回读（见下）。 */
  const writesInFlightKey = useRef<string | null>(null);
  /** 当前渲染周期的 target key 与 run：写入落定时用它判断「用户是否已经切回/切走」。 */
  const latestKey = useRef(key);
  latestKey.current = key;
  const latestRun = useRef<(write?: WriteShape) => Promise<RunResult>>(async () => ({ ok: true }));

  type WriteShape = { tiers: string[] | null; defaultTier: string | null };
  /**
   * 写入结果：`ok` 之外带本次失败原因。失败原因必须随返回值走而不是让调用方读
   * state —— state 是渲染时快照，失败回调里读到的可能是发起保存前的旧值，
   * 导致首次失败显示通用文案、二次失败显示上一次的原因（Greptile P2）。
   */
  type RunResult = { ok: boolean; reason?: string };

  const run = useCallback(
    async (write?: WriteShape): Promise<RunResult> => {
      // 写在途时不发 GET：广播（含本次写入自己触发的那次）可能在写盘前到达，其结果比写入的
      // 回声旧，却会顶掉 generation 使写入结果被丢弃 —— UI 会停在旧值而写其实已经成功。
      if (!write && writesInFlight.current > 0 && writesInFlightKey.current === key) return { ok: true };
      const request = ++generation.current;
      if (!stableTarget) {
        setState({
          ...EMPTY,
          key,
          loading: false,
          saving: false,
          error: false,
          errorReason: undefined,
        });
        return { ok: false };
      }
      const makerApi = sourceRef.current?.maker ?? window.electronAPI?.maker;
      const getThinking = makerApi?.getModelCatalogThinking;
      const setThinking = makerApi?.setModelCatalogThinking;
      if (!getThinking || !setThinking) {
        setState({
          ...EMPTY,
          key,
          loading: false,
          saving: false,
          error: false,
          errorReason: undefined,
        });
        return { ok: false };
      }
      const owner = getDataOwnerGeneration();
      const current = () => request === generation.current && isDataOwnerGenerationCurrent(owner);
      // 乐观更新：写入时立即反映新值；失败时由下方的回读把真值盖回来，不会把乐观值留在
      // 界面上冒充已保存。刷新(GET)保留原值，不产生文案跳变。
      setState((prev) => ({
        ...(write
          ? {
              value: write.tiers,
              isCustomized: write.tiers !== null,
              // 乐观期必须保留本次提交的默认档：下拉菜单在保存期间保持可用（多选不自动关），
              // 用户在第一笔落盘前再勾一档时，抽屉会拿 state.defaultEffort 当 keptDefault ——
              // 这里丢了它，第二笔就会把 null 写回文件，静默清掉用户原有的默认档。
              defaultEffort: write.defaultTier,
            }
          : prev),
        key,
        loading: !write,
        saving: write !== undefined,
        error: false,
        errorReason: undefined,
      }));
      if (write) {
        writesInFlight.current += 1;
        writesInFlightKey.current = key;
      }
      // 写入回声是否真的写进了状态（generation 被切走/切回就会丢）。
      let echoLanded = true;
      try {
        const view = write
          ? await (async () => {
              await setThinking(stableTarget, write.tiers, write.defaultTier);
              return getThinking(stableTarget);
            })()
          : await getThinking(stableTarget);
        echoLanded = current();
        if (echoLanded) {
          setState({ ...view, key, loading: false, saving: false, error: false, errorReason: undefined });
        }
        return { ok: true };
      } catch (error) {
        log.warn('model catalog thinking request failed', error);
        const reason = toDisplayReason(error);
        // 失败时回读已提交的值；回读也失败就退回「跟随供应商」并标记 error，
        // 绝不让乐观值留在界面上冒充已保存。
        if (write && current()) {
          try {
            const view = await getThinking(stableTarget);
            echoLanded = current();
            if (echoLanded) {
              setState({ ...view, key, loading: false, saving: false, error: true, errorReason: reason });
            }
            return { ok: false, reason };
          } catch (readError) {
            log.warn('model catalog thinking recovery read failed', readError);
          }
        }
        echoLanded = current();
        if (echoLanded) {
          setState({ ...EMPTY, key, loading: false, saving: false, error: true, errorReason: reason });
        }
        return { ok: false, reason };
      } finally {
        if (write) {
          writesInFlight.current -= 1;
          if (writesInFlight.current <= 0) writesInFlightKey.current = null;
          // 写入回声丢失且用户又回到同一行（写 A → 切 B → 切回 A）：这行的首次读取当时被
          // 跳过、回声又被 generation 守卫丢弃，界面会永远停在 loading 占位。补一次读取。
          if (!echoLanded && latestKey.current === key) void latestRun.current();
        }
      }
    },
    [stableTarget, key, unavailable],
  );
  latestRun.current = run;

  useEffect(() => {
    setState({
      ...EMPTY,
      key,
      loading: stableTarget !== null,
      saving: false,
      error: false,
      errorReason: undefined,
    });
    // 目录刷新(远端 sync / 账号切换)后重新读回：跟随供应商的显示值可能已经变了。
    // 可选链是必需的：设置抽屉的既有测试只桩了部分 electronAPI，硬调用会让整个抽屉崩掉
    // （与 useModelCatalogImageInput 同一处理）。
    // 远端设置页的目录刷新不广播本机的 PROVIDER_CHANGED：订阅本机事件会误读本机值。
    const unsubscribe = source
      ? undefined
      : window.electronAPI?.maker?.onProvidersChanged?.(() => {
          void run();
        });
    // 订阅在任何 target 状态下都必须交还清理函数：抽屉关闭（target=null）时若直接 return，
    // 订阅会逐次开关累积泄漏 —— 之后每次保存广播都会让泄漏回调调 run()，它 setState(EMPTY)
    // 并递增 generation，把正在保存的回声顶掉，补读前界面会错误显示「跟随供应商」。
    // 空目标只跳过初始 GET（run() 内部对空目标本就是 no-op）。
    if (!stableTarget) {
      return () => {
        unsubscribe?.();
      };
    }
    void run();
    return () => {
      unsubscribe?.();
      generation.current += 1;
    };
  }, [run, stableTarget, key, source]);

  return {
    ...state,
    unavailable,
    /** 声明一组档位；`tiers=null` 恢复「跟随供应商」。 */
    setTiers: (tiers: string[] | null, defaultTier: string | null = null) =>
      run({ tiers, defaultTier }),
  };
}
