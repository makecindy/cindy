import { useCallback, useEffect, useState } from 'react';

import type { PendingPlanReview, PlanViewerState } from '@/lib/makerChatStore';
import type { PlanAnnotation } from './planAnnotations';
import { PlanViewerCard } from './PlanViewerCard';
import { PlanActionCard } from './PlanActionCard';

interface PlanReviewCardsProps {
  pending: PendingPlanReview;
  viewerState: PlanViewerState;
  workingDir: string;
  lastExpandedState: 'expanded' | 'half' | 'edit';
  onStateChange: (next: PlanViewerState) => void;
  onCancel?: (requestId: string) => void;
  onRespond: (requestId: string, approved: boolean, feedback?: string) => void;
  keyboardShortcutsEnabled?: boolean;
  onPlanContentChange?: (
    requestId: string,
    planFilePath: string,
    content: string,
    onWriteError?: (message: string) => void,
  ) => void;
}

const EMPTY_PLAN_ANNOTATIONS: PlanAnnotation[] = [];

export function PlanReviewCards({
  pending,
  viewerState,
  workingDir,
  lastExpandedState,
  onStateChange,
  onCancel,
  onRespond,
  keyboardShortcutsEnabled,
  onPlanContentChange,
}: PlanReviewCardsProps) {
  const [annotationsState, setAnnotationsState] = useState<{
    requestId: string;
    items: PlanAnnotation[];
  }>({ requestId: pending.requestId, items: [] });

  useEffect(() => {
    setAnnotationsState((prev) =>
      prev.requestId === pending.requestId ? prev : { requestId: pending.requestId, items: [] },
    );
  }, [pending.requestId]);

  const annotations =
    annotationsState.requestId === pending.requestId ? annotationsState.items : EMPTY_PLAN_ANNOTATIONS;

  const handleAnnotationsChange = useCallback(
    (next: PlanAnnotation[]) => {
      setAnnotationsState({ requestId: pending.requestId, items: next });
    },
    [pending.requestId],
  );

  const handleRespond = useCallback(
    (requestId: string, approved: boolean, feedback?: string) => {
      setAnnotationsState({ requestId, items: [] });
      onRespond(requestId, approved, feedback);
    },
    [onRespond],
  );

  const handleCancel = useCallback(
    (requestId: string) => {
      setAnnotationsState({ requestId, items: [] });
      onCancel?.(requestId);
    },
    [onCancel],
  );

  const handleViewerCancel = useCallback(() => {
    setAnnotationsState({ requestId: pending.requestId, items: [] });
    onCancel?.(pending.requestId);
  }, [onCancel, pending.requestId]);

  return (
    <>
      <PlanViewerCard
        pending={pending}
        viewerState={viewerState}
        workingDir={workingDir}
        lastExpandedState={lastExpandedState}
        onStateChange={onStateChange}
        onPlanContentChange={onPlanContentChange}
        onCancel={onCancel ? handleViewerCancel : undefined}
        annotations={annotations}
        onAnnotationsChange={handleAnnotationsChange}
      />
      <PlanActionCard
        keyboardShortcutsEnabled={keyboardShortcutsEnabled}
        requestId={pending.requestId}
        onRespond={handleRespond}
        onCancel={onCancel ? handleViewerCancel : undefined}
        annotations={annotations}
      />
    </>
  );
}
