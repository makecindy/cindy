import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { orcaWorkflowsFor } from '@/lib/makerTransport';
import { toast } from '@/lib/toast';
import { clearWorkerAttention } from './workerAttentionStore';

type FocusResult = 'applied' | 'superseded';

interface FocusOptions {
  isCurrent?: () => boolean;
  isDone: boolean;
  acknowledgeDone?: (workerId: string) => Promise<boolean>;
  refresh: () => Promise<unknown>;
}

interface FocusQueue {
  latest: object | null;
  sending: boolean;
  pending: { start: () => void; supersede: () => void } | null;
}

const focusQueues = new Map<string, FocusQueue>();

export function switchOrcaWorkerFocus(
  leadSessionId: string,
  workerId: string,
  options: FocusOptions,
): Promise<FocusResult> {
  const owner = getDataOwnerGeneration();
  const deviceId = getSessionDeviceId(leadSessionId) ?? null;
  const scope = JSON.stringify([leadSessionId, deviceId, owner.dataOwnerId, owner.generation]);
  const queue = focusQueues.get(scope) ?? { latest: null, sending: false, pending: null };
  const intent = {};
  queue.latest = intent;
  focusQueues.set(scope, queue);

  const isLatest = () => queue.latest === intent;
  const current = () => isLatest() && options.isCurrent?.() !== false
    && isDataOwnerGenerationCurrent(owner) && (getSessionDeviceId(leadSessionId) ?? null) === deviceId;

  return new Promise((resolve, reject) => {
    queue.pending?.supersede();
    const send = async () => {
      try {
        queue.sending = true;
        try {
          if (!current()) return resolve('superseded');
          await orcaWorkflowsFor(leadSessionId).switchFocus({ leadSessionId, workerIdOrLabel: workerId });
        } finally {
          queue.sending = false;
          const next = queue.pending;
          queue.pending = null;
          next?.start();
        }
        if (!current()) return resolve('superseded');
        let acknowledged = false;
        if (options.isDone && options.acknowledgeDone) {
          try {
            acknowledged = await options.acknowledgeDone(workerId);
          } catch (err) {
            if (current()) toast.error(err instanceof Error ? err.message : String(err));
          }
        }
        if (!current()) return resolve('superseded');
        if (!options.isDone || acknowledged) clearWorkerAttention(workerId);
        await options.refresh();
        resolve(current() ? 'applied' : 'superseded');
      } catch (err) {
        if (current()) reject(err);
        else resolve('superseded');
      } finally {
        if (isLatest()) focusQueues.delete(scope);
      }
    };
    if (queue.sending) {
      queue.pending = { start: () => void send(), supersede: () => resolve('superseded') };
    } else {
      void send();
    }
  });
}
