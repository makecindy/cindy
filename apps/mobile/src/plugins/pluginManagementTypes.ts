import { pluginHasToolUi, type PluginIconMetadata } from '@cindy/plugin-protocol';
export interface ManagedPluginManifest {
  [key: string]: unknown;
  schemaVersion: 2 | 3;
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
}
export type PluginApproval =
  | { state: 'approved'; revision: string }
  | { state: 'legacy-unapproved' }
  | { state: 'invalid'; fingerprint?: string };
export interface ManagedPlugin {
  instanceKey: string;
  namespace?: string | null;
  namespaceState?: 'confirmed' | 'unconfirmed' | 'pending';
  manifest: ManagedPluginManifest;
  enabled: boolean;
  approval: PluginApproval;
  iconDataUrl?: string;
  builtin?: boolean;
  uiCapabilityApproved?: true;
  uiPromptSuppressed?: true;
}
export interface ManagedMarketItem {
  pluginId: string;
  ghostId: string;
  namespace?: string | null;
  name: string;
  description: string | null;
  author: string | null;
  marketCategory?: string;
  publisherKind?: 'official' | 'personal' | null;
  scope: 'public' | 'organization' | 'personal';
  organizationId: string | null;
  defaultInstall: boolean;
  releaseId: string;
  version: string;
  publishedAt: string;
  icon: PluginIconMetadata | null;
  installState: 'not-installed' | 'installed' | 'update-available' | 'conflict';
  enabled: boolean | null;
  sourceType: 'server' | 'git-market' | 'local-market';
  sourceMarketName: string | null;
  updateRequiresConsent?: true;
  sourceIdentity?: PluginMarketSourceIdentity;
  installedSourceId?: string;
  installedOperationId?: string;
  installedOperationAttribution?: 'self' | 'unattributed' | 'unknown';
}
export function receivedInstallAttribution(raw: Record<string, unknown>): ManagedMarketItem['installedOperationAttribution'] {
  const value = raw.installedOperationAttribution;
  if (value === 'self' || value === 'unattributed') return value;
  if (value !== undefined || raw.installedOperationId !== undefined) return 'unknown';
  return undefined;
}
export type PluginMarketSourceIdentity =
  | { kind: 'git'; repository: string; ref?: string; sourceId: string }
  | { kind: 'local'; sourceId: string };
const SOURCE_REPOSITORY = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){2,4}$/;
const SOURCE_REF = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const SOURCE_ID = /^[A-Za-z0-9_-]{22}$/;
export function isPluginMarketSourceId(v: unknown): v is string {
  return typeof v === 'string' && SOURCE_ID.test(v);
}
const OPERATION_EVIDENCE_ID = /^[A-Za-z0-9_-]{8,128}$/;
export function isPluginOperationEvidenceId(v: unknown): v is string {
  return typeof v === 'string' && OPERATION_EVIDENCE_ID.test(v);
}
export function isPluginMarketSourceIdentity(v: unknown): v is PluginMarketSourceIdentity {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const value = v as Record<string, unknown>;
  if (!isPluginMarketSourceId(value.sourceId)) return false;
  if (value.kind === 'local') return Object.keys(value).every((key) => key === 'kind' || key === 'sourceId');
  return value.kind === 'git' && typeof value.repository === 'string' && value.repository.length <= 256
    && SOURCE_REPOSITORY.test(value.repository) && (value.ref === undefined || (typeof value.ref === 'string' && SOURCE_REF.test(value.ref)))
    && Object.keys(value).every((key) => key === 'kind' || key === 'repository' || key === 'ref' || key === 'sourceId');
}
export function samePluginMarketSourceIdentity(a: PluginMarketSourceIdentity | undefined, b: PluginMarketSourceIdentity | undefined): boolean {
  if (!a || !b || a.kind !== b.kind || a.sourceId !== b.sourceId) return false;
  return a.kind === 'local' || (b.kind === 'git' && a.repository === b.repository && (a.ref ?? null) === (b.ref ?? null));
}
export interface ManagedMarketDetail extends ManagedMarketItem {
  manifest: ManagedPluginManifest;
}
export interface PluginManagementSnapshot {
  version: 1;
  ghosts: ManagedPlugin[];
  market: {
    items: ManagedMarketItem[];
    unavailableReason: string | null;
    customSourceNames: string[];
    unavailableCustomSourceNames: string[];
    organizationAccessError?: string | null;
  };
  settingsPage?: true;
  uiCapabilityApproval?: true;
  installSource?: true;
}
export interface PluginUiConsentItem { instanceKey: string; name: string; approvalToken: string; }
export interface PluginUiConsentSnapshot { version: 1; uiCapabilityApproval?: true; item?: PluginUiConsentItem; }
type PageBrowserFeatures = { uri: string; features: string[] }[];
export interface PluginPermissionItem {
  pageBrowserFeatures?: PageBrowserFeatures;
  key: string;
  kind: string;
  labelKey: string;
  labelArgs?: Record<string, string>;
  detail?: string;
  detailKey?: string;
  detailArgs?: Record<string, string>;
}
export type PluginConsentFacts = {
  ghostId: string; name: string; version: string;
} & (
  | { kind: 'install'; permissions: PluginPermissionItem[] }
  | { kind: 'update'; previousVersion: string; added: PluginPermissionItem[];
      removed: PluginPermissionItem[]; unchangedPageBrowserFeatures?: PageBrowserFeatures; unchangedCount: number; builtinOauthClientChanged: boolean }
);
export interface PluginManagementReceipt {
  operationId: string;
  phase: 'running' | 'confirmation' | 'succeeded' | 'cancelled' | 'failed';
  errorCode?: string;
  consent?: {
    requestId: string;
    installationSource?: import('@cindy/maker-shared/mcp-apps').PluginInstallationSource;
    pluginScope?: 'public' | 'organization';
    initiator: 'user' | 'agent';
    origin: 'market' | 'custom-market' | 'local-file' | 'forge';
    originLabel?: string;
    originSource?: PluginMarketSourceIdentity;
    originSourceChanged?: true;
    communityMarket?: true;
    purpose?: 'task-capability' | 'ui-capability';
    trust?: 'unverified' | 'cindy-official' | 'reviewed' | 'verified-publisher';
    runningEngineTurnCount?: number;
    facts: PluginConsentFacts;
  };
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 1024): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const nullableString = (v: unknown): boolean => v === null || (typeof v === 'string' && v.length <= 32768);
const oneOf = (v: unknown, values: string[]): boolean => typeof v === 'string' && values.includes(v);
const optionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';

export function isBoundedPluginResponse(value: unknown): boolean {
  let nodes = 50_000, chars = 8_000_000;
  const visit = (v: unknown, depth: number): boolean => {
    if (--nodes < 0 || depth > 24) return false;
    if (typeof v === 'string') return (chars -= v.length) >= 0;
    if (v === null || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (!v || typeof v !== 'object') return false;
    if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return false;
    return Object.entries(v).every(([key, child]) => {
      chars -= key.length;
      return chars >= 0 && !['__proto__', 'constructor', 'prototype'].includes(key) && visit(child, depth + 1);
    });
  };
  return visit(value, 0);
}
function invalid(): never { throw new Error('INVALID_RESPONSE'); }
function manifest(v: unknown): v is ManagedPluginManifest {
  return record(v) && (v.schemaVersion === 2 || v.schemaVersion === 3) && str(v.id) && str(v.name) && str(v.version)
    && optionalString(v.description) && optionalString(v.author);
}
function namespace(v: Record<string, unknown>): boolean {
  return v.namespace === undefined || v.namespace === null || str(v.namespace);
}
const revision = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
function installed(v: unknown): v is ManagedPlugin {
  return record(v) && str(v.instanceKey) && namespace(v) && manifest(v.manifest) && typeof v.enabled === 'boolean'
    && (v.namespaceState === undefined || oneOf(v.namespaceState, ['confirmed', 'unconfirmed', 'pending']))
    && record(v.approval) && (v.approval.state === 'approved' ? revision(v.approval.revision)
      : v.approval.state === 'invalid' && (v.approval.fingerprint === undefined ||
        (typeof v.approval.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(v.approval.fingerprint)))
      || v.approval.state === 'legacy-unapproved')
    && (v.uiCapabilityApproved === undefined || v.uiCapabilityApproved === true)
    && (v.uiPromptSuppressed === undefined || v.uiPromptSuppressed === true)
    && optionalString(v.iconDataUrl) && (v.builtin === undefined || typeof v.builtin === 'boolean');
}
function marketItem(v: unknown): v is ManagedMarketItem {
  if (!record(v) || !str(v.pluginId) || !str(v.ghostId) || !str(v.releaseId) || !str(v.name) || !str(v.version)
    || !namespace(v) || !nullableString(v.description) || !nullableString(v.author) || !nullableString(v.organizationId)
    || !oneOf(v.scope, ['public', 'organization', 'personal']) || typeof v.defaultInstall !== 'boolean'
    || typeof v.publishedAt !== 'string' || !oneOf(v.installState, ['not-installed', 'installed', 'update-available', 'conflict'])
    || (v.enabled !== null && typeof v.enabled !== 'boolean') || !oneOf(v.sourceType, ['server', 'git-market', 'local-market'])
    || !nullableString(v.sourceMarketName) || (v.updateRequiresConsent !== undefined && v.updateRequiresConsent !== true)) return false;
  const icon = v.icon;
  return icon === null || (record(icon) && str(icon.mimeType) && str(icon.sha256) && Number.isSafeInteger(icon.sizeBytes)
    && (icon.sizeBytes as number) > 0 && str(icon.url, 32768) && str(icon.expiresAt));
}
function strings(v: unknown): v is string[] { return Array.isArray(v) && v.every((item) => str(item)); }
function safeMarketItem<T extends ManagedMarketItem>(v: T): T {
  const safe = { ...v } as T & { customIconKey?: unknown };
  delete safe.customIconKey;
  if (safe.scope !== 'public' || safe.sourceType !== 'server' || typeof safe.marketCategory !== 'string'
    || !/^[a-z][a-z0-9-]{0,31}$/.test(safe.marketCategory)) delete safe.marketCategory;
  if (safe.publisherKind !== undefined && safe.publisherKind !== null && !oneOf(safe.publisherKind, ['official', 'personal']))
    delete safe.publisherKind;
  if (safe.sourceIdentity !== undefined && !isPluginMarketSourceIdentity(safe.sourceIdentity)) delete safe.sourceIdentity;
  if (safe.installedSourceId !== undefined && !isPluginMarketSourceId(safe.installedSourceId)) delete safe.installedSourceId;
  const attribution = receivedInstallAttribution(safe as unknown as Record<string, unknown>);
  if (attribution) safe.installedOperationAttribution = attribution; else delete safe.installedOperationAttribution;
  if (safe.installedOperationId !== undefined && !isPluginOperationEvidenceId(safe.installedOperationId)) delete safe.installedOperationId;
  return safe;
}
export function parsePluginManagementSnapshot(value: unknown): PluginManagementSnapshot {
  if (!isBoundedPluginResponse(value) || !record(value) || value.version !== 1 || !Array.isArray(value.ghosts)
    || !value.ghosts.every(installed) || !record(value.market) || !Array.isArray(value.market.items)
    || !value.market.items.every(marketItem) || !nullableString(value.market.unavailableReason)
    || !strings(value.market.customSourceNames) || !strings(value.market.unavailableCustomSourceNames)
    || (value.market.organizationAccessError !== undefined && !nullableString(value.market.organizationAccessError))
    || (value.uiCapabilityApproval !== undefined && value.uiCapabilityApproval !== true)
    || (value.settingsPage !== undefined && value.settingsPage !== true)
    || new Set(value.ghosts.map((g) => g.instanceKey)).size !== value.ghosts.length) return invalid();
  const data = value as unknown as PluginManagementSnapshot;
  return { version: 1, ghosts: data.ghosts.map((g) => ({ ...g })), market: { ...data.market, items: data.market.items.map(safeMarketItem) },
    ...(data.uiCapabilityApproval ? { uiCapabilityApproval: true } : {}),
    ...(data.installSource === true ? { installSource: true } : {}),
    ...(data.settingsPage ? { settingsPage: true } : {}) };
}
export function parsePluginUiConsent(value: unknown): PluginUiConsentSnapshot {
  if (!isBoundedPluginResponse(value) || !record(value) || value.version !== 1
    || (value.uiCapabilityApproval !== undefined && value.uiCapabilityApproval !== true)) return invalid();
  if (value.item !== undefined) {
    const item = value.item;
    if (!record(item) || !str(item.instanceKey, 1024) || !str(item.name, 1024)
      || !str(item.approvalToken, 256)
      || !(item.approvalToken === 'legacy-unapproved' || item.approvalToken === 'invalid'
        || /^approved:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(item.approvalToken))) return invalid();
    return { ...value, item: { instanceKey: item.instanceKey, name: item.name,
      approvalToken: item.approvalToken } } as unknown as PluginUiConsentSnapshot;
  }
  return value as unknown as PluginUiConsentSnapshot;
}
export function parsePluginManagementDetail(value: unknown): ManagedMarketDetail {
  if (!isBoundedPluginResponse(value) || !marketItem(value) || !manifest((value as ManagedMarketDetail).manifest)) return invalid();
  const detail = value as ManagedMarketDetail;
  if (detail.manifest.id !== detail.ghostId || detail.manifest.version !== detail.version) return invalid();
  return safeMarketItem(detail);
}
function optionalPageBrowserFeatures(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(page =>
    record(page) && str(page.uri) && Array.isArray(page.features) && page.features.every(feature => str(feature))));
}
function permission(v: unknown): boolean {
  if (!record(v) || !str(v.key) || !str(v.kind) || !str(v.labelKey) || !optionalString(v.detail) || !optionalString(v.detailKey)) return false;
  return optionalPageBrowserFeatures(v.pageBrowserFeatures) && [v.labelArgs, v.detailArgs].every((args) => args === undefined || (record(args) && Object.values(args).every((value) => typeof value === 'string')));
}
export function parsePluginManagementReceipt(value: unknown, operationId: string): PluginManagementReceipt {
  if (!isBoundedPluginResponse(value) || !record(value) || value.operationId !== operationId
    || !oneOf(value.phase, ['running', 'confirmation', 'succeeded', 'cancelled', 'failed']) || !optionalString(value.errorCode)) return invalid();
  if (value.consent !== undefined) {
    const c = value.consent;
    if (!record(c) || !str(c.requestId) || !oneOf(c.initiator, ['user', 'agent']) || !oneOf(c.origin, ['market', 'custom-market', 'local-file', 'forge'])
      || !optionalString(c.originLabel) || (c.communityMarket !== undefined && c.communityMarket !== true)
      || (c.originSource !== undefined && !isPluginMarketSourceIdentity(c.originSource))
      || (c.originSourceChanged !== undefined && c.originSourceChanged !== true) || (c.purpose !== undefined && !oneOf(c.purpose, ['task-capability', 'ui-capability']))
      || (c.trust !== undefined && !oneOf(c.trust, ['unverified', 'cindy-official', 'reviewed', 'verified-publisher']))
      || (c.runningEngineTurnCount !== undefined && (typeof c.runningEngineTurnCount !== 'number' || !Number.isSafeInteger(c.runningEngineTurnCount) || c.runningEngineTurnCount <= 0))
      || !record(c.facts)) return invalid();
    const f = c.facts;
    const permissions = (v: unknown) => Array.isArray(v) && v.every(permission);
    if (!str(f.ghostId) || !str(f.name) || !str(f.version) || (f.kind === 'install' ? !permissions(f.permissions)
      : f.kind !== 'update' || !str(f.previousVersion) || !permissions(f.added) || !permissions(f.removed)
      || !optionalPageBrowserFeatures(f.unchangedPageBrowserFeatures) || !Number.isSafeInteger(f.unchangedCount) || (f.unchangedCount as number) < 0 || typeof f.builtinOauthClientChanged !== 'boolean')) return invalid();
  }
  if (value.phase === 'confirmation' && !value.consent) {
    const { consent: _withdrawn, ...rest } = value as Record<string, unknown>;
    return { ...rest, phase: 'running' } as unknown as PluginManagementReceipt;
  }
  if (record(value.consent) && value.consent.pluginScope !== undefined && !oneOf(value.consent.pluginScope, ['public', 'organization'])) {
    const { pluginScope: _unknownScope, ...consent } = value.consent;
    return { ...value, consent } as unknown as PluginManagementReceipt;
  }
  return value as unknown as PluginManagementReceipt;
}
export function pluginApprovalToken(plugin: ManagedPlugin): string {
  return plugin.approval.state === 'approved' ? `approved:${plugin.approval.revision}`
    : plugin.approval.state === 'invalid' && plugin.approval.fingerprint
      ? `invalid:${plugin.approval.fingerprint}` : plugin.approval.state;
}
export function marketItemMatchesPlugin(item: Pick<ManagedMarketItem, 'ghostId' | 'namespace'>, plugin: ManagedPlugin): boolean {
  return item.ghostId === plugin.manifest.id && (item.namespace !== undefined && plugin.namespace !== undefined
    ? item.namespace === plugin.namespace : plugin.instanceKey === item.ghostId);
}

export function pluginNeedsUiApproval(plugin: ManagedPlugin): boolean {
  return plugin.enabled && plugin.approval.state === 'approved' && !plugin.uiCapabilityApproved
    && pluginHasToolUi(plugin.manifest);
}
