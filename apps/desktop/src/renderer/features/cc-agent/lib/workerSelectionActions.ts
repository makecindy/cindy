import { orcaWorkflowsFor } from '@/lib/makerTransport';
import { toast } from '@/lib/toast';
import { clearWorkerAttention } from './workerAttentionStore';

export async function switchOrcaWorkerFocus(
  leadSessionId: string,
  workerId: string,
  options: {
    isDone: boolean;
    acknowledgeDone?: (workerId: string) => Promise<boolean>;
    refresh: () => Promise<unknown>;
  },
): Promise<void> {
  await orcaWorkflowsFor(leadSessionId).switchFocus({ leadSessionId, workerIdOrLabel: workerId });
  let acknowledged = false;
  if (options.isDone && options.acknowledgeDone) {
    try {
      acknowledged = await options.acknowledgeDone(workerId);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }
  if (!options.isDone || acknowledged) clearWorkerAttention(workerId);
  await options.refresh();
}
