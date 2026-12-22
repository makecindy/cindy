export interface ManagedReleaseReview {
  outcome: 'approved' | 'rejected' | 'cancelled';
  decidedAt: string;
  reason: string | null;
  actorType: string;
}

export interface ManagedReleaseUploadFailure {
  code: string;
  message: string;
}
