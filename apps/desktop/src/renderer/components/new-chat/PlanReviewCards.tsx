import { useCallback, useEffect, useState } from 'react';

import type { PendingPlanReview, PlanViewerState } from '@/lib/makerChatStore';
import {
  EMPTY_PLAN_ANNOTATION_DRAFT,
  type PlanAnnotation,
  type PlanAnnotationDraft,
} from './planAnnotations';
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
  const [draftState, setDraftState] = useState<{
    requestId: string;
    draft: PlanAnnotationDraft;
  }>({ requestId: pending.requestId, draft: EMPTY_PLAN_ANNOTATION_DRAFT });
  const [focusEditRequest, setFocusEditRequest] = useState(0);

  useEffect(() => {
    setAnnotationsState((prev) =>
      prev.requestId === pending.requestId ? prev : { requestId: pending.requestId, items: [] },
    );
    setDraftState((prev) =>
      prev.requestId === pending.requestId
        ? prev
        : { requestId: pending.requestId, draft: EMPTY_PLAN_ANNOTATION_DRAFT },
    );
  }, [pending.requestId]);

  const annotations =
    annotationsState.requestId === pending.requestId ? annotationsState.items : EMPTY_PLAN_ANNOTATIONS;
  const draft =
    draftState.requestId === pending.requestId ? draftState.draft : EMPTY_PLAN_ANNOTATION_DRAFT;

  const handleAnnotationsChange = useCallback(
    (next: PlanAnnotation[]) => {
      setAnnotationsState({ requestId: pending.requestId, items: next });
    },
    [pending.requestId],
  );

  const handleDraftChange = useCallback(
    (updater: (prev: PlanAnnotationDraft) => PlanAnnotationDraft) => {
      setDraftState((prev) => {
        const base = prev.requestId === pending.requestId ? prev.draft : EMPTY_PLAN_ANNOTATION_DRAFT;
        const next = updater(base);
        return next === base ? prev : { requestId: pending.requestId, draft: next };
      });
    },
    [pending.requestId],
  );

  const handleRespond = useCallback(
    (requestId: string, approved: boolean, feedback?: string) => {
      setAnnotationsState({ requestId, items: [] });
      setDraftState({ requestId, draft: EMPTY_PLAN_ANNOTATION_DRAFT });
      onRespond(requestId, approved, feedback);
    },
    [onRespond],
  );

  const handleViewerCancel = useCallback(() => {
    setAnnotationsState({ requestId: pending.requestId, items: [] });
    setDraftState({ requestId: pending.requestId, draft: EMPTY_PLAN_ANNOTATION_DRAFT });
    onCancel?.(pending.requestId);
  }, [onCancel, pending.requestId]);

  const handleBlankEditBlocked = useCallback(() => {
    if (viewerState === 'minimized') {
      onStateChange(lastExpandedState === 'edit' ? 'expanded' : lastExpandedState);
    } else if (viewerState === 'edit') {
      onStateChange('expanded');
    }
    setFocusEditRequest((prev) => prev + 1);
  }, [viewerState, lastExpandedState, onStateChange]);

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
        draft={draft}
        onDraftChange={handleDraftChange}
        focusEditRequest={focusEditRequest}
      />
      <PlanActionCard
        keyboardShortcutsEnabled={keyboardShortcutsEnabled}
        requestId={pending.requestId}
        onRespond={handleRespond}
        onCancel={onCancel ? handleViewerCancel : undefined}
        annotations={annotations}
        draft={draft}
        onBlankEditBlocked={handleBlankEditBlocked}
      />
    </>
  );
}
