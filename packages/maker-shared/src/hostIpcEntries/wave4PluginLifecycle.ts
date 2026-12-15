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
  pluginId: text, name: text, description: optional(nt), displayAuthor: optional(nt), iconUrl: nt, updatedAt: text,
  authorSettings: optional(nullable(object({ anonymous: bool, canEdit: bool }))), publisherKind: optional(nullable(choice('official', 'personal'))),
  market: object({ state: choice('available', 'not_listed', 'disabled', 'archived', 'release_unavailable'), version: nt, releaseId: nt, reason: nt }),
  latestSubmission: nullable(release), actions: object({ submitUpdate: bool, viewMarket: bool }), localInstanceId: nt, localVersion: optional(nt),
  localInstallation: optional({ type: 'oneOf', variants: [object({ state: choice('installed'), ...local }),
    object({ state: choice('missing', 'unavailable'), candidates: optional(array(object(local))) })] }),
});
const history = object({ pluginStatus: optional(choice('archived')), eventId: text, type: text, at: text, releaseId: nt, version: nt,
  submissionId: nt, revision: nullable(object({ releaseId: text, sha256: text, displayUpdatedAt: text })), reason: nt });
const paging = { queriedAt: text, nextCursor: nt };
const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'read' } as const;
const write = { ...read, access: 'write', awaitsAcceptedWork: true } as const;

export const WAVE4_PLUGIN_LIFECYCLE_IPC = [
  { ...write, channel: 'plugin-contributions:cancel-review',
    params: [object({ pluginId: id, release: object({ releaseId: id, sha256: text, revision: text }) })], result: release },
  { ...read, channel: 'plugin-contributions:detail',
    params: [page], result: object({ plugin, history: array(history), ...paging }) },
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
] satisfies readonly HostIpcEntry[];
