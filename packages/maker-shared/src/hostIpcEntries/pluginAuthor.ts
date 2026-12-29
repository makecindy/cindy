import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const RESOURCE_ID: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true }) as const;
const enumText = (...values: string[]) => ({ type: 'string', enum: values }) as const;

const member = {
  membershipId: text,
  displayName: nullable(text),
  email: nullable(text),
  department: optional(nullable(object({ id: text, name: text }))),
};
const colleague = object({ ...member, active: boolean });
const department = object({ id: text, name: text, parentId: nullable(text), sortOrder: number });
const maintainer = object({
  ...member, id: text, authorizationRole: enumText('creator', 'maintainer'), authorizedAt: optional(text),
});
const reviewStatus = enumText('pending', 'approved', 'rejected', 'cancelled');
const releaseReference = object({
  id: text, version: text, reviewStatus: optional(nullable(reviewStatus)),
  sha256: optional(text), sizeBytes: optional(number), publishedAt: optional(nullable(text)),
  displayUpdatedAt: optional(nullable(text)), icon: optional(nullable(object({ url: text }))),
});
const release = object({
  id: text, version: text, reviewStatus: optional(nullable(reviewStatus)), status: optional(text),
  publishedAt: optional(nullable(text)), createdAt: optional(text),
  review: optional(nullable(object({
    outcome: enumText('approved', 'rejected', 'cancelled'), decidedAt: text,
    reason: nullable(text), actorType: text,
  }))),
  uploadFailure: optional(nullable(object({ code: text, message: text }))),
});
const pluginSummary = {
  id: text, ghostId: text, namespace: optional(nullable(text)), name: text, description: optional(nullable(text)),
  myRole: enumText('creator', 'maintainer'), status: enumText('active', 'disabled', 'archived'),
  disabledBy: optional(nullable(enumText('author', 'organization', 'platform'))), disabledByAdmin: optional(boolean),
  latestReviewEvent: optional(nullable(object({
    id: text, kind: enumText('approved', 'rejected', 'disabled'), at: text, releaseId: nullable(text), actorType: text,
  }))),
  currentRelease: optional(nullable(releaseReference)), latestRelease: optional(nullable(releaseReference)),
  pendingRelease: optional(nullable(releaseReference)),
  downloadStatistics: optional(object({ requestCount: text, last7DaysRequestCount: optional(text) })),
  usageStatistics: optional(object({ usageCount: text, usageCountLast7Days: optional(text) })),
  createdAt: optional(text), updatedAt: optional(text),
};
const visibilityAudienceResult = {
  type: 'oneOf', variants: [
    object({ type: enumText('all') }),
    object({
      type: enumText('matchAny'), membershipIds: optional(array(text)), departmentIds: optional(array(text)),
      emails: optional(array(text)), roles: optional(array(text)),
    }),
  ],
} as const;
const pluginDetail = object({
  ...pluginSummary,
  visibilityAudience: optional(visibilityAudienceResult),
  visibilityAudienceMembers: optional(array(object(member))),
  lastRejection: optional(nullable(object({ createdAt: text, detail: optional({ type: 'json' }) }))),
});

const VISIBILITY_AUDIENCE: HostIpcSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['all', 'matchAny'] },
    membershipIds: { type: 'array', items: { type: 'string', maxLength: 256 }, maxItems: 1000, optional: true },
    departmentIds: { type: 'array', items: { type: 'string', maxLength: 191 }, maxItems: 500, optional: true },
    emails: { type: 'array', items: { type: 'string', maxLength: 320 }, maxItems: 1000, optional: true },
    roles: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 200, optional: true },
  },
};

const PLUGIN_UPDATE: HostIpcSchema = {
  type: 'object',
  properties: {
    visibilityAudience: { ...VISIBILITY_AUDIENCE, optional: true },
    status: { type: 'string', enum: ['active', 'disabled'], optional: true },
  },
};

const transferRead = { nativeOnly: true, contractVersion: 1, sender: 'trusted-app-renderer', access: 'read',
  audience: ['local'], params: [RESOURCE_ID] } as const;
const subject = object({ authority: text, membershipId: text });
const revision = object({ releaseId: text, sha256: text, displayUpdatedAt: text });
const draftTarget = object({ pluginId: nullable(text), ghostId: text, version: text, expectedRelease: nullable(revision) });
const submission = object({ submissionId: nullable(text), releaseId: text, version: text, submittedAt: nullable(text),
  approvedAt: optional(nullable(text)), cancelledAt: optional(nullable(text)), actions: optional(object({ canCancelReview: boolean })),
  publishSource: text, source: nullable(text), revision, revisionState: text, reviewStatus: nullable(reviewStatus),
  decidedAt: nullable(text), reason: nullable(text) });
export const CONTRIBUTION_PREPARED_RESULT = object({ preparedId: text, instanceId: text, pluginId: nullable(text), ghostId: text,
  name: text, description: text, version: text, sha256: text, sizeBytes: number, releaseNotes: optional(text),
  permissionLabels: optional(array(text)),
  preflight: optional(object({ subject, queriedAt: text, policyVersion: number, target: draftTarget,
    pendingRelease: nullable(object({ releaseId: text, version: text })), blockers: array(object({ code: text, message: text })),
    actions: object({ canSubmit: boolean }) })), expiresAt: text });
export const CONTRIBUTION_TRANSFER_RESULT = object({
  localId: text, stage: enumText('prepared', 'uploading', 'processing', 'complete'), errorCode: nullable(text),
  prepared: CONTRIBUTION_PREPARED_RESULT,
  operation: nullable(object({ subject, operationId: text, status: text, createdAt: text, updatedAt: text, expiresAt: text,
    receipt: nullable(object({ submissionId: text, operationId: text, pluginId: text, releaseId: text, ghostId: text,
      version: text, source: text, submittedAt: text, uploadedPackage: object({ sha256: text, sizeBytes: number }),
      releaseRevision: revision, outcome: text })), submission: nullable(submission),
    failure: nullable(object({ code: text, message: text })) })),
});
const publishing = object({ progress: nullable(object({ transferId: text, uploadId: nullable(text),
  stage: enumText('confirming', 'hashing', 'preparing', 'uploading', 'committing', 'processing', 'succeeded', 'failed', 'expired', 'cancelled'),
  bytesHashed: optional(number), bytesSent: optional(number), totalBytes: optional(number), status: optional(text),
  reviewStatus: optional(nullable(text)), ghostId: optional(nullable(text)), version: optional(nullable(text)),
  pluginName: optional(nullable(text)), orgSlug: optional(nullable(text)),
  failure: optional(nullable(object({ code: text, knownCode: nullable(text), message: text }))),
  errorCode: optional(nullable(text)), message: optional(nullable(text)),
})) });

export const PLUGIN_AUTHOR_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'plugin-author:add-maintainer',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          pluginId: RESOURCE_ID,
          membershipId: { type: 'string', nonBlank: true, maxLength: 191 },
        },
      },
    ],
    result: maintainer,
  },
  {
    channel: 'plugin-author:cancel-review',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: { pluginId: RESOURCE_ID, releaseId: RESOURCE_ID },
      },
    ],
    result: { type: 'void' },
  },
  {
    channel: 'plugin-author:department-members',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          departmentId: { type: 'string', nonBlank: true, maxLength: 191 },
          page: { type: 'number', integer: true },
        },
      },
    ],
    result: object({ members: array(colleague), total: { type: 'number', integer: true } }),
  },
  {
    channel: 'plugin-author:departments',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: array(department),
  },
  {
    channel: 'plugin-author:list-plugins',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', maxLength: 4096, optional: true, nullable: true }],
    result: object({ plugins: array(object(pluginSummary)), nextCursor: nullable(text) }),
  },
  {
    channel: 'plugin-author:lookup-colleagues',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      { type: 'array', items: { type: 'string', nonBlank: true, maxLength: 128 }, maxItems: 500 },
    ],
    result: array(colleague),
  },
  {
    channel: 'plugin-author:maintainers',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [RESOURCE_ID],
    result: array(maintainer),
  },
  {
    channel: 'plugin-author:plugin',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [RESOURCE_ID],
    result: pluginDetail,
  },
  {
    channel: 'plugin-author:releases',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          pluginId: RESOURCE_ID,
          cursor: { type: 'string', nonBlank: true, maxLength: 4096, optional: true },
        },
      },
    ],
    result: object({ releases: array(release), nextCursor: nullable(text) }),
  },
  {
    channel: 'plugin-author:remove-maintainer',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: { pluginId: RESOURCE_ID, authorizationId: RESOURCE_ID },
      },
    ],
    result: { type: 'void' },
  },
  {
    channel: 'plugin-author:search-colleagues',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 254 }],
    result: array(colleague),
  },
  {
    channel: 'plugin-author:update-plugin',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: { pluginId: RESOURCE_ID, update: PLUGIN_UPDATE },
      },
    ],
    result: pluginDetail,
  },
  { ...transferRead, documentScope: 'connection', channel: 'plugin-contributions:status', result: CONTRIBUTION_TRANSFER_RESULT },
  { ...transferRead, documentScope: 'connection', channel: 'plugin-publisher:status', result: publishing },
];
