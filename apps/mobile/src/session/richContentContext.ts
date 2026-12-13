import { createContext, useContext, useEffect, useState } from 'react';
import type { RichContentRuntime } from './richContentRuntime';

export const RichContentContext = createContext<RichContentRuntime | null>(null);

export interface DeferredRichContentSlot {
  pool: string;
  limit: number;
}

export function useDeferredRichContent(
  active: boolean,
  identity: string,
  defer = true,
  slot?: DeferredRichContentSlot,
): boolean {
  const runtime = useContext(RichContentContext);
  const [admitted, setAdmitted] = useState<{ runtime: RichContentRuntime; identity: string; slotPool?: string } | null>(null);
  const slotPool = slot?.pool;
  const slotLimit = slot?.limit;
  const hasSlotPool = Boolean(slotPool && slotLimit && slotLimit > 0);
  const ready = admitted?.runtime === runtime && admitted?.identity === identity && admitted?.slotPool === (hasSlotPool ? slotPool : undefined);
  useEffect(() => {
    if (!hasSlotPool) return;
    if (!active) { setAdmitted(null); return; }
    if (!runtime || !slotPool || !slotLimit) return;
    return runtime.requestSlot(slotPool, identity, slotLimit, () => setAdmitted({ runtime, identity, slotPool }));
  }, [active, hasSlotPool, identity, runtime, slotPool, slotLimit]);
  useEffect(() => {
    if (hasSlotPool) return;
    if (!active) { setAdmitted(null); return; }
    if (!runtime || !defer || ready) return;
    return runtime.request(() => setAdmitted({ runtime, identity }));
  }, [active, hasSlotPool, ready, defer, identity, runtime]);
  return active && (!runtime || (!hasSlotPool && !defer) || ready);
}
