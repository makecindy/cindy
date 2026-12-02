/**
 * 任务右下角用量指示器要写的混合余额从哪来(2026-11-30 用户裁决：任务选的是一条路由，或一个有几个账号的本机供应商时，写成员的
 * 平均余额，不写任务此刻落在的那一个账号)。读取放在这里，指示器(components/status)只拿算好的结果去写——它们不依赖智能路由
 * 的数据层。只管在本机运行的任务：在另一台电脑上运行的不给来源，指示器照旧按那台电脑的账号显示。
 * 读取开销见 relationGraph.tsx 的 useSelectionBalance：只读这个任务自己用到的那条路由或那个供应商；
 * 路由解析只看已有额度快照，订阅账号打开及一轮结束后定向读取，隐藏窗口停止读取。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';

import { routeBalanceSignature, useSelectionBalance, type RouteBalance } from './relationGraph';

import type { ModelGroupsConfig } from '../../../shared/modelGroups';

export interface TaskMixedBalanceSource {
  /** 这台电脑的智能路由配置；还没读到时为 null(那时只按供应商查)。 */
  config: ModelGroupsConfig | null | undefined;
  /** 任务绑着的路由；没绑为 null。 */
  routeId: string | null;
  /** 任务(或下一条消息)用的本机供应商；没绑路由时按它查是不是有几个账号。 */
  providerId: string | null;
  /** 任务(或下一条消息)当前选中的具体模型：按这个模型筛成员与配额窗口，不拿整个账号或无关来源的综合数代表它。 */
  modelId?: string | null;
  /** 当前模型的显示名(用于标题和插件引擎窗口匹配)。 */
  modelName?: string | null;
  /** 任务是不是正在跑：一轮结束后重读一遍(那一轮刚用掉额度)。 */
  running: boolean;
}

/** 真正去读的那一个：只在给了来源时才挂上(读取用到的那些订阅不该在每个任务里都开着)。 */
function Reader({ source, onChange }: { source: TaskMixedBalanceSource; onChange: (balance: RouteBalance | null) => void }) {
  const foreground = useLiveQuotaForeground(true);
  const [turns, setTurns] = useState(0);
  const wasRunning = useRef(source.running);
  useEffect(() => {
    if (wasRunning.current && !source.running) setTurns((value) => value + 1);
    wasRunning.current = source.running;
  }, [source.running]);
  const balance = useSelectionBalance(
    source.config,
    { routeId: source.routeId, providerId: source.providerId, modelId: source.modelId, modelName: source.modelName },
    { enabled: foreground, refreshKey: turns },
  );
  // 读得到数、有成员可列的才算；不然指示器照旧写单个账号的。
  const shown = balance && balance.left != null && balance.usageCard ? balance : null;
  // 内容变了才交出去：结果每次算出来都是新的对象，按对象比较会让指示器跟着一直重画。
  const signature = routeBalanceSignature(shown);
  const latest = useRef(shown);
  latest.current = shown;
  useEffect(() => { onChange(latest.current); }, [signature, onChange]);
  return null;
}

/**
 * 把读到的混合余额交给里面的指示器。`source` 为 null(任务不在本机运行、任务视图看不见)时不读，里面拿到的是 null；
 * 不该写混合余额(不是路由、供应商只有一个账号、读不到)时也是 null。
 */
export function TaskMixedBalanceScope({ source, children }: {
  source: TaskMixedBalanceSource | null | undefined;
  children: (balance: RouteBalance | null) => ReactNode;
}) {
  const [balance, setBalance] = useState<RouteBalance | null>(null);
  return (
    <>
      {source ? <Reader source={source} onChange={setBalance} /> : null}
      {children(source ? balance : null)}
    </>
  );
}
