const reviewArtifactConfirmWebContentsIds = new Set<number>();

export function markReviewArtifactConfirmWebContentsId(id: number): void {
  reviewArtifactConfirmWebContentsIds.add(id);
}

export function isReviewArtifactConfirmWebContentsId(id: number): boolean {
  return reviewArtifactConfirmWebContentsIds.has(id);
}
