import type { GhostPermissionItem } from './ghost';
import type { AuthorHistoryEvent, ContributionOperation } from './pluginContributionContract';
export interface ContributionInstallationBinding {
  directory: string;
  approvalToken: string;
}
export interface PreparedPluginContribution {
  preparedId: string;
  instanceId: string;
  pluginId: string | null;
  ghostId: string;
  name: string;
  description: string;
  version: string;
  sha256: string;
  sizeBytes: number;
  releaseNotes?: string;
  permissionLabels?: string[];
  preflight?: import('./pluginContributionContract').ContributionPreflight;
  expiresAt: string;
}

export type MyPluginFilter = 'all' | 'pending' | 'needs_action' | 'published';
export interface ContributionReleaseView {
  releaseId: string;
  version: string;
  sha256: string;
  revision: string;
  uploadedSha256?: string;
  uploadedSizeBytes?: number;
  reviewStatus: 'pending' | 'approved' | 'rejected' | 'cancelled' | null;
  revisionState: 'current' | 'superseded' | 'legacy_unverified';
  submissionId: string | null;
  submittedAt: string | null;
  approvedAt?: string | null;
  cancelledAt?: string | null;
  canCancelReview?: boolean;
  reviewedAt: string | null;
  reason: string | null;
  source: string | null;
  content: {
    name: string;
    description: string;
    iconUrl: string | null;
    permissions: GhostPermissionItem[];
    manifestView: Record<string, unknown>;
  } | null;
}
export interface MyPluginLocalInstance {
  instanceId: string;
  version: string;
  origin: 'local' | 'public';
  enabled: boolean;
}
export type MyPluginLocalInstallation =
  | ({ state: 'installed' } & MyPluginLocalInstance)
  | { state: 'missing' | 'unavailable'; candidates?: MyPluginLocalInstance[] };
export interface MyPluginView {
  pluginId: string;
  name: string;
  description?: string | null;
  displayAuthor?: string | null;
  authorSettings?: { anonymous: boolean; canEdit: boolean } | null;
  publisherKind?: 'official' | 'personal' | null;
  iconUrl: string | null;
  updatedAt: string;
  market: {
    name?: string;
    state: 'available' | 'not_listed' | 'disabled' | 'archived' | 'release_unavailable';
    version: string | null;
    releaseId: string | null;
    reason: string | null;
  };
  latestSubmission: ContributionReleaseView | null;
  listingRevision?: string;
  delistRequest?: { status: 'pending' | 'rejected'; decisionReason?: string };
  actions: { submitUpdate: boolean; viewMarket: boolean };
  localInstanceId: string | null;
  localVersion?: string | null;
  localInstallation?: MyPluginLocalInstallation;
}
export interface MyPluginPageView {
  plugins: MyPluginView[];
  nextCursor: string | null;
  queriedAt: string;
}
export interface MyPluginDetailView {
  plugin: MyPluginView;
  history: AuthorHistoryEvent[];
  nextCursor: string | null;
  queriedAt: string;
}

export interface MyPluginReleasePageView {
  releases: ContributionReleaseView[];
  nextCursor: string | null;
  queriedAt: string;
}

export interface ContributionTransferView {
  localId: string;
  prepared: PreparedPluginContribution;
  stage: 'prepared' | 'uploading' | 'processing' | 'complete';
  operation: ContributionOperation | null;
  errorCode: string | null;
}
export interface PluginReviewUpdate {
  pluginId: string;
  key: string;
  releaseId: string | null;
  version: string | null;
  sha256: string | null;
  revision: string | null;
  status: 'approved' | 'rejected' | 'disabled' | 'archived' | 'revoked' | 'enabled';
  decidedAt: string;
  unread: boolean;
}
export interface PluginContributionsApi {
  reviewUpdates(): Promise<PluginReviewUpdate[]>;
  markReviewRead(pluginId: string, key: string): Promise<void>;
  prepare(
    instanceId: string,
    expected?: ContributionInstallationBinding,
  ): Promise<PreparedPluginContribution>;
  submit(preparedId: string): Promise<ContributionTransferView>;
  status(localId: string): Promise<ContributionTransferView>;
  cancel(localId: string): Promise<void>;
  delist?(input: import('./pluginContributionContract').DelistRequest): Promise<{ status: 'pending' | 'approved' | 'rejected'; version: string; eventId: string; submittedAt: string }>;
  cancelReview(
    pluginId: string,
    release: { releaseId: string; sha256: string; revision: string },
  ): Promise<ContributionReleaseView>;
  discard(preparedId: string): Promise<void>;
  list(input: {
    query: string;
    filter: MyPluginFilter;
    cursor?: string;
  }): Promise<MyPluginPageView>;
  submission(pluginId: string, submissionId: string): Promise<ContributionReleaseView>;
  releases(pluginId: string, cursor?: string): Promise<MyPluginReleasePageView>;
  detail(pluginId: string, cursor?: string): Promise<MyPluginDetailView>;
  setAnonymity(pluginId: string, anonymous: boolean): Promise<MyPluginDetailView>;
}
