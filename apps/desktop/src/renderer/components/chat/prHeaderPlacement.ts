import {
  MAX_STATUS_QUERIES,
  orderSessionPrs,
  prStatusKey,
  type PrStatusKind,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';

type Placement = 'visible' | 'hidden' | 'unknown';

export function activePrRefs(refs: readonly SessionPrRef[]): SessionPrRef[] {
  return refs.filter((ref) => ref.removedAt == null && ref.associationSource !== 'legacy');
}

export function resolvePrHeaderPlacement(
  refs: SessionPrRef[],
  key: string,
  statuses: ReadonlyMap<string, PrStatusResult>,
): Placement {
  const added = refs.find((ref) => prStatusKey(ref) === key);
  if (!added) return 'unknown';
  if (refs.length <= MAX_STATUS_QUERIES) return 'visible';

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
}
