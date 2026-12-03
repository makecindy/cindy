/**
 * Organization plugin release review result, as returned by the author version list
 * (`GET /api/personal/plugins/:pluginId/releases`). Mirrors cindy-server plugin-protocol
 * `management/types.ts` `ManagedReleaseReview` / `ManagedReleaseSummary.review` (#1553).
 *
 * `review` is optional on the wire: null while undecided or without a review record, and absent
 * on older servers — both read as "no recorded result".
 */
export interface ManagedReleaseReview {
  outcome: 'approved' | 'rejected' | 'cancelled';
  decidedAt: string;
  /** Rejection reason; null for approvals and cancellations. */
  reason: string | null;
  /** Server audit actor type, kept as an open string so newer values do not break parsing. */
  actorType: string;
}

/**
 * Why a member upload failed, on the same author version list (cindy-server #1708,
 * `ManagedReleaseSummary.uploadFailure`). A failed upload leaves its reserved version as
 * `reviewStatus: 'rejected'` with `review: null`; only this field tells it apart from a return.
 *
 * Optional on the wire: null when the version did not fail, absent on servers before #1708 — both
 * read as "not a failed upload". `code` is an open string; `message` is written for the author and
 * may be shown as is.
 */
export interface ManagedReleaseUploadFailure {
  code: string;
  message: string;
}
