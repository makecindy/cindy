import {
  MAX_STATUS_QUERIES,
  orderSessionPrs,
  prStatusKey,
  type PrStatusKind,
  type SessionPrRef,
} from '@cindy/maker-shared';
import type { PrStatusSource } from '@/contexts/PrRefsContext';

type Placement = 'visible' | 'hidden' | 'unknown';
const STATUS_WAIT_MS = 800;

export function activePrRefs(refs: readonly SessionPrRef[]): SessionPrRef[] {
  return refs.filter((ref) => ref.removedAt == null && ref.associationSource !== 'legacy');
}

export async function resolvePrHeaderPlacement(
  source: PrStatusSource,
  sessionId: string,
  result: unknown,
  key: string,
  signal: AbortSignal,
): Promise<Placement> {
  if (!Array.isArray(result)) return 'unknown';
  const refs = activePrRefs(result);
  const added = refs.find((ref) => prStatusKey(ref) === key);
  if (!added) return 'unknown';
  if (refs.length <= MAX_STATUS_QUERIES) return 'visible';

  let statuses = source.getSuccessfulStatusesForSession(sessionId);
  const placement = (): Placement => {
    const inHeader = (addedFallback: PrStatusKind, otherFallback: PrStatusKind) => {
      const ordered = orderSessionPrs(
        refs,
        (ref) => ref,
        (ref) =>
          statuses.get(prStatusKey(ref)) ?? {
            ok: true,
            status: ref === added ? addedFallback : otherFallback,
          },
      );
      return ordered.indexOf(added) < MAX_STATUS_QUERIES;
    };
    if (inHeader('closed', 'open')) return 'visible';
    return inHeader('open', 'closed') ? 'unknown' : 'hidden';
  };
  const initial = placement();
  if (initial !== 'unknown' || signal.aborted) return initial;
  return new Promise((resolve) => {
    const finish = (value: Placement) => {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', cancel);
      resolve(value);
    };
    const cancel = () => finish('unknown');
    const timer = setTimeout(cancel, STATUS_WAIT_MS);
    const unsubscribe = source.subscribe(() => {
      const snapshot = source.getSuccessfulStatusesForSession(sessionId);
      if (snapshot === statuses) return;
      statuses = snapshot;
      const next = placement();
      if (next !== 'unknown') finish(next);
    });
    signal.addEventListener('abort', cancel, { once: true });
  });
}
