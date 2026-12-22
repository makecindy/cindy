import { useEffect, useRef } from 'react';

import {
  beginPromptRecommendationPrediction,
  isPromptRecommendationPredictionCurrent,
  recoverPromptRecommendation,
  resolvePromptRecommendationPrediction,
  type PromptRecommendationSnapshot,
} from '@/lib/promptRecommendationStore';

export function usePromptRecommendationPrediction({
  sessionId,
  recommendation,
  canPredict,
  predict,
  snapshotRevision,
}: {
  sessionId: string | undefined;
  recommendation: PromptRecommendationSnapshot | undefined;
  canPredict: boolean;
  snapshotRevision?: number;
  predict: (revision: number, isCurrent: () => boolean) => Promise<string | null>;
}): void {
  const predictRef = useRef(predict);
  predictRef.current = predict;

  useEffect(() => {
    if (sessionId && canPredict && snapshotRevision) recoverPromptRecommendation(sessionId, snapshotRevision);
  }, [sessionId, canPredict, snapshotRevision]);

  useEffect(() => {
    if (!sessionId || !canPredict || recommendation?.phase !== 'candidate') return;
    const revision = recommendation.revision;
    const requestSeq = beginPromptRecommendationPrediction(sessionId, revision);
    if (requestSeq == null) return;
    void predictRef.current(revision, () =>
      isPromptRecommendationPredictionCurrent(sessionId, revision, requestSeq),
    ).then(
      (prompt) => resolvePromptRecommendationPrediction(sessionId, revision, requestSeq, prompt),
      () => resolvePromptRecommendationPrediction(sessionId, revision, requestSeq, null),
    );
  }, [canPredict, recommendation?.phase, recommendation?.revision, sessionId]);
}
