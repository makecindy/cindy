import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { GhostFormAnswer } from '@/../shared/ghostForm';
import type { GhostFormRequest } from './GhostFormDialog';

const GhostFormDialog = lazy(() =>
  import('./GhostFormDialog').then((module) => ({ default: module.GhostFormDialog })),
);

async function sendAnswer(requestId: string, answer: GhostFormAnswer): Promise<void> {
  try {
    await window.electronAPI.ghosts?.resolveForm?.(requestId, answer);
  } catch {
  }
}

export function GhostFormDialogHost() {
  const [current, setCurrent] = useState<GhostFormRequest | null>(null);
  const currentRef = useRef<GhostFormRequest | null>(null);
  currentRef.current = current;
  const answered = useRef(new Set<string>());

  useEffect(() => {
    const api = window.electronAPI.ghosts;
    const offRequest = api?.onFormRequest?.((payload) => {
      if (!payload || typeof payload.requestId !== 'string' || !payload.spec || !Array.isArray(payload.spec.fields)) return;
      const previous = currentRef.current;
      if (previous && previous.requestId !== payload.requestId) void sendAnswer(previous.requestId, { outcome: 'cancel' });
      setCurrent(payload);
    });
    const offDismiss = api?.onFormDismissed?.(({ requestId }) => {
      setCurrent((value) => (value && value.requestId === requestId ? null : value));
    });
    return () => {
      offRequest?.();
      offDismiss?.();
      const open = currentRef.current;
      if (open) void sendAnswer(open.requestId, { outcome: 'cancel' });
    };
  }, []);

  if (!current) return null;
  const requestId = current.requestId;
  return (
    <Suspense fallback={null}>
      <GhostFormDialog
        key={requestId}
        request={current}
        onDone={(answer) => {
          if (answered.current.has(requestId)) return;
          answered.current.add(requestId);
          void sendAnswer(requestId, answer);
          setCurrent((value) => (value && value.requestId === requestId ? null : value));
        }}
      />
    </Suspense>
  );
}
