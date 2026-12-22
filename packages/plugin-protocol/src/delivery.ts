import { parsePluginObjectUrl, type PluginObjectUrlOptions } from './deliveryObjectUrl.js';
import {
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  ghostManifestUsesOidcToken,
  isValidGhostId,
  validateStoredGhostManifest,
  type GhostManifest,
} from './manifest.js';
import {
  PluginProtocolError,
  isoDate,
  nextCursor,
  object,
  sha256,
  string,
} from './internal/parse.js';
import { isValidPluginResourceId } from './internal/pluginResourceId.js';
import { isSafeGhostRelativePath } from './internal/ghostPath.js';
import { GHOST_README_MAX_BYTES, GHOST_README_MAX_IMAGES } from './readme.js';
import { isValidPluginNamespace, parseOptionalNamespace } from './internal/namespace.js';
import { parsePluginRatingStatistics, type PluginRatingStatistics } from './reviews.js';

export {
  AUTHOR_DECLARED_NAMESPACE_REASON,
  authorDeclaredNamespaceReason,
  authorManifestDeclaresNamespace,
  isValidPluginNamespace,
} from './internal/namespace.js';
export { PluginProtocolError } from './internal/parse.js';
export { parsePluginObjectUrl, type PluginObjectUrlOptions } from './deliveryObjectUrl.js';
export { isValidPluginResourceId } from './internal/pluginResourceId.js';

export const PLUGIN_API_SCHEMA_VERSION = 2 as const;

export const CINDY_CLIENT_VERSION_HEADER = 'x-cindy-version' as const;

export const PLUGIN_SCOPES = ['public', 'organization', 'personal'] as const;

export type PluginScope = (typeof PLUGIN_SCOPES)[number];

export const PLUGIN_PREFIX_PATTERN = /^[a-z0-9]{2,16}$/;

export interface PluginCurrentOrganization {
  organizationId: string;
  orgSlug?: string;
  pluginPrefix: string | null;
}

export interface PluginIconMetadata {
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  url: string;
  thumbnailUrl?: string;
  expiresAt: string;
}

export interface PluginReadmeImageMetadata extends PluginIconMetadata {
  path: string;
}

export interface PluginReadmeDelivery {
  path: string;
  markdown: string;
  images: PluginReadmeImageMetadata[];
}

export interface PluginReleaseSummary {
  id: string;
  version: string;
  sha256: string;
  sizeBytes: number;
  publishedAt: string;
  icon: PluginIconMetadata | null;
}

export interface PluginReleaseDetail extends PluginReleaseSummary {
  manifest: GhostManifest & { namespace?: string | null };
}

export interface PluginDownloadStatistics {
  requestCount: string;
  last7DaysRequestCount?: string;
}

export function isPluginStatisticCount(count: unknown): count is string {
  return typeof count === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(count);
}

export function parsePluginDownloadStatistics(value: unknown): PluginDownloadStatistics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const isCount = isPluginStatisticCount;
  if (!isCount(raw.requestCount)) return undefined;
  return {
    requestCount: raw.requestCount,
    ...(isCount(raw.last7DaysRequestCount) ? { last7DaysRequestCount: raw.last7DaysRequestCount } : {}),
  };
}

export interface PluginUsageStatistics {
  installationCount?: string;
  usageCount?: string;
  usageCountLast7Days?: string;
  asOf: string;
}

export function parsePluginUsageStatistics(value: unknown): PluginUsageStatistics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const keys = ['installationCount', 'usageCount', 'usageCountLast7Days'] as const;
  if (typeof raw.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(raw.asOf) || !Number.isFinite(Date.parse(raw.asOf))) return undefined;
  const result: PluginUsageStatistics = { asOf: raw.asOf };
  for (const key of keys) {
    if (isPluginStatisticCount(raw[key])) result[key] = raw[key];
  }
  return keys.some(key => result[key] !== undefined) ? result : undefined;
}

export interface VisiblePluginSummary {
  ratingStatistics?: PluginRatingStatistics;
  id: string;
  ghostId: string;
  name: string;
  description: string | null;
  whenToUse?: string;
  author: string | null;
  displayAuthor?: string | null;
  marketCategory?: string;
  publisherKind?: 'official' | 'personal' | null;
  scope: PluginScope;
  namespace?: string | null;
  organizationId: string | null;
  defaultInstall: boolean;
  organizationAdopted?: true;
  currentRelease: PluginReleaseSummary;
  usageStatistics?: PluginUsageStatistics;
  downloadStatistics?: PluginDownloadStatistics;
}

export interface VisiblePluginDetail {
  ratingStatistics?: PluginRatingStatistics;
  id: string;
  ghostId: string;
  name: string;
  description: string | null;
  whenToUse?: string;
  author: string | null;
  displayAuthor?: string | null;
  marketCategory?: string;
  publisherKind?: 'official' | 'personal' | null;
  scope: PluginScope;
  namespace?: string | null;
  organizationId: string | null;
  defaultInstall: boolean;
  organizationAdopted?: true;
  currentRelease: PluginReleaseDetail;
  readme?: PluginReadmeDelivery | null;
  usageStatistics?: PluginUsageStatistics;
  downloadStatistics?: PluginDownloadStatistics;
}

export const PLUGIN_REMOVAL_ACTIONS = ['purge'] as const;

export type PluginRemovalAction = (typeof PLUGIN_REMOVAL_ACTIONS)[number];

export interface PluginRemovalNotice {
  pluginId: string;
  ghostId: string;
  scope: PluginScope;
  namespace?: string | null;
  organizationId: string | null;
  action: PluginRemovalAction;
  removedAt: string;
}

export const ORGANIZATION_PLUGIN_ACCESS_ERROR_CODES = [
  'PLUGIN_NAMESPACE_CLIENT_REQUIRED',
  'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
  'PLUGIN_NAMESPACE_CONFIG_REQUIRED',
] as const;

export interface OrganizationPluginAccessError {
  code: string;
  message: string;
}

export interface ListPluginsResponse {
  schemaVersion: typeof PLUGIN_API_SCHEMA_VERSION;
  plugins: VisiblePluginSummary[];
  nextCursor: string | null;
  removals: PluginRemovalNotice[];
  currentOrganization: PluginCurrentOrganization | null;
  organizationAccessError?: OrganizationPluginAccessError;
}

export interface GetPluginResponse {
  schemaVersion: typeof PLUGIN_API_SCHEMA_VERSION;
  plugin: VisiblePluginDetail;
}

export interface PluginDownloadResponse {
  pluginId?: string;
  releaseId?: string;
  ghostId?: string;
  namespace?: string | null;
  url: string;
  expiresAt: string;
  sha256: string;
  sizeBytes: number;
}

function parseIconMetadata(value: unknown, path: string, options?: PluginObjectUrlOptions): PluginIconMetadata | null {
  if (value === null || value === undefined) return null;
  const raw = object(value, path);
  const mimeType = string(raw.mimeType, `${path}.mimeType`, 128);
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) {
    throw new PluginProtocolError(`${path}.mimeType 必须是 image/* MIME 类型`);
  }
  if (
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes <= 0
  ) {
    throw new PluginProtocolError(`${path}.sizeBytes 必须是正整数`);
  }
  return {
    mimeType,
    sha256: sha256(raw.sha256, `${path}.sha256`),
    sizeBytes: raw.sizeBytes,
    ...(raw.thumbnailUrl === undefined ? {} : { thumbnailUrl: parsePluginObjectUrl(raw.thumbnailUrl, `${path}.thumbnailUrl`, options) }),
    url: parsePluginObjectUrl(raw.url, `${path}.url`, options),
    expiresAt: isoDate(raw.expiresAt, `${path}.expiresAt`),
  };
}

function parseReadmeDelivery(
  value: unknown,
  manifest: GhostManifest,
  options?: PluginObjectUrlOptions,
): PluginReadmeDelivery | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  try {
    const raw = object(value, 'readme');
    const declared = Object.values(manifest.readme ?? {});
    if (typeof raw.path !== 'string' || !declared.includes(raw.path)) return undefined;
    if (
      typeof raw.markdown !== 'string' ||
      new TextEncoder().encode(raw.markdown).length > GHOST_README_MAX_BYTES
    ) {
      return undefined;
    }
    if (!Array.isArray(raw.images) || raw.images.length > GHOST_README_MAX_IMAGES) return undefined;
    const images = raw.images.map((image, index) => {
      const metadata = parseIconMetadata(image, `readme.images[${index}]`, options);
      const imagePath = object(image, `readme.images[${index}]`).path;
      if (!metadata || typeof imagePath !== 'string' || !isSafeGhostRelativePath(imagePath)) {
        throw new PluginProtocolError(`readme.images[${index}].path 不合法`);
      }
      return { ...metadata, path: imagePath };
    });
    return { path: raw.path, markdown: raw.markdown, images };
  } catch {
    return undefined;
  }
}

function parseReleaseSummary(value: unknown, path: string, options?: PluginObjectUrlOptions): PluginReleaseSummary {
  const raw = object(value, path);
  const version = string(raw.version, `${path}.version`, 32);
  if (
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes <= 0
  ) {
    throw new PluginProtocolError(`${path}.sizeBytes 必须是正整数`);
  }
  return {
    id: string(raw.id, `${path}.id`, 128),
    version,
    sha256: sha256(raw.sha256, `${path}.sha256`),
    sizeBytes: raw.sizeBytes,
    publishedAt: isoDate(raw.publishedAt, `${path}.publishedAt`),
    icon: parseIconMetadata(raw.icon, `${path}.icon`, options),
  };
}

function parseReleaseDetail(value: unknown, ghostId: string, path: string, options?: PluginObjectUrlOptions): PluginReleaseDetail {
  const raw = object(value, path);
  const summary = parseReleaseSummary(raw, path, options);
  const validatedManifest = validateStoredGhostManifest(raw.manifest);
  if (!validatedManifest.ok) {
    throw new PluginProtocolError(`${path}.manifest 不合法: ${validatedManifest.reason}`);
  }
  if (validatedManifest.manifest.id !== ghostId) {
    throw new PluginProtocolError(`${path}.manifest.id 与 ghostId 不一致`);
  }
  if (summary.version !== validatedManifest.manifest.version) {
    throw new PluginProtocolError(`${path}.version 与 manifest.version 不一致`);
  }
  return {
    ...summary,
    manifest: {
      ...validatedManifest.manifest,
      ...parseOptionalNamespace(object(raw.manifest, `${path}.manifest`), `${path}.manifest`),
    },
  };
}

function parseScope(value: unknown, path: string): PluginScope {
  if (!(PLUGIN_SCOPES as readonly unknown[]).includes(value)) {
    throw new PluginProtocolError(`${path}.scope 不合法`);
  }
  return value as PluginScope;
}

function parseScopedOrganizationId(
  scope: PluginScope,
  value: unknown,
  path: string,
): string | null {
  if (
    ((scope === 'public' || scope === 'personal') && value !== null) ||
    (scope === 'organization' && (typeof value !== 'string' || value.length === 0))
  ) {
    throw new PluginProtocolError(`${path}.organizationId 与 scope 不一致`);
  }
  return value as string | null;
}

function parseScopedNamespace(raw: Record<string, unknown>, scope: PluginScope, path: string) {
  const identity = parseOptionalNamespace(raw, path);
  if (
    'namespace' in identity &&
    (scope === 'organization' ? identity.namespace === null : identity.namespace !== null)
  ) {
    throw new PluginProtocolError(`${path}.namespace 与 scope 不一致`);
  }
  return identity;
}

function parseVisiblePluginBase(
  value: unknown,
  path: string,
): {
  raw: Record<string, unknown>;
  id: string;
  ghostId: string;
  name: string;
  description: string | null;
  whenToUse?: string;
  author: string | null;
  displayAuthor?: string | null;
  marketCategory?: string;
  publisherKind?: 'official' | 'personal' | null;
  scope: PluginScope;
  namespace?: string | null;
  organizationId: string | null;
  defaultInstall: boolean;
  organizationAdopted?: true;
} {
  const raw = object(value, path);
  if (!isValidPluginResourceId(raw.id)) throw new PluginProtocolError(`${path}.id 不合法`);
  if (!isValidGhostId(raw.ghostId)) throw new PluginProtocolError(`${path}.ghostId 不合法`);
  const scope = parseScope(raw.scope, path);
  if (raw.publisherKind !== undefined && raw.publisherKind !== null
    && (scope !== 'public' || (raw.publisherKind !== 'official' && raw.publisherKind !== 'personal'))) {
    throw new PluginProtocolError(`${path}.publisherKind 不合法`);
  }
  const organizationId = parseScopedOrganizationId(scope, raw.organizationId, path);
  const identity = parseScopedNamespace(raw, scope, path);
  if (typeof raw.defaultInstall !== 'boolean') {
    throw new PluginProtocolError(`${path}.defaultInstall 必须是 boolean`);
  }
  const whenToUse = typeof raw.whenToUse === 'string'
    ? raw.whenToUse.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim()
    : '';
  return {
    raw,
    id: raw.id,
    ghostId: raw.ghostId,
    name: string(raw.name, `${path}.name`),
    description:
      raw.description === null ? null : string(raw.description, `${path}.description`, 300),
    ...(whenToUse && whenToUse.length <= GHOST_MANIFEST_SUMMARY_MAX_CHARS ? { whenToUse } : {}),
    author: raw.author === null ? null : string(raw.author, `${path}.author`),
    ...(raw.displayAuthor === undefined ? {} : { displayAuthor: raw.displayAuthor === null ? null : string(raw.displayAuthor, `${path}.displayAuthor`, 100) }),
    ...(scope === 'public' && typeof raw.marketCategory === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(raw.marketCategory)
      ? { marketCategory: raw.marketCategory } : {}),
    ...(raw.publisherKind === undefined ? {} : { publisherKind: raw.publisherKind as 'official' | 'personal' | null }),
    scope,
    ...identity,
    organizationId,
    defaultInstall: raw.defaultInstall,
    ...(scope === 'public' && raw.organizationAdopted === true ? { organizationAdopted: true as const } : {}),
  };
}

function parseVisiblePluginSummary(value: unknown, index: number, options?: PluginObjectUrlOptions): VisiblePluginSummary {
  const path = `plugins[${index}]`;
  const { raw, ...base } = parseVisiblePluginBase(value, path);
  const downloadStatistics = parsePluginDownloadStatistics(raw.downloadStatistics);
  const ratingStatistics = parsePluginRatingStatistics(raw.ratingStatistics);
  return {
    ...base,
    ...(parsePluginUsageStatistics(raw.usageStatistics) ? { usageStatistics: parsePluginUsageStatistics(raw.usageStatistics) } : {}),
    ...(downloadStatistics ? { downloadStatistics } : {}),
    ...(ratingStatistics ? { ratingStatistics } : {}),
    currentRelease: parseReleaseSummary(raw.currentRelease, `${path}.currentRelease`, options),
  };
}

function parseVisiblePluginDetail(value: unknown, path: string, options?: PluginObjectUrlOptions): VisiblePluginDetail {
  const { raw, ...parsed } = parseVisiblePluginBase(value, path);
  const downloadStatistics = parsePluginDownloadStatistics(raw.downloadStatistics);
  const ratingStatistics = parsePluginRatingStatistics(raw.ratingStatistics);
  const currentRelease = parseReleaseDetail(
    raw.currentRelease,
    parsed.ghostId,
    `${path}.currentRelease`,
    options,
  );
  if (ghostManifestUsesOidcToken(currentRelease.manifest) && parsed.scope === 'personal') {
    throw new PluginProtocolError(
      `${path}.currentRelease.manifest 的 oidc-token 不允许 personal scope`,
    );
  }
  if (parsed.namespace !== currentRelease.manifest.namespace) {
    throw new PluginProtocolError(`${path}.namespace 与有效 manifest 不一致`);
  }
  const manifestDescription = currentRelease.manifest.description ?? null;
  const manifestAuthor = currentRelease.manifest.author ?? null;
  if (parsed.name !== currentRelease.manifest.name) {
    throw new PluginProtocolError(`${path}.name 与 currentRelease.manifest.name 不一致`);
  }
  if (parsed.description !== manifestDescription) {
    throw new PluginProtocolError(
      `${path}.description 与 currentRelease.manifest.description 不一致`,
    );
  }
  if (parsed.author !== manifestAuthor) {
    throw new PluginProtocolError(`${path}.author 与 currentRelease.manifest.author 不一致`);
  }
  const readme = parseReadmeDelivery(raw.readme, currentRelease.manifest, options);
  return {
    ...parsed,
    ...(parsePluginUsageStatistics(raw.usageStatistics) ? { usageStatistics: parsePluginUsageStatistics(raw.usageStatistics) } : {}),
    ...(downloadStatistics ? { downloadStatistics } : {}),
    ...(ratingStatistics ? { ratingStatistics } : {}),
    currentRelease,
    ...(readme !== undefined ? { readme } : {}),
  };
}

function parseRemovalNotice(value: unknown, path: string): PluginRemovalNotice | null {
  const raw = object(value, path);
  if (!isValidPluginResourceId(raw.pluginId)) {
    throw new PluginProtocolError(`${path}.pluginId 不合法`);
  }
  if (!isValidGhostId(raw.ghostId)) throw new PluginProtocolError(`${path}.ghostId 不合法`);
  const scope = parseScope(raw.scope, path);
  const organizationId = parseScopedOrganizationId(scope, raw.organizationId, path);
  const identity = parseScopedNamespace(raw, scope, path);
  const action = string(raw.action, `${path}.action`, 64);
  const removedAt = isoDate(raw.removedAt, `${path}.removedAt`);
  if (!(PLUGIN_REMOVAL_ACTIONS as readonly string[]).includes(action)) return null;
  return {
    pluginId: raw.pluginId,
    ghostId: raw.ghostId,
    scope,
    ...identity,
    organizationId,
    action: action as PluginRemovalAction,
    removedAt,
  };
}

function parseRemovals(value: unknown): PluginRemovalNotice[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new PluginProtocolError('response.removals 必须是数组');
  const notices: PluginRemovalNotice[] = [];
  value.forEach((entry, index) => {
    const notice = parseRemovalNotice(entry, `removals[${index}]`);
    if (notice) notices.push(notice);
  });
  return notices;
}

function parseCurrentOrganization(value: unknown): PluginCurrentOrganization | null {
  if (value === null || value === undefined) return null;
  const raw = object(value, 'response.currentOrganization');
  const organizationId = string(
    raw.organizationId,
    'response.currentOrganization.organizationId',
    128,
  );
  const orgSlug =
    Object.prototype.hasOwnProperty.call(raw, 'orgSlug')
      ? { orgSlug: raw.orgSlug as string }
      : {};
  if ('orgSlug' in orgSlug && !isValidPluginNamespace(orgSlug.orgSlug)) {
    throw new PluginProtocolError('currentOrganization.orgSlug 不合法');
  }
  if (!Object.prototype.hasOwnProperty.call(raw, 'pluginPrefix')) {
    throw new PluginProtocolError('response.currentOrganization.pluginPrefix 缺失');
  }
  if (raw.pluginPrefix === null) {
    return { organizationId, ...orgSlug, pluginPrefix: null };
  }
  if (typeof raw.pluginPrefix !== 'string' || !PLUGIN_PREFIX_PATTERN.test(raw.pluginPrefix)) {
    throw new PluginProtocolError('response.currentOrganization.pluginPrefix 不合法');
  }
  return { organizationId, ...orgSlug, pluginPrefix: raw.pluginPrefix };
}

export function parseListPluginsResponse(value: unknown, options?: PluginObjectUrlOptions): ListPluginsResponse {
  const raw = object(value, 'response');
  if (raw.schemaVersion !== PLUGIN_API_SCHEMA_VERSION) {
    throw new PluginProtocolError(`response.schemaVersion 必须为 ${PLUGIN_API_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(raw.plugins)) throw new PluginProtocolError('response.plugins 必须是数组');
  const plugins = raw.plugins.map((plugin, index) => parseVisiblePluginSummary(plugin, index, options));
  const removals = parseRemovals(raw.removals);
  const currentOrganization = parseCurrentOrganization(raw.currentOrganization);
  const organizationAccessError = parseOrganizationAccessError(raw.organizationAccessError);
  if (
    organizationAccessError &&
    (!currentOrganization ||
      plugins.some((item) => item.scope === 'organization') ||
      removals.length > 0)
  ) {
    throw new PluginProtocolError('企业准入拒绝响应不能包含企业资源或清理通告');
  }
  assertPluginListOrganizationNamespace(currentOrganization, plugins, removals);
  return {
    schemaVersion: PLUGIN_API_SCHEMA_VERSION,
    plugins,
    nextCursor: nextCursor(raw.nextCursor, 'response.nextCursor'),
    removals,
    currentOrganization,
    ...(organizationAccessError ? { organizationAccessError } : {}),
  };
}

const ORGANIZATION_PLUGIN_ACCESS_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

function parseOrganizationAccessError(value: unknown): OrganizationPluginAccessError | undefined {
  if (value === undefined) return undefined;
  const error = object(value, 'response.organizationAccessError');
  const code = string(error.code, 'response.organizationAccessError.code', 64);
  if (!ORGANIZATION_PLUGIN_ACCESS_ERROR_CODE_PATTERN.test(code)) {
    throw new PluginProtocolError('organizationAccessError.code 不合法');
  }
  return {
    code,
    message: string(error.message, 'response.organizationAccessError.message', 512),
  };
}

export function assertPluginListOrganizationNamespace(
  currentOrganization: PluginCurrentOrganization | null,
  plugins: readonly VisiblePluginSummary[],
  removals: readonly PluginRemovalNotice[],
): void {
  if (currentOrganization?.orgSlug !== undefined) {
    for (const item of [...plugins, ...removals]) {
      if (item.scope !== 'organization') continue;
      if (
        item.namespace === undefined ||
        item.organizationId !== currentOrganization.organizationId ||
        item.namespace !== currentOrganization.orgSlug
      ) {
        throw new PluginProtocolError('response 企业 namespace 与 currentOrganization 不一致');
      }
    }
  }
}

export function parseGetPluginResponse(value: unknown, options?: PluginObjectUrlOptions): GetPluginResponse {
  const raw = object(value, 'response');
  if (raw.schemaVersion !== PLUGIN_API_SCHEMA_VERSION) {
    throw new PluginProtocolError(`response.schemaVersion 必须为 ${PLUGIN_API_SCHEMA_VERSION}`);
  }
  return {
    schemaVersion: PLUGIN_API_SCHEMA_VERSION,
    plugin: parseVisiblePluginDetail(raw.plugin, 'response.plugin', options),
  };
}

export function parsePluginDownloadResponse(value: unknown, options?: PluginObjectUrlOptions): PluginDownloadResponse {
  const raw = object(value, 'response');
  if (
    typeof raw.sizeBytes !== 'number' ||
    !Number.isSafeInteger(raw.sizeBytes) ||
    raw.sizeBytes <= 0
  ) {
    throw new PluginProtocolError('response.sizeBytes 必须是正整数');
  }
  const identity = parseOptionalNamespace(raw, 'response');
  const hasIdentity = ['pluginId', 'releaseId', 'ghostId', 'namespace'].some((key) =>
    Object.prototype.hasOwnProperty.call(raw, key),
  );
  if (
    hasIdentity &&
    (!isValidPluginResourceId(raw.pluginId) ||
      !isValidGhostId(raw.ghostId) ||
      !('namespace' in identity))
  ) {
    throw new PluginProtocolError('response 下载身份不完整或不合法');
  }
  return {
    ...(hasIdentity
      ? {
          pluginId: raw.pluginId as string,
          releaseId: string(raw.releaseId, 'response.releaseId', 128),
          ghostId: raw.ghostId as string,
          ...identity,
        }
      : {}),
    url: parsePluginObjectUrl(raw.url, 'response.url', options),
    expiresAt: isoDate(raw.expiresAt, 'response.expiresAt'),
    sha256: sha256(raw.sha256, 'response.sha256'),
    sizeBytes: raw.sizeBytes,
  };
}
