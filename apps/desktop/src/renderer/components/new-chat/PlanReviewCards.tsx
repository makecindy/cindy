import { useCallback } from 'react';

import type { PendingPlanReview, PlanViewerState } from '@/lib/makerChatStore';
import type { PlanAnnotation } from './planAnnotations';
import { PlanViewerCard } from './PlanViewerCard';
import { PlanActionCard } from './PlanActionCard';

interface PlanReviewCardsProps {
  pending: PendingPlanReview;
  onAnnotationsChange: (requestId: string, annotations: PlanAnnotation[]) => void;
  viewerState: PlanViewerState;
  workingDir: string;
  lastExpandedState: 'expanded' | 'half' | 'edit';
  onStateChange: (next: PlanViewerState) => void;
  onCancel?: (requestId: string) => void;
  onRespond: (requestId: string, approved: boolean, feedback?: string) => void;
  keyboardShortcutsEnabled?: boolean;
  inputDeviceActionsEnabled?: boolean;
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
  onAnnotationsChange,
  viewerState,
  workingDir,
  lastExpandedState,
  onStateChange,
  onCancel,
  onRespond,
  keyboardShortcutsEnabled,
  inputDeviceActionsEnabled,
  onPlanContentChange,
}: PlanReviewCardsProps) {
  const annotations = pending.annotations ?? EMPTY_PLAN_ANNOTATIONS;

  const handleAnnotationsChange = useCallback(
    (next: PlanAnnotation[]) => {
      onAnnotationsChange(pending.requestId, next);
    },
    [onAnnotationsChange, pending.requestId],
  );

  const handleViewerCancel = useCallback(() => {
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
        inputDeviceActionsEnabled={inputDeviceActionsEnabled}
        requestId={pending.requestId}
        submitting={pending.submitting}
        onRespond={onRespond}
        onCancel={onCancel ? handleViewerCancel : undefined}
        annotations={annotations}
      />
    </>
  );
}
