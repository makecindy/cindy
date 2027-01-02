import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { WAVE4_MARKET_INSTALL_IPC } from './marketInstalls.js';

const text = { type: 'string' } as const;
const nullable = { ...text, nullable: true } as const;
const count = { type: 'number', integer: true } as const;

const listSources: HostIpcEntry = {
  channel: 'plugin-market:list-sources',
  contractVersion: 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
  params: [],
  result: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        name: text, addedAt: text, lastSyncedAt: nullable, lastRevision: nullable,
        source: {
          type: 'oneOf',
          variants: [
            { type: 'object', properties: {
              type: { ...text, enum: ['git'] }, url: text, ref: { ...text, optional: true },
              sparsePaths: { type: 'array', items: text },
            } },
            { type: 'object', properties: { type: { ...text, enum: ['local'] }, path: text } },
          ],
        },
        pluginCount: count, skippedCount: count, unreadableCount: count,
        status: { ...text, enum: ['ok', 'error'] }, errorCode: nullable,
      },
    },
  },
};

const flag = { type: 'boolean' } as const;
const yes = { ...flag, literal: true, optional: true } as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const oneOf = (...variants: HostIpcSchema[]) => ({ type: 'oneOf', variants }) as const;
const id = { ...text, nonBlank: true, maxLength: 1024 };
const rating = { average: { type: 'number', nullable: true }, count } as const;
const source = { serverRoot: { ...text, nonBlank: true }, ownerKey: { ...text, nonBlank: true } };
const target = object({ pluginId: id, ...source, installedVersion: nullable, canReadOwnReview: optional(flag) });
const item = {
  ratingStatistics: optional(object(rating)), reviewSource: optional(object(source)),
  usageStatistics: optional(object({ asOf: text, installationCount: optional(text), usageCount: optional(text),
    usageCountLast7Days: optional(text) })),
  downloadStatistics: optional(object({ requestCount: text, last7DaysRequestCount: optional(text) })),
  sortValue: optional(oneOf(count, text)), pluginId: text, ghostId: text, namespace: optional(nullable),
  name: text, description: nullable, whenToUse: optional(nullable), author: nullable, marketCategory: optional(text),
  publisherKind: optional({ ...choice('official', 'personal'), nullable: true }), installedAuthor: optional(nullable),
  scope: choice('public', 'organization', 'personal'), organizationId: nullable, defaultInstall: flag,
  organizationAdopted: yes, releaseId: text, version: text, sizeBytes: optional(count), publishedAt: text,
  icon: { ...object({ mimeType: text, sha256: text, sizeBytes: count, url: text, thumbnailUrl: optional(text), expiresAt: text }), nullable: true },
  customIconKey: optional(text), installState: choice('not-installed', 'installed', 'update-available', 'conflict'),
  enabled: { ...flag, nullable: true }, sourceType: choice('server', 'git-market', 'local-market'), sourceMarketName: nullable,
  sourceIdentity: optional(oneOf(object({ kind: choice('git'), repository: text, ref: optional(text), sourceId: text }),
    object({ kind: choice('local'), sourceId: text }))),
  installedSourceId: optional(text), installedOperationId: optional(text),
  installedOperationAttribution: optional(choice('self', 'unattributed')), updateRequiresConsent: yes, updateScheduled: yes,
};
const snapshot = {
  items: array(object(item)), unavailableReason: nullable, customSourceNames: array(text),
  unavailableCustomSourceNames: array(text), organizationAccessError: optional(nullable),
};
const query = object({ sort: optional(text), query: optional(text), scope: optional(choice('all', 'public', 'organization', 'personal', 'custom')),
  cursor: optional(nullable), limit: optional(count), excludeInstalled: optional(flag), counts: optional(flag) });
const page = object({
  ...snapshot, sort: optional(text), sorts: optional(array(object({ key: text, label: text,
    metric: optional(object({ kind: choice('count', 'date'), label: text })) }))),
  customSourceCounts: optional(array(object({ name: text, count }))), nextCursor: nullable,
  counts: { ...object({ all: count, public: count, organization: count, personal: count, custom: count,
    official: optional(count), community: optional(count), organizationAdopted: optional(count) }), nullable: true },
});
const detail = object({
  ...item, manifest: { type: 'record', values: { type: 'json' } },
  updates: optional(array(object({ version: text, publishedAt: text, releaseNotes: text }))),
  readme: optional({ ...object({ path: text, markdown: text, images: { type: 'record', values: text } }), nullable: true }),
});
const author = object({ label: text, avatarUrl: nullable });
const reviewInput = { anonymous: flag, stars: count, text };
const review = { ...reviewInput, id: text, version: text, createdAt: text, updatedAt: text, author };
const own = object({ ...review, textModerationStatus: optional(choice('pending', 'approved', 'rejected')) });
const summary = object({ ...rating, distribution: object({ '1': count, '2': count, '3': count, '4': count, '5': count }) });
const icon = { pluginId: id, expectedIconKey: { ...text, maxLength: 64 } };
const shareOptions = object({ includeAttribution: flag });
const shareContent = object({
  title: text, url: text, imageSvg: text,
  attribution: optional(object({ displayName: text })),
});
const localShareBinding = object({
  version: { ...text, nonBlank: true, maxLength: 128 },
  approvalToken: { ...text, nonBlank: true, maxLength: 256 },
});
const localShareSnapshot = object({
  schemaVersion: count, snapshotId: text, ghostId: text, name: text,
  description: nullable, author: nullable, version: text, sha256: text,
  contentSha256: optional(text), sizeBytes: count, createdAt: text, icon: nullable,
});
const localShareId = { ...text, nonBlank: true, maxLength: 128 };
const instanceId = { ...text, nonBlank: true, maxLength: 256 };
const read = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', access: 'read' } as const;
const write = { ...read, access: 'write', awaitsAcceptedWork: true } as const;

const feedbackKey = { pluginId: id, id, revision: id };
const message = object({ id, cursor: id, role: choice('author', 'reviewer', 'user', 'cindy'), status: choice('approved', 'pending', 'rejected'),
  text, time: text, anonymous: optional(flag), author: optional(text), lead: optional(text) });
const feedback = object({ ...feedbackKey, stamp: optional(id), canReply: optional(flag), thread: optional(object({
  revision: id, highlights: yes, items: { ...array(message), maxItems: 10 }, before: optional(id), after: optional(id),
})), kind: choice('review', 'reply', 'public'),
  name: optional(text), text: optional(text), version: optional(text), stars: optional(count),
  updatedAt: optional(text) });

const removalNotice = { ...object({ count, name: nullable }), nullable: true } as const;

export const WAVE4_MARKET_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'plugin-market:consume-removal-notice', params: [], result: removalNotice },
  { ...read, channel: 'plugin-market:detail', params: [id, optional(object({
    includeReadme: optional(flag), includeUpdates: optional(flag),
  }))], result: detail },
  { ...read, channel: 'plugin-market:feedback', params: [{ ...target, nullable: true }, array(id),
    optional(oneOf(object({ before: id }), object({ after: id }), object({ recent: flag }), object({ watch: id })))],
    result: { ...array(feedback), nullable: true } },
  { ...read, access: 'write', channel: 'plugin-market:feedback-write', params: [{ ...target, nullable: true }, oneOf(
    object({ pluginId: id, action: choice('read'), kind: choice('review', 'reply') }),
    object({ ...feedbackKey, action: choice('message'), expectedHead: optional(id), text: { ...text, maxLength: 500, nonBlank: true }, messageId: id, anonymous: optional(flag) }),
  )], result: flag },
  ...WAVE4_MARKET_INSTALL_IPC,
  listSources,
  { ...read, channel: 'plugin-market:local-icons', params: [{ ...array(object(icon)), maxItems: 8 }],
    result: array(oneOf(object({ ...icon, status: choice('loaded'), dataUrl: text }), object({ ...icon, status: choice('missing', 'retryable') }))) },
  { ...read, channel: 'plugin-market:local-share-detail', params: [localShareId], result: localShareSnapshot },
  { ...read, channel: 'plugin-market:lookup', params: [array(text)], result: object(snapshot) },
  { ...read, channel: 'plugin-market:my-review', params: [target], result: object({ review: { ...own, nullable: true }, authorPreview: author }) },
  { ...read, channel: 'plugin-market:organization-previews', params: [array(id)],
    result: array(object({ pluginId: id, name: text, description: nullable, icon: optional(nullable) })) },
  { ...read, channel: 'plugin-market:pending-updates', timeoutMs: 2_000, params: [],
    result: array(object({ pluginId: text, releaseId: text, version: text })) },
  { ...write, channel: 'plugin-market:prepare-local-share', timeoutMs: 150_000,
    params: [instanceId, localShareId, shareOptions, localShareBinding, flag],
    result: oneOf(shareContent, object({ confirmationRequired: { ...flag, literal: true } })) },
  { ...write, channel: 'plugin-market:prepare-share', timeoutMs: 60_000,
    params: [id, optional(shareOptions)], result: shareContent },
  { ...read, channel: 'plugin-market:public-previews', params: [array(id)],
    result: array(object({ pluginId: id, marketId: optional(id), name: text, description: nullable, icon: optional(nullable) })) },
  { ...read, channel: 'plugin-market:public-share-preview', params: [id],
    result: { ...object({ pluginId: id, name: text, description: nullable, icon: optional(nullable) }), nullable: true } },
  { ...read, channel: 'plugin-market:put-my-review', access: 'write', params: [target, object(reviewInput)], result: object({ review: own, summary }) },
  { ...read, channel: 'plugin-market:query', params: [query], result: page },
  { ...read, channel: 'plugin-market:recommendations', params: [optional(array(text))], result: array(object(item)) },
  { ...write, channel: 'plugin-market:release-local-share', params: [localShareId], result: { type: 'void' } },
  { ...read, channel: 'plugin-market:review-target', params: [oneOf(object({ instanceId: id }), object({ pluginId: id }))], result: target },
  { ...read, channel: 'plugin-market:reviews', params: [target, optional({ ...nullable, nonBlank: true, maxLength: 4096 })],
    result: object({ items: array(object(review)), nextCursor: nullable, summary }) },
  { ...read, channel: 'plugin-market:reviews:v2', params: [target, { ...nullable, nonBlank: true, maxLength: 4096 }, flag],
    result: object({ items: array(object(review)), nextCursor: nullable, summary, textCount: optional(count) }) },
  { ...read, channel: 'plugin-market:reviews:v3', params: [target, { ...nullable, nonBlank: true, maxLength: 4096 }, flag],
    result: object({ items: array(object({ ...review, isMine: optional(flag) })), nextCursor: nullable, summary, textCount: optional(count) }) },
  { ...read, channel: 'plugin-market:reviews:v4', params: [target, { ...nullable, nonBlank: true, maxLength: 4096 },
    optional(object({ textOnly: optional(flag), unreplied: optional(flag), sort: optional(choice('latest', 'activity')) }))],
    result: object({ items: array(object({ ...review, isMine: optional(flag) })), nextCursor: nullable, summary,
      textCount: optional(count), unrepliedCount: optional(count) }) },
  { ...read, channel: 'plugin-market:snapshot', params: [], result: object(snapshot) },
];
