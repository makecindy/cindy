import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { SelfHostedRelayState } from '../../../shared/selfHostedRelay';
import { RelayApproveDialog } from './RelayApproveDialog';
import { closeRelayApproval, useRelayApprovalSelection } from './relayApprovalStore';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';

export function RelayShareGlobalHost({ manualOnly = false }: { manualOnly?: boolean }) {
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  const [state, setState] = useState<SelfHostedRelayState | null>(null);
  const selection = useRelayApprovalSelection();
  const queuedRef = useRef(new Set<string>());
  const [queue, setQueue] = useState<readonly string[]>([]);

  useEffect(() => {
    const api = window.electronAPI?.selfHostedRelay;
    if (!api) return;
    let active = true;
    void api
      .command({ type: 'state' })
      .then((result) => {
        if (active) setState(result.state);
      })
      .catch(() => undefined);
    const off = api.onChanged((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      off();
    };
  }, []);

  const pending = useMemo(() => state?.pendingRequests ?? [], [state]);

  useEffect(() => {
    if (manualOnly) return;
    const fresh = pending.map((item) => item.requestId).filter((id) => !queuedRef.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) queuedRef.current.add(id);
    setQueue((items) => [...items, ...fresh]);
  }, [pending, manualOnly]);

  const selectedId = selection?.requestId;
  useEffect(() => {
    if (!selectedId) return;
    queuedRef.current.add(selectedId);
    setQueue((items) => items.filter((id) => id !== selectedId));
  }, [selectedId]);

  const selected = selectedId ? pending.find((item) => item.requestId === selectedId) ?? null : null;
  useEffect(() => {
    if (selectedId && state && !selected) closeRelayApproval(selectedId);
  }, [selectedId, selected, state]);

  const headId = queue[0] ?? null;
  const queued = headId ? pending.find((item) => item.requestId === headId) ?? null : null;
  useEffect(() => {
    if (headId && !queued) setQueue((items) => items.filter((id) => id !== headId));
  }, [headId, queued]);

  const current = selected ?? queued;

  const close = useCallback(() => {
    if (selectedId) {
      closeRelayApproval(selectedId);
      return;
    }
    setQueue((items) => (items.length > 0 ? items.slice(1) : items));
  }, [selectedId]);

  if (legalTermsGateBlocking || !current || !state?.relay) return null;
  return (
    <RelayApproveDialog
      key={current.requestId}
      request={current}
      relayName={state.relay.name}
      onClose={close}
      returnFocusTo={selection?.trigger}
    />
  );
}
