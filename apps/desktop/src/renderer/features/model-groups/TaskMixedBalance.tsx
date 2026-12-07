import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLiveQuotaForeground } from '@/hooks/useLiveQuotaForeground';

import { routeBalanceSignature, useSelectionBalance, type RouteBalance } from './relationGraph';

import type { ModelGroupsConfig } from '../../../shared/modelGroups';

export interface TaskMixedBalanceSource {
  config: ModelGroupsConfig | null | undefined;
  routeId: string | null;
  providerId: string | null;
  modelId?: string | null;
  modelName?: string | null;
  running: boolean;
}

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
  const shown = balance && balance.left != null && balance.usageCard ? balance : null;
  const signature = routeBalanceSignature(shown);
  const latest = useRef(shown);
  latest.current = shown;
  useEffect(() => { onChange(latest.current); }, [signature, onChange]);
  return null;
}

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
