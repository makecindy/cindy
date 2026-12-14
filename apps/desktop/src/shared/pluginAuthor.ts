import {
  isPluginStatisticCount,
  parsePluginDownloadStatistics,
  VISIBILITY_AUDIENCE_EMAIL_MAX_LENGTH,
  type ManagedReleaseReview,
  type ManagedReleaseUploadFailure,
} from '@cindy/plugin-protocol';
import { z } from 'zod';

const id = z.string().min(1).max(256);
const date = z.string().min(1).max(64);

export const visibilityAudienceSchema = z.union([
  z.object({ type: z.literal('all') }),
  z.object({
    type: z.literal('matchAny'),
    membershipIds: z.array(z.string()).optional(),
    departmentIds: z.array(z.string()).optional(),
    emails: z.array(z.string()).optional(),
    roles: z.array(z.string()).optional(),
  }),
]);
export type AuthorVisibilityAudience = z.infer<typeof visibilityAudienceSchema>;

export function sameAuthorAudience(
  left: AuthorVisibilityAudience | null | undefined,
  right: AuthorVisibilityAudience | null | undefined,
): boolean {
  return audienceKey(left) === audienceKey(right);
}

function audienceKey(audience: AuthorVisibilityAudience | null | undefined): string {
  if (!audience) return 'none';
  if (audience.type === 'all') return 'all';
  const set = (values: readonly string[] | undefined, lower = false) =>
    [...new Set((values ?? []).map((value) => (lower ? value.toLowerCase() : value)))].sort();
  return JSON.stringify([set(audience.membershipIds), set(audience.departmentIds), set(audience.emails, true), set(audience.roles)]);
}

const memberDepartment = z.object({ id, name: z.string().min(1) }).nullable().optional().catch(undefined);

export const memberReferenceSchema = z.object({
  membershipId: id,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  department: memberDepartment,
});
export type AuthorMemberReference = z.infer<typeof memberReferenceSchema>;

const reviewStatus = z.enum(['pending', 'approved', 'rejected', 'cancelled']);
const releaseRef = z.object({
  id,
  version: z.string(),
  reviewStatus: reviewStatus.nullable().optional(),
  sha256: z.string().optional(),
  sizeBytes: z.number().optional(),
  publishedAt: date.nullable().optional(),
  displayUpdatedAt: date.nullable().optional(),
  icon: z.object({ url: z.string().url().startsWith('https://') }).nullable().optional().catch(null),
});

export
const reviewEventSchema = z.object({
  id,
  kind: z.enum(['approved', 'rejected', 'disabled']),
  at: date,
  releaseId: z.string().nullable(),
  actorType: z.string(),
});
export type PersonalReviewEvent = z.infer<typeof reviewEventSchema>;

const downloadStatisticsSchema = z.unknown().transform((value) => parsePluginDownloadStatistics(value));
const usageStatisticsSchema = z.unknown().transform((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!isPluginStatisticCount(raw.usageCount)) return undefined;
  return {
    usageCount: raw.usageCount,
    ...(isPluginStatisticCount(raw.usageCountLast7Days) ? { usageCountLast7Days: raw.usageCountLast7Days } : {}),
  };
});

const personalPluginSummarySchema = z.object({
  id,
  ghostId: id,
  namespace: z.string().nullable().optional(),
  name: z.string(),
  description: z.string().nullable().optional(),
  myRole: z.enum(['creator', 'maintainer']),
  status: z.enum(['active', 'disabled', 'archived']),
  disabledBy: z.enum(['author', 'organization', 'platform']).nullable().optional(),
  disabledByAdmin: z.boolean().optional(),
  latestReviewEvent: reviewEventSchema.nullable().optional(),
  currentRelease: releaseRef.nullable().optional(),
  latestRelease: releaseRef.nullable().optional(),
  pendingRelease: releaseRef.nullable().optional(),
  downloadStatistics: downloadStatisticsSchema.optional(),
  usageStatistics: usageStatisticsSchema.optional(),
  createdAt: date.optional(),
  updatedAt: date.optional(),
});
export type PersonalPluginSummary = z.infer<typeof personalPluginSummarySchema>;

export const personalPluginListSchema = z.object({
  plugins: z.array(personalPluginSummarySchema),
  nextCursor: z.string().nullable(),
});
export type PersonalPluginPage = z.infer<typeof personalPluginListSchema>;

export const personalPluginDetailSchema = z.object({
  plugin: personalPluginSummarySchema.extend({
    visibilityAudience: visibilityAudienceSchema.optional(),
    visibilityAudienceMembers: z.array(memberReferenceSchema).optional(),
    lastRejection: z
      .object({ createdAt: date, detail: z.object({ reason: z.string().nullable().optional() }).passthrough().optional() })
      .nullable()
      .optional(),
  }),
});
export type PersonalPluginDetail = z.infer<typeof personalPluginDetailSchema>['plugin'];

export const publishContextSchema = z.union([
  z.object({ exists: z.literal(false) }),
  z.object({ exists: z.literal(true), pluginId: id, status: z.string(), canEdit: z.literal(false) }),
  z.object({
    exists: z.literal(true),
    pluginId: id,
    status: z.string(),
    canEdit: z.literal(true),
    visibilityAudience: visibilityAudienceSchema,
    visibilityAudienceMembers: z.array(memberReferenceSchema),
  }),
]);
export type PersonalPublishContext = z.infer<typeof publishContextSchema>;

export const colleagueSchema = z.object({
  membershipId: id,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  department: memberDepartment,
  active: z.boolean(),
});
export type Colleague = z.infer<typeof colleagueSchema>;

export const departmentMembersSchema = z.object({
  members: z.array(colleagueSchema),
  total: z.number().int().nonnegative(),
});
export const colleagueSearchSchema = z.object({ members: z.array(colleagueSchema) });

export const departmentSchema = z.object({
  id,
  name: z.string(),
  parentId: z.string().nullable(),
  sortOrder: z.number(),
});
export type AuthorDepartment = z.infer<typeof departmentSchema>;
export const departmentListSchema = z.object({ departments: z.array(departmentSchema) });

export const releaseReviewSchema = z.object({
  outcome: z.enum(['approved', 'rejected', 'cancelled']),
  decidedAt: date,
  reason: z.string().nullable(),
  actorType: z.string(),
});
export type PluginReleaseReview = z.infer<typeof releaseReviewSchema>;
type SameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const RELEASE_REVIEW_MATCHES_PROTOCOL: SameShape<PluginReleaseReview, ManagedReleaseReview> = true;

export const releaseUploadFailureSchema = z.object({ code: z.string(), message: z.string() });
export type PluginReleaseUploadFailure = z.infer<typeof releaseUploadFailureSchema>;
export const RELEASE_UPLOAD_FAILURE_MATCHES_PROTOCOL: SameShape<PluginReleaseUploadFailure, ManagedReleaseUploadFailure> = true;

export const personalReleaseSchema = z.object({
  id,
  version: z.string(),
  reviewStatus: reviewStatus.nullable().optional(),
  status: z.string().optional(),
  publishedAt: date.nullable().optional(),
  createdAt: date.optional(),
  review: releaseReviewSchema.nullable().optional().catch(null),
  uploadFailure: releaseUploadFailureSchema.nullable().optional().catch(null),
});
export type PersonalRelease = z.infer<typeof personalReleaseSchema>;
export const personalReleaseListSchema = z.object({
  releases: z.array(personalReleaseSchema),
  nextCursor: z.string().nullable(),
});
export type PersonalReleasePage = z.infer<typeof personalReleaseListSchema>;

export const personalPluginChangesSchema = z.object({
  changedAt: z.string().nullable(),
  eventCount: z.number().int().nonnegative(),
  readUpdatedAt: z.string().nullable().optional(),
});
export type PersonalPluginChanges = z.infer<typeof personalPluginChangesSchema>;

export const personalPluginReviewReadsSchema = z.object({
  readUpdatedAt: z.string().nullable(),
  reads: z.record(z.string(), z.string()),
});
export type PersonalPluginReviewReads = z.infer<typeof personalPluginReviewReadsSchema>;
export interface PersonalPluginReviewReadInput {
  pluginId: string;
  key: string;
  decidedAt?: string | null;
}

export const ORGANIZATION_REVIEW_ID_PREFIX = 'org:';

export const maintainerSchema = z.object({
  id,
  membershipId: id,
  authorizationRole: z.enum(['creator', 'maintainer']),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  department: memberDepartment,
  authorizedAt: date.optional(),
});
export type PluginMaintainer = z.infer<typeof maintainerSchema>;
export const maintainerListSchema = z.object({ maintainers: z.array(maintainerSchema) });
export const maintainerAddedSchema = z.object({ maintainer: maintainerSchema });
export const cancelledReleaseSchema = z.object({
  release: z.object({ id, version: z.string(), reviewStatus: reviewStatus.nullable().optional() }),
});

export type PersonalPluginUpdate =
  | { visibilityAudience: AuthorVisibilityAudience }
  | { status: 'active' | 'disabled' };

export const PLUGIN_AUTHOR_IPC_ERROR_CODES = [
  'PLUGIN_DISABLED_BY_ADMIN',
  'PLUGIN_REVIEW_REQUIRED',
  'PLUGIN_REVIEW_FINAL',
  'PLUGIN_REVIEW_STATE_CHANGED',
  'PLUGIN_AUDIENCE_VALIDATION_UNAVAILABLE',
  'PLUGIN_MEMBER_LOOKUP_UNAVAILABLE',
  'PLUGIN_MAINTAINER_EXISTS',
  'COMMON_PLUGIN_MANAGED',
] as const;

export const COLLEAGUES_PAGE_SIZE = 50;
export const COLLEAGUE_SEARCH_LIMIT = 20;
export const COLLEAGUE_SEARCH_MAX_LENGTH = 254;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isAudienceEmail(text: string): boolean {
  return text.length <= VISIBILITY_AUDIENCE_EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(text);
}
export const COLLEAGUE_LOOKUP_MAX = 100;

export interface OrganizationReviewSnapshot {
  updates: import('./pluginContributions').PluginReviewUpdate[];
  changeToken: string | null;
}

export interface PluginAuthorRendererApi {
  listPlugins(cursor?: string): Promise<PersonalPluginPage>;
  reviewUpdates(): Promise<OrganizationReviewSnapshot>;
  plugin(pluginId: string): Promise<PersonalPluginDetail>;
  updatePlugin(pluginId: string, update: PersonalPluginUpdate): Promise<PersonalPluginDetail>;
  cancelReview(pluginId: string, releaseId: string): Promise<void>;
  releases(pluginId: string, cursor?: string): Promise<PersonalReleasePage>;
  maintainers(pluginId: string): Promise<PluginMaintainer[]>;
  addMaintainer(pluginId: string, membershipId: string): Promise<PluginMaintainer>;
  removeMaintainer(pluginId: string, authorizationId: string): Promise<void>;
  departments(): Promise<AuthorDepartment[]>;
  departmentMembers(departmentId: string, page: number): Promise<{ members: Colleague[]; total: number }>;
  searchColleagues(query: string): Promise<Colleague[]>;
  lookupColleagues(membershipIds: string[]): Promise<Colleague[]>;
}

export function organizationReviewDecision(plugin: PersonalPluginSummary): {
  status: PersonalReviewEvent['kind'];
  key: string;
  at: string;
  releaseId: string | null;
  version: string | null;
} | null {
  const event = plugin.latestReviewEvent;
  if (!event) return null;
  const release = event.releaseId
    ? [plugin.latestRelease, plugin.pendingRelease, plugin.currentRelease].find((item) => item?.id === event.releaseId) ?? null
    : plugin.currentRelease ?? null;
  return {
    status: event.kind,
    key: event.id,
    at: event.at,
    releaseId: event.releaseId ?? release?.id ?? null,
    version: release?.version ?? null,
  };
}
