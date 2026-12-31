import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 256 };
const bool = { type: 'boolean' } as const;
const num = { type: 'number' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties } as const);
const array = (items: HostIpcSchema) => ({ type: 'array', items } as const);
const optional = (s: HostIpcSchema): HostIpcSchema => ({ ...s, optional: true });
const nullable = (s: HostIpcSchema): HostIpcSchema => ({ ...s, nullable: true });
const choice = (...values: string[]): HostIpcSchema => ({ ...text, enum: values });
const nt = nullable(text);
const cursor = optional({ ...text, maxLength: 4096 });
const page = object({ pluginId: id, cursor });
const release = object({
  releaseId: text, version: text, sha256: text, revision: text, uploadedSha256: optional(text), uploadedSizeBytes: optional(num),
  reviewStatus: nullable(choice('pending', 'approved', 'rejected', 'cancelled')), revisionState: choice('current', 'superseded', 'legacy_unverified'),
  submissionId: nt, submittedAt: nt, approvedAt: optional(nt), cancelledAt: optional(nt), canCancelReview: optional(bool),
  reviewedAt: nt, reason: nt, source: nt, content: nullable(object({ name: text, description: text, iconUrl: nt,
    permissions: array(object({ key: text, kind: text, labelKey: text, labelArgs: optional({ type: 'record', values: text }),
      detail: optional(text), detailKey: optional(text), detailArgs: optional({ type: 'record', values: text }),
      pageBrowserFeatures: optional(array(object({ uri: text, features: array(text) }))) })), manifestView: { type: 'record', values: { type: 'json' } } })),
});
const local = { instanceId: text, version: text, origin: choice('local', 'public'), enabled: bool };
const plugin = object({
  delistRequest: optional(object({ status: choice('pending', 'rejected'), decisionReason: optional(text) })),
  listingRevision: optional(text), pluginId: text, name: text, description: optional(nt), displayAuthor: optional(nt), iconUrl: nt, updatedAt: text,
  authorSettings: optional(nullable(object({ anonymous: bool, canEdit: bool }))), publisherKind: optional(nullable(choice('official', 'personal'))),
  market: object({ name: optional(text), state: choice('available', 'not_listed', 'disabled', 'archived', 'release_unavailable'), version: nt, releaseId: nt, reason: nt }),
  latestSubmission: nullable(release), actions: object({ submitUpdate: bool, viewMarket: bool }), localInstanceId: nt, localVersion: optional(nt),
  localInstallation: optional({ type: 'oneOf', variants: [object({ state: choice('installed'), ...local }),
    object({ state: choice('missing', 'unavailable'), candidates: optional(array(object(local))) })] }),
});
const history = object({ pluginStatus: optional(choice('archived')), eventId: text, type: text, at: text, releaseId: nt, version: nt,
  submissionId: nt, revision: nullable(object({ releaseId: text, sha256: text, displayUpdatedAt: text })), reason: nt });
const paging = { queriedAt: text, nextCursor: nt };
const reuseKey = { ...text, nonBlank: true, maxLength: 512 };
const reuseAction: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({
      kind: choice('connect'),
      secretKey: reuseKey,
      source: object({ kind: optional(choice('secret', 'connection')), instanceKey: reuseKey, secretKey: reuseKey, accountId: reuseKey }),
    }),
    object({ kind: choice('disconnect'), secretKey: reuseKey, accountId: reuseKey }),
  ],
};
const reuseResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ ok: { type: 'boolean', literal: true } }),
    object({ ok: { type: 'boolean', literal: false }, error: { ...text, nonBlank: true } }),
  ],
};
const inspectTrust = object({
  level: choice('cindy-official', 'reviewed', 'verified-publisher', 'unverified'),
  publisherSigned: bool,
  publisherVerified: bool,
  reviewed: bool,
  publisherName: optional(text),
  publisherKeyId: optional(text),
  reviewerName: optional(text),
  unknownReviewer: optional(bool),
});
const inspectResult = object({
  manifest: { type: 'record', values: { type: 'json' } },
  trust: inspectTrust,
  packageSha256: text,
  unsupportedSlots: array(text),
  iconDataUrl: optional(text),
});
const panelToken = { ...text, nonBlank: true, maxLength: 128 };
const panelScope = { ...text, nonBlank: true, maxLength: 512 };
const panelMediaResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ url: text, kind: choice('image') }),
    object({ url: text, kind: choice('video'), absPath: text, size: num, name: text, ext: text, mimeType: text }),
  ],
};
const handoffFile = object({
  ref: text,
  name: text,
  mimeType: text,
  size: num,
  sha256: text,
  createdAt: num,
  expiresAt: num,
});
const handoffListResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    array(handoffFile),
    object({ files: array(handoffFile), source: nt }),
    { type: 'void' },
  ],
};
const installedTargetInput = object({
  instanceId: id,
  expected: optional(object({ directory: { ...text, nonBlank: true, maxLength: 4096 }, approvalToken: id })),
});
const publisherVisibilityAudience: HostIpcSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['all', 'matchAny'] },
    membershipIds: { type: 'array', items: { type: 'string', maxLength: 256 }, maxItems: 1000, optional: true },
    departmentIds: { type: 'array', items: { type: 'string', maxLength: 191 }, maxItems: 500, optional: true },
    emails: { type: 'array', items: { type: 'string', maxLength: 320 }, maxItems: 1000, optional: true },
    roles: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 200, optional: true },
  },
};
const publisherStartResult = object({ transferId: text, uploadId: nt });
const handoffToken = { ...text, nonBlank: true, maxLength: 512 };
const handoffReceipt = object({
  version: num, instance: handoffToken, streamId: handoffToken, connectionGeneration: num, documentId: handoffToken,
  windowRole: choice('main', 'secondary'), dataOwnerId: handoffToken, ownerGeneration: num, accountDigest: handoffToken,
  profile: handoffToken, challenge: handoffToken, handoffId: { ...text, nonBlank: true, maxLength: 128 },
  journalDigest: handoffToken, sealedAt: num, proof: handoffToken,
});
const handoffAck: HostIpcSchema = {
  type: 'oneOf',
  variants: [object({ version: num, handoffId: text, instance: text, drained: bool }), { type: 'void' }],
};
const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'read' } as const;
const write = { ...read, access: 'write', awaitsAcceptedWork: true } as const;
const interactiveWrite = { ...write, timeoutMs: 9 * 60_000 + 30_000 } as const;
const localPackagePath: HostIpcSchema = { ...text, nonBlank: true, maxLength: 8192 };
const packageSha256: HostIpcSchema = { ...text, nonBlank: true, maxLength: 64 };
const installedGhostResult = object({ ghost: { type: 'record', values: { type: 'json' } } });
const githubPluginRelease = object({
  version: text,
  assetId: num,
  sha256: text,
  size: num,
  prerelease: bool,
});
const githubReleaseResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ status: choice('available', 'current'), release: githubPluginRelease }),
    object({ status: choice('empty', 'sign-in', 'forbidden', 'unavailable') }),
    object({ status: choice('updated'), version: text }),
  ],
};
const githubReleaseInstallResult: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ status: choice('installed'), instanceId: text, version: text }),
    object({ status: choice('invalid', 'empty', 'ambiguous', 'sign-in', 'forbidden', 'not-found', 'unavailable') }),
  ],
};

export const WAVE4_PLUGIN_LIFECYCLE_IPC = [
  { ...read, channel: 'ghosts:acquire-panel-slot',
    params: [id, optional(nullable(panelToken)), optional(panelScope)],
    result: object({ acquired: bool, token: nt }) },
  { ...interactiveWrite, channel: 'ghosts:github-release',
    params: [choice('check', 'update'), id, optional(num)],
    result: githubReleaseResult },
  { ...write, channel: 'ghosts:handoff-list',
    params: [id, optional({ type: 'oneOf', variants: [bool, { ...text, nonBlank: true, maxLength: 512 }] })],
    result: handoffListResult },
  { ...read, channel: 'ghosts:inspect',
    params: [localPackagePath,
      optional(object({ expectedInstalledInstanceId: id, expectedInstalledApproval: id }))],
    result: inspectResult },
  { ...interactiveWrite, channel: 'ghosts:install',
    params: [localPackagePath, object({ expectedPackageSha256: packageSha256, enable: optional(bool) })],
    result: installedGhostResult },
  { ...interactiveWrite, channel: 'ghosts:install-github-release',
    params: [choice('install'), { ...text, maxLength: 512 }, { ...text, maxLength: 128 }],
    result: githubReleaseInstallResult },
  { ...read, channel: 'ghosts:open-retirement',
    params: [id], result: object({ ok: { type: 'boolean', literal: true } }) },
  { ...read, channel: 'ghosts:release-panel-slot',
    params: [id, panelToken, optional(panelScope)],
    result: object({ released: bool }) },
  { ...read, channel: 'ghosts:resolve-panel-media',
    params: [{ ...text, nonBlank: true, maxLength: 2048 }, optional(nullable(choice('attach', 'menu'))), optional(id)],
    result: panelMediaResult },
  { ...write, channel: 'ghosts:reuse-account', params: [id, reuseAction], result: reuseResult },
  { ...interactiveWrite, channel: 'ghosts:update',
    params: [localPackagePath, object({
      expectedPackageSha256: packageSha256,
      expectedInstalledApproval: id,
      expectedInstalledInstanceId: id,
      alwaysConfirm: optional(bool),
    })],
    result: installedGhostResult },
  { ...write, channel: 'plugin-contributions:cancel-review',
    params: [object({ pluginId: id, release: object({ releaseId: id, sha256: text, revision: text }) })], result: release },
  { ...write, channel: 'plugin-contributions:delist',
    params: [object({ pluginId: id, expectedListingRevision: packageSha256, idempotencyKey: id,
      reason: { ...text, nonBlank: true, maxLength: 500 } })],
    result: object({ status: choice('pending', 'approved', 'rejected'), eventId: id, version: text, submittedAt: text }) },
  { ...read, channel: 'plugin-contributions:detail',
    params: [page], result: object({ plugin, history: array(history), ...paging }) },
  { ...write, channel: 'plugin-contributions:handoff-accept', params: [handoffReceipt], result: object({ accepted: bool }) },
  { ...write, channel: 'plugin-contributions:handoff-issue', params: [],
    result: object({ version: num, instance: text, challenge: text }) },
  { ...write, channel: 'plugin-contributions:handoff-return',
    params: [{ ...text, nonBlank: true, maxLength: 128 }], result: handoffAck },
  { ...read, channel: 'plugin-contributions:list',
    params: [object({ query: { ...text, maxLength: 200 }, filter: choice('all', 'pending', 'needs_action', 'published'), cursor })], result: object({ plugins: array(plugin), ...paging }) },
  { ...write, channel: 'plugin-contributions:mark-review-read',
    params: [object({ pluginId: id, key: { ...text, nonBlank: true, maxLength: 1024 } })], result: { type: 'void' } },
  { ...read, channel: 'plugin-contributions:releases',
    params: [page], result: object({ releases: array(release), ...paging }) },
  { ...write, channel: 'plugin-contributions:review-updates', params: [],
    result: array(object({ pluginId: text, key: text, releaseId: nt, version: nt, sha256: nt, revision: nt,
      status: choice('approved', 'rejected', 'disabled', 'archived', 'revoked', 'enabled'), decidedAt: text, unread: bool })) },
  { ...read, channel: 'plugin-contributions:submission',
    params: [object({ pluginId: id, submissionId: id })], result: release },
  { ...write, channel: 'plugin-publisher:resolve-confirm',
    params: [object({
      requestId: { ...text, nonBlank: true, maxLength: 128 },
      confirmed: bool,
      visibilityAudience: optional(publisherVisibilityAudience),
    })],
    result: object({ handled: bool }) },
  { ...write, channel: 'plugin-publisher:start-installed',
    params: [installedTargetInput], result: publisherStartResult },
] satisfies readonly HostIpcEntry[];
