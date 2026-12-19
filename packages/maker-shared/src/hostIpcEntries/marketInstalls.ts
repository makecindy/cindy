import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { MARKET_INSTALL_TIMEOUT_MS } from '../hostMarketInstallProtocol.js';

const text = { type: 'string' } as const;
const nullableText = { ...text, nullable: true } as const;
const count = { type: 'number', integer: true } as const;
const flag = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const optional = (schema: HostIpcSchema): HostIpcSchema => ({ ...schema, optional: true });
const oneOf = (...variants: HostIpcSchema[]) => ({ type: 'oneOf', variants }) as const;
const choice = (...values: string[]) => ({ ...text, enum: values });
const id = { ...text, nonBlank: true, maxLength: 1024 };
const localShareId = { ...text, nonBlank: true, maxLength: 128 };
const sha256 = { ...text, nonBlank: true, maxLength: 128 };

const installEntryEnum = [
  'market_home_recommendation',
  'market_list',
  'market_search',
  'market_detail_related',
  'market_detail',
  'task_scene_recommendation',
  'composer_plugin_suggestion',
  'composer_skill_setup',
  'official_model_setup',
  'gemini_subscription_setup',
  'computer_use_guide',
  'live_screen_guide',
  'schedule_recovery_guide',
  'retired_feature_replacement',
  'market_share',
] as const;

const installOptionsSchema = object({
  expectedReleaseId: { ...text, nonBlank: true, maxLength: 256 },
  expectedManifest: optional({ type: 'record', values: { type: 'json' } }),
  expectedInstalledApproval: optional({ ...text, nonBlank: true, maxLength: 256 }),
  allowSourceReplacement: flag,
  installSource: optional(choice(...installEntryEnum)),
});

const localShareSnapshotSchema = object({
  schemaVersion: count,
  snapshotId: localShareId,
  ghostId: { ...text, nonBlank: true, maxLength: 256 },
  name: text,
  description: nullableText,
  author: nullableText,
  version: { ...text, nonBlank: true, maxLength: 128 },
  sha256,
  contentSha256: optional(sha256),
  sizeBytes: count,
  createdAt: text,
  icon: nullableText,
});

const installedGhostApprovalSchema = oneOf(
  object({
    state: choice('approved'),
    revision: text,
  }),
  object({
    state: choice('legacy-unapproved'),
  }),
  object({
    state: choice('invalid'),
    fingerprint: optional(text),
  }),
);

const installedGhostSchema = object({
  manifest: { type: 'record', values: { type: 'json' } },
  dir: text,
  namespace: optional(nullableText),
  namespaceState: optional(choice('confirmed', 'unconfirmed', 'pending')),
  instanceKey: optional(text),
  enabled: flag,
  approval: installedGhostApprovalSchema,
  installedPackageSha256: optional(text),
  approvedSkillRoot: optional(text),
  trust: optional({ type: 'json' }),
  iconDataUrl: optional(text),
  builtin: optional(flag),
  installedAt: optional({ type: 'number' }),
  updatedAt: optional({ type: 'number' }),
  oauthScopeStale: optional({ type: 'json' }),
  oauthAuthorizationExpired: optional({ type: 'json' }),
  navIconDataUrl: optional(text),
  navIconStaticDataUrl: optional(text),
  navIconPlaybackDurationMs: optional({ type: 'number' }),
  byokManagedBy: optional({ type: 'array', items: text }),
  byokBindingRequired: optional({ ...flag, literal: true }),
  defaultSidebarPlacement: optional(choice('top')),
  organizationAdopted: optional({ ...flag, literal: true }),
  installationSource: optional({ type: 'json' }),
  publishingSource: optional({ type: 'json' }),
  retirement: optional({ type: 'json' }),
  taskCapabilityApproved: optional({ ...flag, literal: true }),
  targetCapabilityApproved: optional({ ...flag, literal: true }),
  uiCapabilityApproved: optional({ ...flag, literal: true }),
  uiPromptSuppressed: optional({ ...flag, literal: true }),
  delegationCapabilityApproved: optional({ ...flag, literal: true }),
  approvedControlPoints: optional({ type: 'array', items: text }),
  approvedAutoTools: optional({ type: 'array', items: text }),
  observeCapabilityApproved: optional({ ...flag, literal: true }),
  companionsCapabilityApproved: optional({ ...flag, literal: true }),
  approvedCindyModelActions: optional({ type: 'array', items: text }),
  approvedGroupHostTools: optional({ type: 'array', items: text }),
  approvedHarnesses: optional({ type: 'array', items: text }),
  approvedByokModelRelay: optional({ type: 'array', items: text }),
  deferredDownloadHosts: optional({ type: 'array', items: text }),
  approvedRuntimeDefaultOn: optional(flag),
  approvedComposerPet: optional(text),
  approvedFileOpenerExtensions: optional({ type: 'array', items: text }),
  checksCapabilityApproved: optional({ ...flag, literal: true }),
});

const writeBase = {
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  nativeOnly: true,
  documentScope: 'connection',
  awaitsAcceptedWork: true,
} as const;

export const WAVE4_MARKET_INSTALL_IPC = [
  {
    ...writeBase,
    channel: 'plugin-market:install',
    timeoutMs: MARKET_INSTALL_TIMEOUT_MS,
    params: [id, installOptionsSchema],
    result: object({
      ghost: installedGhostSchema,
      deferred: optional({ ...flag, literal: true }),
    }),
  },
  {
    ...writeBase,
    channel: 'plugin-market:install-local-share',
    timeoutMs: MARKET_INSTALL_TIMEOUT_MS,
    params: [localShareId, localShareSnapshotSchema],
    result: object({
      ghost: installedGhostSchema,
    }),
  },
] as const satisfies readonly HostIpcEntry[];

export type MarketInstallsChannel = (typeof WAVE4_MARKET_INSTALL_IPC)[number]['channel'];
