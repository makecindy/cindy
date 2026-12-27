import {
  MODEL_ACCESS_MEDIA_CAPABILITIES,
  isProviderVideoApi,
  type MediaCapability,
  type ProviderVideoApi,
} from '@cindy/model-providers';
import { providerShareIdOfAgentDeviceId } from './providerShare.js';

export const MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION = 1 as const;
export const MODEL_ACCESS_INVOCATION_GUIDE_PATH = '/api/model-access/invocation-guide' as const;
export const MODEL_ACCESS_INVOCATION_GUIDES_PATH = '/api/model-access/invocation-guides' as const;

export const MEDIA_GUIDE_FEATURES = [
  'strictInput',
  'errorPath',
  'filters',
  'encoding.hex',
  'encoding.base64url',
  'localMedia.base64',
  'pollQuery',
] as const;
export type MediaGuideFeature = (typeof MEDIA_GUIDE_FEATURES)[number];

export type MediaResultKind = 'image' | 'video' | 'audio';
export type MediaRequestBodyEncoding = 'json' | 'multipart';
export type MediaResultEncoding = 'url' | 'base64' | 'base64url' | 'hex';

export interface MediaResultFilter {
  at: number;
  field: string;
  equals?: string;
  startsWith?: string;
}

export interface MediaResultItemField {
  name: string;
  at?: number;
  field?: string;
  source?: 'taskId';
}

export interface MediaResultExtractor {
  path: string[];
  encoding: MediaResultEncoding;
  kind: MediaResultKind;
  mediaType?: string;
  allowedUrlHosts?: string[];
  filters?: MediaResultFilter[];
  itemFields?: MediaResultItemField[];
}

export type MediaErrorRuleValue = string | number | boolean;

export interface MediaErrorRule {
  status?: number[];
  path: string[];
  equals?: MediaErrorRuleValue;
  notEquals?: MediaErrorRuleValue;
  missing?: true;
  messagePath?: string[];
}

export interface MediaLocalMediaInput {
  path: string[];
  encoding: 'base64';
  mimeTypeField?: string;
}

export interface MediaHttpRequestGuide {
  method: 'POST';
  path: string;
  headers?: Record<string, string>;
  bodyEncoding?: MediaRequestBodyEncoding;
  bodyModelPath?: string[];
  multipartFiles?: MediaMultipartFileGuide[];
  localMedia?: MediaLocalMediaInput[];
  timeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
}

export interface MediaMultipartFileGuide {
  bodyField: string;
  formField: string;
  kind: MediaResultKind;
  maxItems: number;
}

export interface MediaSyncResponseGuide {
  mode: 'sync';
  media: MediaResultExtractor[];
  errorPath?: MediaErrorRule;
  usageTokensPath?: string[];
}

export interface MediaAsyncPollGuide {
  method: 'GET' | 'POST';
  path: string;
  contentPath?: string;
  headers?: Record<string, string>;
  bodyTaskIdPath?: string[];
  statusPath: string[];
  successValues: string[];
  failureValues: string[];
  errorPath?: MediaErrorRule;
  recommendedIntervalMs: number;
  timeoutMs: number;
  maxResponseBytes: number;
  media: MediaResultExtractor[];
  usageTokensPath?: string[];
}

export interface MediaAsyncResponseGuide {
  mode: 'async';
  taskIdPath: string[];
  poll: MediaAsyncPollGuide;
  errorPath?: MediaErrorRule;
}

export interface MediaInvocationOperationGuide {
  capability: MediaCapability;
  requires?: MediaGuideFeature[];
  strictInput?: boolean;
  request: MediaHttpRequestGuide;
  response: MediaSyncResponseGuide | MediaAsyncResponseGuide;
  instructions: string;
  exampleBody: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  officialDocs?: string;
}

export interface MediaInvocationGuide {
  schemaVersion: typeof MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION;
  guideId: string;
  revision: string;
  operations: MediaInvocationOperationGuide[];
  unsupportedCapabilities?: string[];
}

export interface ResolvedMediaInvocationGuide {
  modelId: string;
  guide: MediaInvocationGuide;
}

export type MediaGuideIssueCode = 'GUIDE_INVALID' | 'CLIENT_UPGRADE_REQUIRED';

export type MediaGuideParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; code: MediaGuideIssueCode };

export interface MediaGuideParseOptions {
  strict?: boolean;
}

export type MediaInvocationBinding =
  | { providerId: string; executor: 'gateway' }
  | { providerId: string; executor: 'provider-image'; guideSource?: 'custom' | 'official' }
  | { providerId: string; executor: 'provider-image'; connectionRevision: string; sourceAgent: 'claude-code' | 'codex' | 'pi'; guideSource: 'official' }
  | { providerId: string; executor: 'provider-http'; connectionRevision: string; sourceAgent: 'claude-code' | 'codex' | 'pi'; guideSource: 'custom' | 'official'; guideProtocol?: string }
  | { providerId: string; executor: 'provider-video'; connectionRevision: string; videoProtocol?: ProviderVideoApi; sourceAgent?: 'claude-code' | 'codex' | 'pi'; guideSource?: 'custom' | 'official' };

export type PreparedMediaInvocationGuide = Omit<MediaInvocationGuide, 'operations' | 'unsupportedCapabilities'> &
  Pick<ResolvedMediaInvocationGuide, 'modelId'> &
  MediaInvocationOperationGuide & { binding: MediaInvocationBinding };

type PlainObject = Record<string, unknown>;

const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'api-key',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'host',
  'content-length',
  'content-type',
  'proxy-authorization',
  'proxy-authenticate',
  'transfer-encoding',
  'connection',
  'trailer',
  'upgrade',
  'te',
]);
const GUIDE_FIELDS = ['schemaVersion', 'guideId', 'revision', 'connection', 'operations'] as const;
const RESOLVED_GUIDE_FIELDS = ['modelId', 'guide'] as const;
const OPERATION_FIELDS = [
  'capability',
  'requires',
  'strictInput',
  'request',
  'response',
  'instructions',
  'exampleBody',
  'inputSchema',
  'officialDocs',
] as const;
const PREPARED_GUIDE_FIELDS = [
  'schemaVersion',
  'guideId',
  'modelId',
  'revision',
  'connection',
  'binding',
  ...OPERATION_FIELDS,
] as const;
const REQUEST_FIELDS = [
  'method', 'path', 'headers', 'bodyEncoding', 'bodyModelPath', 'multipartFiles', 'localMedia',
  'timeoutMs', 'maxRequestBytes', 'maxResponseBytes',
] as const;
const POLL_FIELDS = [
  'method', 'path', 'contentPath', 'headers', 'bodyTaskIdPath', 'statusPath', 'successValues',
  'failureValues', 'errorPath', 'recommendedIntervalMs', 'timeoutMs', 'maxResponseBytes', 'media', 'usageTokensPath',
] as const;
const EXTRACTOR_FIELDS = ['path', 'encoding', 'kind', 'mediaType', 'allowedUrlHosts', 'filters', 'itemFields'] as const;
const FILTER_FIELDS = ['at', 'field', 'equals', 'startsWith'] as const;
const ITEM_FIELD_FIELDS = ['name', 'at', 'field', 'source'] as const;
const ITEM_FIELD_NAME = /^(?!xdt_)[a-z][a-z0-9_]{0,31}$/;
const RESERVED_ITEM_FIELD_NAMES = ['url', 'kind'];
const ERROR_RULE_FIELDS = ['status', 'path', 'equals', 'notEquals', 'missing', 'messagePath'] as const;
const LOCAL_MEDIA_FIELDS = ['path', 'encoding', 'mimeTypeField'] as const;
const MULTIPART_FILE_FIELDS = ['bodyField', 'formField', 'kind', 'maxItems'] as const;
const RESULT_ENCODINGS: readonly MediaResultEncoding[] = ['url', 'base64', 'base64url', 'hex'];
const RESULT_KINDS: readonly MediaResultKind[] = ['image', 'video', 'audio'];
const FEATURE_PATTERN = /^[a-z][a-zA-Z0-9.]{1,63}$/;
const UNSAFE_SEGMENTS = ['__proto__', 'prototype', 'constructor'];

class GuideIssue extends Error {
  constructor(readonly code: MediaGuideIssueCode, message: string) {
    super(message);
    this.name = 'GuideIssue';
  }
}

interface ParseContext {
  strict: boolean;
}

function invalid(message: string): never {
  throw new GuideIssue('GUIDE_INVALID', message);
}

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function requireObject(value: unknown, path: string): PlainObject {
  if (!isPlainObject(value)) invalid(`${path} must be an object`);
  return value;
}

function checkFields(value: PlainObject, allowed: readonly string[], path: string, ctx: ParseContext): void {
  if (!ctx.strict) return;
  const names = new Set(allowed);
  const field = Object.keys(value).find((candidate) => !names.has(candidate));
  if (field) invalid(`${path}.${field} is not allowed`);
}

function objectPath(value: unknown, path: string, allowWildcard = true): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 24 ||
    value.some((segment) =>
      !boundedString(segment, 128) ||
      UNSAFE_SEGMENTS.includes(segment) ||
      (!allowWildcard && segment === '*'))
  ) {
    invalid(`${path} must be a non-empty bounded string path`);
  }
  return [...value] as string[];
}

function relativePath(value: unknown, path: string, allowTaskId: boolean): string {
  const containsControlCharacter =
    typeof value === 'string' &&
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    });
  if (
    !boundedString(value, 2_048) ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('://') ||
    value.includes('\\') ||
    containsControlCharacter
  ) {
    invalid(`${path} must be a relative HTTP path`);
  }
  if (!allowTaskId && value.includes('{taskId}')) invalid(`${path} cannot contain {taskId}`);
  if (/\{(?!taskId\}|model\})/.test(value)) invalid(`${path} contains an unsupported template`);
  return value;
}

function positiveInteger(value: unknown, path: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    invalid(`${path} must be an integer between ${min} and ${max}`);
  }
  return value as number;
}

function fixedHeaders(value: unknown, path: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value) || Object.keys(value).length > 16) {
    invalid(`${path} must be an object with at most 16 fields`);
  }
  for (const [name, headerValue] of Object.entries(value)) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      invalid(`${path}.${name} is not an allowed fixed header`);
    }
    if (typeof headerValue !== 'string' || headerValue.length > 1_024 || /[\r\n]/.test(headerValue)) {
      invalid(`${path}.${name} must be a bounded string`);
    }
  }
  return { ...(value as Record<string, string>) };
}

function stringSet(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 32 ||
    value.some((item) => !boundedString(item, 128))
  ) {
    invalid(`${path} must be a non-empty bounded string array`);
  }
  if (new Set(value).size !== value.length) invalid(`${path} must not contain duplicates`);
  return [...value] as string[];
}

function trustedHosts(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 16 ||
    value.some(
      (host) =>
        typeof host !== 'string' ||
        !/^[a-z0-9.-]{1,253}$/i.test(host) ||
        !host.includes('.') ||
        /^\d+(?:\.\d+){3}$/.test(host) ||
        host.startsWith('.') ||
        host.endsWith('.') ||
        host.includes('..') ||
        host.toLowerCase().endsWith('.local'),
    )
  ) {
    invalid(`${path} must contain trusted DNS suffixes`);
  }
  return [...value] as string[];
}

function resultFilters(value: unknown, extractorPath: string[], path: string, ctx: ParseContext): MediaResultFilter[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    invalid(`${path} must contain 1 to 8 predicates`);
  }
  return value.map((item, index) => {
    const filterPath = `${path}[${index}]`;
    const filter = requireObject(item, filterPath);
    checkFields(filter, FILTER_FIELDS, filterPath, ctx);
    if (!Number.isInteger(filter.at) || (filter.at as number) < 0 || extractorPath[filter.at as number] !== '*') {
      invalid(`${filterPath}.at must point at a wildcard segment`);
    }
    if (!boundedString(filter.field, 128) || filter.field === '*' || UNSAFE_SEGMENTS.includes(filter.field)) {
      invalid(`${filterPath}.field must be a safe bounded field name`);
    }
    if ((filter.equals !== undefined) === (filter.startsWith !== undefined)) {
      invalid(`${filterPath} must declare exactly one of equals or startsWith`);
    }
    const expected = filter.equals ?? filter.startsWith;
    if (!boundedString(expected, 128)) invalid(`${filterPath} predicate must be a bounded string`);
    return {
      at: filter.at as number,
      field: filter.field,
      ...(filter.equals !== undefined ? { equals: expected } : { startsWith: expected }),
    };
  });
}

function resultItemFields(
  value: unknown,
  extractorPath: string[],
  path: string,
  ctx: ParseContext,
  allowTaskId: boolean,
): MediaResultItemField[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    invalid(`${path} must contain 1 to 8 entries`);
  }
  const names = new Set<string>();
  return value.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    const entry = requireObject(item, itemPath);
    checkFields(entry, ITEM_FIELD_FIELDS, itemPath, ctx);
    const { name, at, field, source } = entry;
    if (typeof name !== 'string' || !ITEM_FIELD_NAME.test(name) || RESERVED_ITEM_FIELD_NAMES.includes(name)) {
      invalid(`${itemPath}.name must be an allowed result field name`);
    }
    if (names.has(name)) invalid(`${path} must not repeat name`);
    names.add(name);
    if (source !== undefined) {
      if (source !== 'taskId' || at !== undefined || field !== undefined) {
        invalid(`${itemPath} must declare either at with field, or source taskId`);
      }
      if (!allowTaskId) invalid(`${itemPath}.source taskId is only valid for poll results`);
      return { name, source: 'taskId' as const };
    }
    if (!Number.isInteger(at) || (at as number) < 0 || extractorPath[at as number] !== '*') {
      invalid(`${itemPath}.at must point at a wildcard segment`);
    }
    return { name, at: at as number, field: objectPath([field], `${itemPath}.field`, false)[0]! };
  });
}

function optionalItemFields(
  value: unknown,
  extractorPath: string[],
  path: string,
  ctx: ParseContext,
  allowTaskId: boolean,
): MediaResultItemField[] | undefined {
  if (value === undefined) return undefined;
  if (ctx.strict) return resultItemFields(value, extractorPath, path, ctx, allowTaskId);
  try {
    return resultItemFields(value, extractorPath, path, ctx, allowTaskId);
  } catch {
    return undefined;
  }
}

function resultExtractor(value: unknown, path: string, ctx: ParseContext, allowTaskId: boolean): MediaResultExtractor {
  const extractor = requireObject(value, path);
  checkFields(extractor, EXTRACTOR_FIELDS, path, ctx);
  const extractorPath = objectPath(extractor.path, `${path}.path`);
  if (!RESULT_ENCODINGS.includes(extractor.encoding as MediaResultEncoding)) {
    invalid(`${path}.encoding must be url, base64, base64url or hex`);
  }
  if (!RESULT_KINDS.includes(extractor.kind as MediaResultKind)) {
    invalid(`${path}.kind must be image, video or audio`);
  }
  if (extractor.mediaType !== undefined && !boundedString(extractor.mediaType, 128)) {
    invalid(`${path}.mediaType must be a bounded string when present`);
  }
  let allowedUrlHosts: string[] | undefined;
  if (extractor.encoding === 'url') {
    allowedUrlHosts = trustedHosts(extractor.allowedUrlHosts, `${path}.allowedUrlHosts`);
  } else if (extractor.allowedUrlHosts !== undefined) {
    invalid(`${path}.allowedUrlHosts is only valid for URL results`);
  }
  const filters = extractor.filters === undefined
    ? undefined
    : resultFilters(extractor.filters, extractorPath, `${path}.filters`, ctx);
  const itemFields = optionalItemFields(extractor.itemFields, extractorPath, `${path}.itemFields`, ctx, allowTaskId);
  return {
    path: extractorPath,
    encoding: extractor.encoding as MediaResultEncoding,
    kind: extractor.kind as MediaResultKind,
    ...(extractor.mediaType !== undefined ? { mediaType: extractor.mediaType as string } : {}),
    ...(allowedUrlHosts ? { allowedUrlHosts } : {}),
    ...(filters ? { filters } : {}),
    ...(itemFields ? { itemFields } : {}),
  };
}

function resultExtractors(value: unknown, path: string, ctx: ParseContext, allowTaskId: boolean): MediaResultExtractor[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    invalid(`${path} must be a non-empty array with at most 16 entries`);
  }
  return value.map((extractor, index) => resultExtractor(extractor, `${path}[${index}]`, ctx, allowTaskId));
}

function errorRuleValue(value: unknown): value is MediaErrorRuleValue {
  return (typeof value === 'string' && value.length <= 256) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean';
}

function errorRule(value: unknown, path: string, ctx: ParseContext): MediaErrorRule {
  const rule = requireObject(value, path);
  checkFields(rule, ERROR_RULE_FIELDS, path, ctx);
  let status: number[] | undefined;
  if (rule.status !== undefined) {
    if (
      !Array.isArray(rule.status) ||
      rule.status.length === 0 ||
      rule.status.length > 8 ||
      rule.status.some((code) => !Number.isInteger(code) || code < 100 || code > 599) ||
      new Set(rule.status).size !== rule.status.length
    ) {
      invalid(`${path}.status must contain 1 to 8 distinct HTTP status codes`);
    }
    status = [...rule.status] as number[];
  }
  const predicates = ['equals', 'notEquals', 'missing'].filter((key) => rule[key] !== undefined);
  if (predicates.length !== 1) invalid(`${path} must declare exactly one of equals, notEquals or missing`);
  if (rule.missing !== undefined && rule.missing !== true) invalid(`${path}.missing must be true`);
  for (const key of ['equals', 'notEquals'] as const) {
    if (rule[key] !== undefined && !errorRuleValue(rule[key])) {
      invalid(`${path}.${key} must be a string, number or boolean`);
    }
  }
  return {
    ...(status ? { status } : {}),
    path: objectPath(rule.path, `${path}.path`, false),
    ...(rule.equals !== undefined ? { equals: rule.equals as MediaErrorRuleValue } : {}),
    ...(rule.notEquals !== undefined ? { notEquals: rule.notEquals as MediaErrorRuleValue } : {}),
    ...(rule.missing === true ? { missing: true as const } : {}),
    ...(rule.messagePath !== undefined
      ? { messagePath: objectPath(rule.messagePath, `${path}.messagePath`, false) }
      : {}),
  };
}

function multipartFiles(value: unknown, path: string, ctx: ParseContext): MediaMultipartFileGuide[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    invalid(`${path} must be a non-empty array with at most 16 entries`);
  }
  const bodyFields = new Set<string>();
  return value.map((item, index) => {
    const filePath = `${path}[${index}]`;
    const file = requireObject(item, filePath);
    checkFields(file, MULTIPART_FILE_FIELDS, filePath, ctx);
    if (!boundedString(file.bodyField, 128) || !/^[A-Za-z0-9_.-]+$/.test(file.bodyField)) {
      invalid(`${filePath}.bodyField must be a safe bounded string`);
    }
    if (
      !boundedString(file.formField, 128) ||
      !/^[A-Za-z0-9_.-]+$/.test(file.formField.replaceAll('[', '').replaceAll(']', ''))
    ) {
      invalid(`${filePath}.formField must be a bounded string`);
    }
    if (!RESULT_KINDS.includes(file.kind as MediaResultKind)) {
      invalid(`${filePath}.kind must be image, video or audio`);
    }
    const maxItems = positiveInteger(file.maxItems, `${filePath}.maxItems`, 1, 16);
    if (bodyFields.has(file.bodyField)) invalid(`${path} must not repeat bodyField`);
    bodyFields.add(file.bodyField);
    return { bodyField: file.bodyField, formField: file.formField, kind: file.kind as MediaResultKind, maxItems };
  });
}

function localMediaInputs(value: unknown, path: string, ctx: ParseContext): MediaLocalMediaInput[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    invalid(`${path} must contain 1 to 8 entries`);
  }
  return value.map((item, index) => {
    const inputPath = `${path}[${index}]`;
    const input = requireObject(item, inputPath);
    checkFields(input, LOCAL_MEDIA_FIELDS, inputPath, ctx);
    if (input.encoding !== 'base64') invalid(`${inputPath}.encoding must be base64`);
    if (input.mimeTypeField !== undefined &&
        (typeof input.mimeTypeField !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(input.mimeTypeField) ||
          UNSAFE_SEGMENTS.includes(input.mimeTypeField))) {
      invalid(`${inputPath}.mimeTypeField must be a safe field name`);
    }
    return {
      path: objectPath(input.path, `${inputPath}.path`),
      encoding: 'base64' as const,
      ...(input.mimeTypeField !== undefined ? { mimeTypeField: input.mimeTypeField as string } : {}),
    };
  });
}

function httpRequest(value: unknown, path: string, ctx: ParseContext): MediaHttpRequestGuide {
  const request = requireObject(value, path);
  checkFields(request, REQUEST_FIELDS, path, ctx);
  if (request.method !== 'POST') invalid(`${path}.method must be POST`);
  const requestPath = relativePath(request.path, `${path}.path`, false);
  const headers = fixedHeaders(request.headers, `${path}.headers`);
  if (request.bodyEncoding !== undefined && request.bodyEncoding !== 'json' && request.bodyEncoding !== 'multipart') {
    invalid(`${path}.bodyEncoding must be json or multipart`);
  }
  const bodyModelPath = request.bodyModelPath === undefined
    ? undefined
    : objectPath(request.bodyModelPath, `${path}.bodyModelPath`);
  let files: MediaMultipartFileGuide[] | undefined;
  if (request.bodyEncoding === 'multipart') {
    if (bodyModelPath !== undefined && bodyModelPath.length !== 1) {
      invalid(`${path}.bodyModelPath must be top-level for multipart requests`);
    }
    files = multipartFiles(request.multipartFiles, `${path}.multipartFiles`, ctx);
    if (request.localMedia !== undefined) invalid(`${path}.localMedia is only valid for JSON requests`);
  } else if (request.multipartFiles !== undefined) {
    invalid(`${path}.multipartFiles is only valid for multipart requests`);
  }
  const localMedia = request.localMedia === undefined
    ? undefined
    : localMediaInputs(request.localMedia, `${path}.localMedia`, ctx);
  const timeoutMs = positiveInteger(request.timeoutMs, `${path}.timeoutMs`, 1, 600_000);
  const maxRequestBytes = positiveInteger(request.maxRequestBytes, `${path}.maxRequestBytes`, 1, 268_435_456);
  const maxResponseBytes = positiveInteger(request.maxResponseBytes, `${path}.maxResponseBytes`, 1, 268_435_456);
  return {
    method: 'POST',
    path: requestPath,
    ...(headers ? { headers } : {}),
    ...(request.bodyEncoding !== undefined ? { bodyEncoding: request.bodyEncoding as MediaRequestBodyEncoding } : {}),
    ...(bodyModelPath ? { bodyModelPath } : {}),
    ...(files ? { multipartFiles: files } : {}),
    ...(localMedia ? { localMedia } : {}),
    timeoutMs,
    maxRequestBytes,
    maxResponseBytes,
  };
}

function usageTokensPath(value: unknown, path: string, ctx: ParseContext): string[] | undefined {
  if (value === undefined) return undefined;
  if (ctx.strict) return objectPath(value, path, false);
  try {
    return objectPath(value, path, false);
  } catch {
    return undefined;
  }
}

function asyncPoll(value: unknown, path: string, ctx: ParseContext): MediaAsyncPollGuide {
  const poll = requireObject(value, path);
  checkFields(poll, POLL_FIELDS, path, ctx);
  if (poll.method !== 'GET' && poll.method !== 'POST') invalid(`${path}.method must be GET or POST`);
  const pollPath = relativePath(poll.path, `${path}.path`, true);
  let contentPath: string | undefined;
  if (poll.contentPath !== undefined) {
    contentPath = relativePath(poll.contentPath, `${path}.contentPath`, true);
    if (!contentPath.includes('{taskId}')) invalid(`${path}.contentPath must include {taskId}`);
  }
  const headers = fixedHeaders(poll.headers, `${path}.headers`);
  if (poll.method === 'GET') {
    if (!pollPath.includes('{taskId}')) invalid(`${path} GET polling path must include {taskId}`);
    if (poll.bodyTaskIdPath !== undefined) invalid(`${path}.bodyTaskIdPath is only valid for POST polling`);
  } else if (poll.bodyTaskIdPath === undefined && !pollPath.includes('{taskId}')) {
    invalid(`${path} POST polling must declare bodyTaskIdPath or {taskId}`);
  }
  const bodyTaskIdPath = poll.bodyTaskIdPath === undefined
    ? undefined
    : objectPath(poll.bodyTaskIdPath, `${path}.bodyTaskIdPath`);
  const statusPath = objectPath(poll.statusPath, `${path}.statusPath`);
  const successValues = stringSet(poll.successValues, `${path}.successValues`);
  const failureValues = stringSet(poll.failureValues, `${path}.failureValues`);
  const rule = poll.errorPath === undefined ? undefined : errorRule(poll.errorPath, `${path}.errorPath`, ctx);
  const recommendedIntervalMs = positiveInteger(poll.recommendedIntervalMs, `${path}.recommendedIntervalMs`, 1, 300_000);
  const timeoutMs = positiveInteger(poll.timeoutMs, `${path}.timeoutMs`, 1, 600_000);
  const maxResponseBytes = positiveInteger(poll.maxResponseBytes, `${path}.maxResponseBytes`, 1, 268_435_456);
  const media = resultExtractors(poll.media, `${path}.media`, ctx, true);
  const usage = usageTokensPath(poll.usageTokensPath, `${path}.usageTokensPath`, ctx);
  return {
    method: poll.method,
    path: pollPath,
    ...(contentPath !== undefined ? { contentPath } : {}),
    ...(headers ? { headers } : {}),
    ...(bodyTaskIdPath ? { bodyTaskIdPath } : {}),
    statusPath,
    successValues,
    failureValues,
    ...(rule ? { errorPath: rule } : {}),
    recommendedIntervalMs,
    timeoutMs,
    maxResponseBytes,
    media,
    ...(usage ? { usageTokensPath: usage } : {}),
  };
}

function responseGuide(value: unknown, path: string, ctx: ParseContext): MediaSyncResponseGuide | MediaAsyncResponseGuide {
  const response = requireObject(value, path);
  if (response.mode === 'sync') {
    checkFields(response, ['mode', 'media', 'errorPath', 'usageTokensPath'], path, ctx);
    const media = resultExtractors(response.media, `${path}.media`, ctx, false);
    const rule = response.errorPath === undefined ? undefined : errorRule(response.errorPath, `${path}.errorPath`, ctx);
    const usage = usageTokensPath(response.usageTokensPath, `${path}.usageTokensPath`, ctx);
    return { mode: 'sync', media, ...(rule ? { errorPath: rule } : {}), ...(usage ? { usageTokensPath: usage } : {}) };
  }
  if (response.mode === 'async') {
    checkFields(response, ['mode', 'taskIdPath', 'poll', 'errorPath'], path, ctx);
    const taskIdPath = objectPath(response.taskIdPath, `${path}.taskIdPath`);
    const poll = asyncPoll(response.poll, `${path}.poll`, ctx);
    const rule = response.errorPath === undefined ? undefined : errorRule(response.errorPath, `${path}.errorPath`, ctx);
    return { mode: 'async', taskIdPath, poll, ...(rule ? { errorPath: rule } : {}) };
  }
  return invalid(`${path}.mode must be sync or async`);
}

function guideFeatures(value: unknown, path: string): MediaGuideFeature[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 16 ||
    value.some((feature) => typeof feature !== 'string' || !FEATURE_PATTERN.test(feature)) ||
    new Set(value).size !== value.length
  ) {
    invalid(`${path} must contain 1 to 16 distinct feature names`);
  }
  return [...value] as MediaGuideFeature[];
}

function unknownEnum(value: unknown, allowed: readonly string[]): value is string {
  return typeof value === 'string' && !allowed.includes(value);
}

function extractorEnumIssue(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const extractor of value) {
    if (!isPlainObject(extractor)) continue;
    if (unknownEnum(extractor.encoding, RESULT_ENCODINGS)) return `result encoding ${extractor.encoding}`;
    if (unknownEnum(extractor.kind, RESULT_KINDS)) return `result kind ${extractor.kind}`;
  }
  return null;
}

function unsupportedOperationReason(operation: PlainObject): string | null {
  if (Array.isArray(operation.requires)) {
    const feature = operation.requires.find(
      (item) => typeof item === 'string' && !(MEDIA_GUIDE_FEATURES as readonly string[]).includes(item),
    );
    if (feature !== undefined) return `feature ${feature as string}`;
  }
  if (unknownEnum(operation.capability, MODEL_ACCESS_MEDIA_CAPABILITIES)) return `capability ${operation.capability}`;
  const request = isPlainObject(operation.request) ? operation.request : {};
  if (unknownEnum(request.method, ['POST'])) return `request method ${request.method}`;
  if (unknownEnum(request.bodyEncoding, ['json', 'multipart'])) return `body encoding ${request.bodyEncoding}`;
  if (Array.isArray(request.multipartFiles)) {
    const file = request.multipartFiles.find((item) => isPlainObject(item) && unknownEnum(item.kind, RESULT_KINDS));
    if (file) return `multipart kind ${(file as PlainObject).kind as string}`;
  }
  if (Array.isArray(request.localMedia)) {
    const input = request.localMedia.find((item) => isPlainObject(item) && unknownEnum(item.encoding, ['base64']));
    if (input) return `local media encoding ${(input as PlainObject).encoding as string}`;
  }
  const response = isPlainObject(operation.response) ? operation.response : {};
  if (unknownEnum(response.mode, ['sync', 'async'])) return `response mode ${response.mode}`;
  const media = extractorEnumIssue(response.media);
  if (media) return media;
  const poll = isPlainObject(response.poll) ? response.poll : {};
  if (unknownEnum(poll.method, ['GET', 'POST'])) return `poll method ${poll.method}`;
  return extractorEnumIssue(poll.media);
}

function usedFeatures(operation: MediaInvocationOperationGuide): MediaGuideFeature[] {
  const used = new Set<MediaGuideFeature>();
  const response = operation.response;
  const extractors = response.mode === 'sync' ? response.media : [...response.poll.media];
  if (operation.strictInput === true) used.add('strictInput');
  if (response.errorPath || (response.mode === 'async' && response.poll.errorPath)) used.add('errorPath');
  for (const extractor of extractors) {
    if (extractor.filters) used.add('filters');
    if (extractor.encoding === 'hex') used.add('encoding.hex');
    if (extractor.encoding === 'base64url') used.add('encoding.base64url');
  }
  if (operation.request.localMedia) used.add('localMedia.base64');
  return [...used];
}

function officialDocsUrl(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (!boundedString(value, 2_048)) invalid(`${path}.officialDocs must be a URL`);
  try {
    const docs = new URL(value);
    if (docs.protocol !== 'https:' || !docs.hostname || docs.username || docs.password) {
      invalid(`${path}.officialDocs must be an HTTPS URL`);
    }
  } catch (error) {
    if (error instanceof GuideIssue) throw error;
    invalid(`${path}.officialDocs must be an HTTPS URL`);
  }
  return value;
}

function operationGuide(value: unknown, path: string, ctx: ParseContext): MediaInvocationOperationGuide {
  const operation = requireObject(value, path);
  const unsupported = unsupportedOperationReason(operation);
  if (unsupported) {
    throw new GuideIssue(ctx.strict ? 'GUIDE_INVALID' : 'CLIENT_UPGRADE_REQUIRED', `${path} uses unsupported ${unsupported}`);
  }
  checkFields(operation, OPERATION_FIELDS, path, ctx);
  const requires = guideFeatures(operation.requires, `${path}.requires`);
  if (typeof operation.capability !== 'string' ||
      !MODEL_ACCESS_MEDIA_CAPABILITIES.includes(operation.capability as MediaCapability)) {
    invalid(`${path}.capability must be supported`);
  }
  if (operation.strictInput !== undefined && typeof operation.strictInput !== 'boolean') {
    invalid(`${path}.strictInput must be a boolean`);
  }
  if (!boundedString(operation.instructions, 20_000)) invalid(`${path}.instructions must be a bounded string`);
  const request = httpRequest(operation.request, `${path}.request`, ctx);
  const response = responseGuide(operation.response, `${path}.response`, ctx);
  if (!isPlainObject(operation.exampleBody)) invalid(`${path}.exampleBody must be an object`);
  if (!isPlainObject(operation.inputSchema)) invalid(`${path}.inputSchema must be an object`);
  const officialDocs = officialDocsUrl(operation.officialDocs, path);
  const parsed: MediaInvocationOperationGuide = {
    capability: operation.capability as MediaCapability,
    ...(requires ? { requires } : {}),
    ...(operation.strictInput !== undefined ? { strictInput: operation.strictInput as boolean } : {}),
    request,
    response,
    instructions: operation.instructions,
    exampleBody: operation.exampleBody,
    inputSchema: operation.inputSchema,
    ...(officialDocs !== undefined ? { officialDocs } : {}),
  };
  if (ctx.strict) {
    const undeclared = usedFeatures(parsed).find((feature) => !requires?.includes(feature));
    if (undeclared) invalid(`${path}.requires must declare ${undeclared}`);
  }
  return parsed;
}

function guideHeader(value: PlainObject, fields: readonly string[], ctx: ParseContext): void {
  checkFields(value, fields, 'guide', ctx);
  if (value.schemaVersion !== MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION) {
    if (typeof value.schemaVersion === 'number' && !ctx.strict) {
      throw new GuideIssue('CLIENT_UPGRADE_REQUIRED', `guide.schemaVersion ${value.schemaVersion} is not supported`);
    }
    invalid(`guide.schemaVersion must be ${MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION}`);
  }
  if (!boundedString(value.guideId, 128) || !/^[a-zA-Z0-9._-]+$/.test(value.guideId)) {
    invalid('guide.guideId must be a bounded identifier');
  }
  if (!boundedString(value.revision, 128)) invalid('guide.revision must be a bounded string');
  if (value.connection !== undefined) {
    const connection = requireObject(value.connection, 'guide.connection');
    if (Object.keys(connection).some((field) => field !== 'providerId')) {
      invalid('guide.connection.providerId is the only allowed field');
    }
    if (!boundedString(connection.providerId, 128) || !/^[a-zA-Z0-9_-]+$/.test(connection.providerId)) {
      invalid('guide.connection.providerId must be a bounded string');
    }
  }
}

function settle<T>(run: () => T): MediaGuideParseResult<T> {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    if (error instanceof GuideIssue) return { ok: false, error: error.message, code: error.code };
    throw error;
  }
}

function invocationGuide(value: unknown, ctx: ParseContext): MediaInvocationGuide {
  const guide = requireObject(value, 'guide');
  guideHeader(guide, GUIDE_FIELDS, ctx);
  if (!Array.isArray(guide.operations) || guide.operations.length === 0 || guide.operations.length > 16) {
    invalid('guide.operations must be a non-empty array with at most 16 entries');
  }
  const operations: MediaInvocationOperationGuide[] = [];
  const skipped: string[] = [];
  let firstSkip = '';
  for (const [index, candidate] of guide.operations.entries()) {
    try {
      operations.push(operationGuide(candidate, `guide.operations[${index}]`, ctx));
    } catch (error) {
      if (!(error instanceof GuideIssue) || error.code !== 'CLIENT_UPGRADE_REQUIRED') throw error;
      firstSkip ||= error.message;
      const capability = isPlainObject(candidate) ? candidate.capability : undefined;
      if (typeof capability === 'string' && boundedString(capability, 128)) skipped.push(capability);
    }
  }
  if (operations.length === 0) throw new GuideIssue('CLIENT_UPGRADE_REQUIRED', firstSkip);
  const capabilities = new Set<string>();
  for (const operation of operations) {
    if (capabilities.has(operation.capability)) invalid('guide.operations must not contain duplicate capabilities');
    capabilities.add(operation.capability);
  }
  const unsupportedCapabilities = [...new Set(skipped)].filter((capability) => !capabilities.has(capability));
  return {
    schemaVersion: MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION,
    guideId: guide.guideId as string,
    revision: guide.revision as string,
    operations,
    ...(unsupportedCapabilities.length ? { unsupportedCapabilities } : {}),
  };
}

export function parseMediaInvocationGuide(
  value: unknown,
  options: MediaGuideParseOptions = {},
): MediaGuideParseResult<MediaInvocationGuide> {
  return settle(() => invocationGuide(value, { strict: options.strict === true }));
}

export function parseResolvedMediaInvocationGuide(
  value: unknown,
): MediaGuideParseResult<ResolvedMediaInvocationGuide> {
  return settle(() => {
    const resolved = requireObject(value, 'resolved guide');
    checkFields(resolved, RESOLVED_GUIDE_FIELDS, 'resolvedGuide', { strict: false });
    if (!boundedString(resolved.modelId, 256)) invalid('resolvedGuide.modelId must be a bounded string');
    return { modelId: resolved.modelId, guide: invocationGuide(resolved.guide, { strict: false }) };
  });
}

function preparedBinding(value: PlainObject): MediaInvocationBinding {
  let binding = value.binding;
  if (binding === undefined && isPlainObject(value.connection)) {
    const executor = value.guideId === 'cindy-provider-image-v1' ? 'provider-image'
      : value.guideId === 'cindy-provider-xai-video-v1' ? 'provider-video' : 'gateway';
    binding = {
      providerId: value.connection.providerId, executor,
      ...(executor === 'provider-video' ? { connectionRevision: value.revision } : {}),
    };
  } else if (value.connection !== undefined) {
    invalid('guide must not contain both binding and legacy connection');
  }
  if (!isPlainObject(binding)) invalid('guide.binding must be an object');
  const bindingFields = binding.executor === 'provider-http'
    ? ['providerId', 'executor', 'connectionRevision', 'sourceAgent', 'guideSource', 'guideProtocol'] : binding.executor === 'provider-video'
    ? ['providerId', 'executor', 'connectionRevision', 'videoProtocol', 'sourceAgent', 'guideSource']
    : binding.executor === 'provider-image' ? ['providerId', 'executor', 'guideSource', 'sourceAgent', 'connectionRevision'] : ['providerId', 'executor'];
  checkFields(binding, bindingFields, 'guide.binding', { strict: true });
  const providerId = binding.providerId;
  const sharedId =
    binding.executor === 'provider-image' && value.capability === 'image.generate' && typeof providerId === 'string'
      ? providerShareIdOfAgentDeviceId(providerId)
      : null;
  if (!boundedString(providerId, 128) || !/^[a-zA-Z0-9_-]+$/.test(sharedId ?? providerId)) {
    invalid('guide.binding.providerId must be a bounded identifier');
  }
  if (!['gateway', 'provider-image', 'provider-video', 'provider-http'].includes(binding.executor as string)) {
    invalid('guide.binding.executor must be supported');
  }
  if (['provider-video', 'provider-http'].includes(binding.executor as string) && !boundedString(binding.connectionRevision, 128)) {
    invalid('guide.binding.connectionRevision must be a bounded string');
  }
  if (binding.videoProtocol !== undefined && !isProviderVideoApi(binding.videoProtocol)) {
    invalid('guide.binding.videoProtocol must be supported');
  }
  if (binding.sourceAgent !== undefined && !['claude-code', 'codex', 'pi'].includes(binding.sourceAgent as string)) {
    invalid('guide.binding.sourceAgent must be supported');
  }
  if (binding.executor === 'provider-http' &&
      (binding.sourceAgent === undefined || !['custom', 'official'].includes(binding.guideSource as string))) {
    invalid('guide.binding must identify the selected runtime and Guide source');
  }
  if (binding.guideProtocol !== undefined &&
      (typeof binding.guideProtocol !== 'string' || !/^[a-z][a-z0-9-]{2,63}$/.test(binding.guideProtocol))) {
    invalid('guide.binding.guideProtocol must be a protocol identifier');
  }
  if (binding.executor === 'provider-image' &&
      (binding.sourceAgent !== undefined || binding.connectionRevision !== undefined) &&
      (binding.sourceAgent === undefined || !boundedString(binding.connectionRevision, 128) || binding.guideSource !== 'official')) {
    invalid('guide.binding must identify the selected image connection and official Guide');
  }
  if (binding.guideSource !== undefined && !['custom', 'official'].includes(binding.guideSource as string)) {
    invalid('guide.binding.guideSource must be supported');
  }
  return { ...binding } as MediaInvocationBinding;
}

export function parsePreparedMediaInvocationGuide(
  value: unknown,
): MediaGuideParseResult<PreparedMediaInvocationGuide> {
  return settle(() => {
    const snapshot = requireObject(value, 'guide');
    const ctx = { strict: false };
    guideHeader(snapshot, PREPARED_GUIDE_FIELDS, ctx);
    if (!boundedString(snapshot.modelId, 256)) invalid('guide.modelId must be a bounded string');
    const operation = operationGuide(snapshot, 'guide', ctx);
    const binding = preparedBinding(snapshot);
    return {
      schemaVersion: MODEL_ACCESS_INVOCATION_GUIDE_SCHEMA_VERSION,
      guideId: snapshot.guideId as string,
      revision: snapshot.revision as string,
      modelId: snapshot.modelId,
      ...operation,
      binding,
    };
  });
}
