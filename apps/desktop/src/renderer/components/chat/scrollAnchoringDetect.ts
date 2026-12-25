export const ANCHORING_TOLERANCE_PX = 50;

export interface AnchoringDetectArgs {
  prevScrollHeight: number;
  prevScrollTop: number;
  currentScrollHeight: number;
  currentScrollTop: number;
  tolerance?: number;
}

export function detectScrollAnchoringApplied({
  prevScrollHeight,
  prevScrollTop,
  currentScrollHeight,
  currentScrollTop,
  tolerance = ANCHORING_TOLERANCE_PX,
}: AnchoringDetectArgs): boolean {
  const heightDelta = currentScrollHeight - prevScrollHeight;
  if (heightDelta <= 0) return false;
  const scrollTopDelta = currentScrollTop - prevScrollTop;
  return Math.abs(scrollTopDelta - heightDelta) < tolerance;
}
