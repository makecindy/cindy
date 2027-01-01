import { isAttachmentOssRef } from './attachmentOssRef.js';
import { isPeerAttachmentRef } from './peerAttachment.js';

export const COMPOSER_DRAFT_NEW_SESSION_KEY = '__new__';
export const COMPOSER_DRAFT_GET_CHANNEL = 'maker:composer-draft:get';
export const COMPOSER_DRAFT_LIST_CHANNEL = 'maker:composer-draft:list';
export const COMPOSER_DRAFT_MUTATE_CHANNEL = 'maker:composer-draft:mutate';
export const COMPOSER_DRAFT_CHANGED_CHANNEL = 'maker:composer-draft:changed';

export const COMPOSER_DRAFT_MAX_TEXT_BYTES = 512 * 1024;
export const COMPOSER_DRAFT_MAX_ANNOTATION_BYTES = 512 * 1024;
export const COMPOSER_DRAFT_MAX_BROWSER_COMMENTS = 50;
export const COMPOSER_DRAFT_MAX_BROWSER_COMMENTS_BYTES = 512 * 1024;
export const COMPOSER_DRAFT_MAX_ATTACHMENTS = 20;
export const COMPOSER_DRAFT_MAX_ENTRIES = 200;
export const COMPOSER_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES = 500;
export const COMPOSER_DRAFT_ATTACHMENT_PREUPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const COMPOSER_DRAFT_MUTATE_TIMEOUT_MS = 30_000;

export type ComposerDraftAttachmentCategory = 'image' | 'pdf' | 'audio' | 'video' | 'text' | 'file';

const ATTACHMENT_CATEGORIES = new Set<ComposerDraftAttachmentCategory>([
  'image',
  'pdf',
  'audio',
  'video',
  'text',
  'file',
]);

const BLOB_URL_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]{1,10}$/i;
const SESSION_KEY_CONTROL_RE = /[\u0000-\u001f\u007f]/;

export type ComposerDraftAnnotationMarkKind =
  | 'pen'
  | 'rect'
  | 'ellipse'
  | 'polygon'
  | 'line'
  | 'arrow'
  | 'step'
  | 'text'
  | 'crop';

export type ComposerDraftAnnotationMarkInk =
  | 'red'
  | 'yellow'
  | 'green'
  | 'blue'
  | 'black'
  | 'white';

export type ComposerDraftAnnotationMarkSize = 0 | 1 | 2;

export interface ComposerDraftAnnotationMark {
  points: { x: number; y: number }[];
  kind?: ComposerDraftAnnotationMarkKind;
  ink?: ComposerDraftAnnotationMarkInk;
  size?: ComposerDraftAnnotationMarkSize;
  filled?: boolean;
  text?: string;
  step?: number;
  fitted?: boolean;
}

export interface ComposerDraftAnnotationImageSize {
  width: number;
  height: number;
}

const ANNOTATION_MARK_KINDS = new Set<ComposerDraftAnnotationMarkKind>([
  'pen',
  'rect',
  'ellipse',
  'polygon',
  'line',
  'arrow',
  'step',
  'text',
  'crop',
]);

const ANNOTATION_MARK_INKS = new Set<ComposerDraftAnnotationMarkInk>([
  'red',
  'yellow',
  'green',
  'blue',
  'black',
  'white',
]);

const ANNOTATION_MARK_MIN_POINTS: Record<ComposerDraftAnnotationMarkKind, number> = {
  pen: 1,
  rect: 2,
  ellipse: 2,
  polygon: 3,
  line: 2,
  arrow: 2,
  step: 1,
  text: 1,
  crop: 2,
};

const MAX_ANNOTATION_TEXT_LENGTH = 500;
const MAX_ANNOTATION_STEP = 999;

export interface ComposerDraftAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  ext: string;
  category: ComposerDraftAttachmentCategory;
  mediaUrl?: string;
  stagedPath?: string;
  originalName?: string;
  cacheUrlShared?: boolean;
  stagedPathShared?: boolean;
  annotationStrokes?: ComposerDraftAnnotationMark[];
  annotationImageSize?: ComposerDraftAnnotationImageSize;
  addedAt: number;
  sourceDeviceId?: string;
}

export interface ComposerDraftAttachmentInput {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  ext: string;
  category: ComposerDraftAttachmentCategory;
  mediaUrl?: string;
  stagedPath?: string;
  remoteRef?: string;
  originalName?: string;
  cacheUrlShared?: boolean;
  stagedPathShared?: boolean;
  annotationStrokes?: ComposerDraftAnnotationMark[];
  annotationImageSize?: ComposerDraftAnnotationImageSize;
  addedAt?: number;
}

export type ComposerDraftBrowserCommentKind = 'element' | 'region' | 'text';

export interface ComposerDraftBrowserCommentDesignBaseline {
  styles: Record<string, string>;
  editableText: string | null;
  provenance: Record<string, string>;
}

export interface ComposerDraftBrowserCommentStyleChange {
  property: string;
  previousValue: string;
  value: string;
}

export interface ComposerDraftBrowserCommentTarget {
  kind: ComposerDraftBrowserCommentKind;
  point: { x: number; y: number };
  viewport: { width: number; height: number };
  region: { x: number; y: number; width: number; height: number } | null;
  selectedText: string | null;
  immediate: boolean;
  targetTag: string | null;
  targetLabel: string | null;
  targetRole: string | null;
  targetSelector: string | null;
  targetPath: string | null;
  nearbyText: string | null;
  themeVariant: 'light' | 'dark' | null;
  designBaseline: ComposerDraftBrowserCommentDesignBaseline | null;
  markerNumber: number;
}

export interface ComposerDraftBrowserCommentScreenshot {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  ext: string;
  category: 'image';
  mediaUrl?: string;
  originalName?: string;
  cacheUrlShared?: boolean;
  addedAt: number;
}

export interface ComposerDraftBrowserComment {
  id: string;
  sourcePageId?: string;
  markerNumber: number;
  pageUrl: string;
  target: ComposerDraftBrowserCommentTarget;
  comment: string;
  screenshot: ComposerDraftBrowserCommentScreenshot;
  styleChanges?: ComposerDraftBrowserCommentStyleChange[];
}

export interface ComposerDraftRecord {
  sessionKey: string;
  text: string;
  richDoc?: Record<string, unknown> | null;
  richDocText?: string;
  attachments: ComposerDraftAttachment[];
  browserComments?: ComposerDraftBrowserComment[];
  revision: number;
  updatedAt: number;
  sourceDeviceId?: string;
}

export interface ComposerDraftGetResult {
  sessionKey: string;
  draft: ComposerDraftRecord | null;
  revision: number;
  clearedAt?: number;
}

export interface ComposerDraftListResult {
  drafts: ComposerDraftRecord[];
  revision: number;
  clearedBySessionKey?: Record<string, number>;
}

export type ComposerDraftClearReason = 'sent' | 'manual' | 'deleted';

export interface ComposerDraftLegacyEntry {
  sessionKey: string;
  text: string;
  richDoc?: Record<string, unknown> | null;
  updatedAt: number;
}

export type ComposerDraftMutation =
  | {
      op: 'setText';
      sessionKey: string;
      text: string;
      richDoc?: Record<string, unknown> | null;
      baseRevision?: number;
      updatedAt?: number;
      sourceDeviceId?: string;
    }
  | {
      op: 'addAttachment';
      sessionKey: string;
      attachment: ComposerDraftAttachmentInput;
      baseRevision?: number;
      updatedAt?: number;
      sourceDeviceId?: string;
    }
  | {
      op: 'removeAttachment';
      sessionKey: string;
      attachmentId: string;
      baseRevision?: number;
      updatedAt?: number;
      sourceDeviceId?: string;
    }
  | {
      op: 'setBrowserComments';
      sessionKey: string;
      browserComments: ComposerDraftBrowserComment[];
      baseRevision?: number;
      updatedAt?: number;
      sourceDeviceId?: string;
    }
  | {
      op: 'clear';
      sessionKey: string;
      reason?: ComposerDraftClearReason;
      baseRevision?: number;
      updatedAt?: number;
      sourceDeviceId?: string;
    }
  | {
      op: 'importLegacy';
      entries: ComposerDraftLegacyEntry[];
      sourceDeviceId?: string;
    };

export type ComposerDraftChangedOp = 'setText' | 'addAttachment' | 'removeAttachment' | 'clear';

export interface ComposerDraftChangedEvent {
  sessionKey: string;
  op: ComposerDraftChangedOp;
  draft: ComposerDraftRecord | null;
  revision: number;
  updatedAt: number;
  clearedAt?: number;
  sourceDeviceId?: string;
}

export interface ComposerDraftMutateResult {
  applied: boolean;
  draft: ComposerDraftRecord | null;
  revision: number;
  clearedAt?: number;
  attachment?: ComposerDraftAttachment;
}

export function isValidComposerDraftSessionKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === COMPOSER_DRAFT_NEW_SESSION_KEY) return true;
  if (value.length === 0 || value.length > 128) return false;
  if (value.includes(':') || value.startsWith('__') || SESSION_KEY_CONTROL_RE.test(value)) {
    return false;
  }
  return true;
}

export function isValidComposerDraftBlobUrl(value: unknown): value is string {
  return typeof value === 'string' && BLOB_URL_RE.test(value);
}

export function isValidComposerDraftRemoteRef(value: unknown): value is string {
  return typeof value === 'string' && (isAttachmentOssRef(value) || isPeerAttachmentRef(value));
}

export function shouldPreuploadComposerDraftAttachment(
  category: ComposerDraftAttachmentCategory,
  size: number,
): boolean {
  if (category === 'image') return true;
  if (!Number.isFinite(size) || size < 0) return false;
  return size <= COMPOSER_DRAFT_ATTACHMENT_PREUPLOAD_MAX_BYTES;
}

export function utf16ByteLength(text: string): number {
  return text.length * 2;
}

function readOptionalShortString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function readFiniteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function readRichDoc(value: unknown): Record<string, unknown> | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (obj.type !== 'doc') return undefined;
  try {
    const serialized = JSON.stringify(obj);
    if (utf16ByteLength(serialized) > COMPOSER_DRAFT_MAX_TEXT_BYTES) return undefined;
    return obj;
  } catch {
    return undefined;
  }
}

function parseAnnotationPoints(value: unknown): { x: number; y: number }[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const points: { x: number; y: number }[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { x, y } = item as { x?: unknown; y?: unknown };
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    points.push({ x, y });
  }
  return points;
}

function parseAnnotationMark(value: unknown): ComposerDraftAnnotationMark | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const points = parseAnnotationPoints(source.points);
  if (!points) return null;
  const kind = source.kind ?? 'pen';
  if (typeof kind !== 'string' || !ANNOTATION_MARK_KINDS.has(kind as ComposerDraftAnnotationMarkKind)) {
    return null;
  }
  const known = kind as ComposerDraftAnnotationMarkKind;
  if (points.length < ANNOTATION_MARK_MIN_POINTS[known]) return null;
  const mark: ComposerDraftAnnotationMark = { points };
  if (known !== 'pen') mark.kind = known;
  if (source.ink !== undefined && source.ink !== 'red') {
    if (typeof source.ink !== 'string' || !ANNOTATION_MARK_INKS.has(source.ink as ComposerDraftAnnotationMarkInk)) {
      return null;
    }
    mark.ink = source.ink as ComposerDraftAnnotationMarkInk;
  }
  if (source.size === 0 || source.size === 2) mark.size = source.size;
  if (source.filled === true) mark.filled = true;
  if (source.fitted === true) mark.fitted = true;
  if (known === 'text') {
    if (typeof source.text !== 'string' || !source.text.trim()) return null;
    mark.text = source.text.slice(0, MAX_ANNOTATION_TEXT_LENGTH);
  }
  if (known === 'step') {
    const step = source.step;
    if (typeof step !== 'number' || !Number.isInteger(step) || step < 1 || step > MAX_ANNOTATION_STEP) {
      return null;
    }
    mark.step = step;
  }
  return mark;
}

export function parseComposerDraftAnnotationStrokes(
  value: unknown,
): ComposerDraftAnnotationMark[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const marks: ComposerDraftAnnotationMark[] = [];
  for (const item of value) {
    const mark = parseAnnotationMark(item);
    if (!mark) return undefined;
    marks.push(mark);
  }
  try {
    if (utf16ByteLength(JSON.stringify(marks)) > COMPOSER_DRAFT_MAX_ANNOTATION_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return marks;
}

export function parseComposerDraftAnnotationImageSize(
  value: unknown,
): ComposerDraftAnnotationImageSize | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { width, height } = value as { width?: unknown; height?: unknown };
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { width, height };
}

export function parseComposerDraftAttachment(value: unknown): ComposerDraftAttachment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = readOptionalShortString(raw.id, 128);
  const name = readOptionalShortString(raw.name, 512);
  const mimeType = readOptionalShortString(raw.mimeType, 160) ?? 'application/octet-stream';
  const size = readFiniteNonNegativeInt(raw.size);
  const ext = typeof raw.ext === 'string' && raw.ext.length <= 32 ? raw.ext : '';
  const category = typeof raw.category === 'string' && ATTACHMENT_CATEGORIES.has(raw.category as ComposerDraftAttachmentCategory)
    ? (raw.category as ComposerDraftAttachmentCategory)
    : null;
  const addedAt = readFiniteNonNegativeInt(raw.addedAt);
  if (!id || !name || size === undefined || !category || addedAt === undefined) return null;
  const mediaUrl = isValidComposerDraftBlobUrl(raw.mediaUrl) ? raw.mediaUrl : undefined;
  const stagedPath = readOptionalShortString(raw.stagedPath, 2048);
  const originalName = readOptionalShortString(raw.originalName, 512);
  const cacheUrlShared = raw.cacheUrlShared === true ? (true as const) : undefined;
  const stagedPathShared = raw.stagedPathShared === true ? (true as const) : undefined;
  const annotationStrokes = category === 'image' ? parseComposerDraftAnnotationStrokes(raw.annotationStrokes) : undefined;
  const annotationImageSize = annotationStrokes ? parseComposerDraftAnnotationImageSize(raw.annotationImageSize) : undefined;
  const sourceDeviceId = readOptionalShortString(raw.sourceDeviceId, 160);
  return {
    id,
    name,
    mimeType,
    size,
    ext,
    category,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(stagedPath ? { stagedPath } : {}),
    ...(originalName ? { originalName } : {}),
    ...(cacheUrlShared ? { cacheUrlShared } : {}),
    ...(stagedPathShared ? { stagedPathShared } : {}),
    ...(annotationStrokes ? { annotationStrokes } : {}),
    ...(annotationImageSize ? { annotationImageSize } : {}),
    addedAt,
    ...(sourceDeviceId ? { sourceDeviceId } : {}),
  };
}

export function parseComposerDraftAttachmentInput(value: unknown): ComposerDraftAttachmentInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = readOptionalShortString(raw.id, 128);
  const name = readOptionalShortString(raw.name, 512);
  const mimeType = readOptionalShortString(raw.mimeType, 160) ?? 'application/octet-stream';
  const size = readFiniteNonNegativeInt(raw.size);
  const ext = typeof raw.ext === 'string' && raw.ext.length <= 32 ? raw.ext : '';
  const category = typeof raw.category === 'string' && ATTACHMENT_CATEGORIES.has(raw.category as ComposerDraftAttachmentCategory)
    ? (raw.category as ComposerDraftAttachmentCategory)
    : null;
  if (!id || !name || size === undefined || !category) return null;
  const mediaUrl = isValidComposerDraftBlobUrl(raw.mediaUrl) ? raw.mediaUrl : undefined;
  const stagedPath = readOptionalShortString(raw.stagedPath, 2048);
  const remoteRef = isValidComposerDraftRemoteRef(raw.remoteRef) ? raw.remoteRef : undefined;
  if (!mediaUrl && !stagedPath && !remoteRef) return null;
  const originalName = readOptionalShortString(raw.originalName, 512);
  const cacheUrlShared = raw.cacheUrlShared === true ? (true as const) : undefined;
  const stagedPathShared = raw.stagedPathShared === true ? (true as const) : undefined;
  const annotationStrokes = category === 'image' ? parseComposerDraftAnnotationStrokes(raw.annotationStrokes) : undefined;
  const annotationImageSize = annotationStrokes ? parseComposerDraftAnnotationImageSize(raw.annotationImageSize) : undefined;
  const addedAt = readFiniteNonNegativeInt(raw.addedAt);
  return {
    id,
    name,
    mimeType,
    size,
    ext,
    category,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(stagedPath ? { stagedPath } : {}),
    ...(remoteRef ? { remoteRef } : {}),
    ...(originalName ? { originalName } : {}),
    ...(cacheUrlShared ? { cacheUrlShared } : {}),
    ...(stagedPathShared ? { stagedPathShared } : {}),
    ...(annotationStrokes ? { annotationStrokes } : {}),
    ...(annotationImageSize ? { annotationImageSize } : {}),
    ...(addedAt !== undefined ? { addedAt } : {}),
  };
}

const BROWSER_COMMENT_KINDS = new Set<ComposerDraftBrowserCommentKind>([
  'element',
  'region',
  'text',
]);

const MAX_BROWSER_COMMENT_STYLE_CHANGES = 64;
const MAX_BROWSER_COMMENT_BASELINE_ENTRIES = 64;
export const COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PAGE_URL_LENGTH = 32_768;
export const COMPOSER_DRAFT_BROWSER_COMMENT_MAX_EDITABLE_TEXT_LENGTH = 32_768;
export const COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PROVENANCE_LENGTH = 8_192;
export const COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH = 32_768;
export const COMPOSER_DRAFT_BROWSER_COMMENT_MAX_SELECTOR_LENGTH = 4_096;
export const COMPOSER_DRAFT_BROWSER_COMMENT_MAX_ROLE_LENGTH = 128;

function readNullableString(value: unknown, maxLen: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > maxLen) return undefined;
  return value;
}

function readStringRecord(
  value: unknown,
  maxEntries: number,
  maxKeyLen: number,
  maxValueLen: number,
): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > maxEntries) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (k.length === 0 || k.length > maxKeyLen || typeof v !== 'string' || v.length > maxValueLen) {
      return null;
    }
    out[k] = v;
  }
  return out;
}

function parseBrowserCommentDesignBaseline(
  value: unknown,
): ComposerDraftBrowserCommentDesignBaseline | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const styles = readStringRecord(raw.styles, MAX_BROWSER_COMMENT_BASELINE_ENTRIES, 128, 2048);
  const provenance = readStringRecord(
    raw.provenance,
    MAX_BROWSER_COMMENT_BASELINE_ENTRIES,
    128,
    COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PROVENANCE_LENGTH,
  );
  const editableText = readNullableString(
    raw.editableText,
    COMPOSER_DRAFT_BROWSER_COMMENT_MAX_EDITABLE_TEXT_LENGTH,
  );
  if (!styles || !provenance || editableText === undefined) return undefined;
  return { styles, editableText, provenance };
}

function parseBrowserCommentTarget(value: unknown): ComposerDraftBrowserCommentTarget | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.kind !== 'string' || !BROWSER_COMMENT_KINDS.has(raw.kind as ComposerDraftBrowserCommentKind)) {
    return null;
  }
  if (!raw.point || typeof raw.point !== 'object' || Array.isArray(raw.point)) return null;
  const pointRaw = raw.point as { x?: unknown; y?: unknown };
  if (
    typeof pointRaw.x !== 'number' ||
    typeof pointRaw.y !== 'number' ||
    !Number.isFinite(pointRaw.x) ||
    !Number.isFinite(pointRaw.y)
  ) {
    return null;
  }
  if (!raw.viewport || typeof raw.viewport !== 'object' || Array.isArray(raw.viewport)) return null;
  const viewportRaw = raw.viewport as { width?: unknown; height?: unknown };
  if (
    typeof viewportRaw.width !== 'number' ||
    typeof viewportRaw.height !== 'number' ||
    !Number.isFinite(viewportRaw.width) ||
    !Number.isFinite(viewportRaw.height) ||
    viewportRaw.width < 0 ||
    viewportRaw.height < 0
  ) {
    return null;
  }
  let region: { x: number; y: number; width: number; height: number } | null;
  if (raw.region === null) {
    region = null;
  } else if (raw.region && typeof raw.region === 'object' && !Array.isArray(raw.region)) {
    const r = raw.region as { x?: unknown; y?: unknown; width?: unknown; height?: unknown };
    if (
      typeof r.x !== 'number' ||
      typeof r.y !== 'number' ||
      typeof r.width !== 'number' ||
      typeof r.height !== 'number' ||
      !Number.isFinite(r.x) ||
      !Number.isFinite(r.y) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height) ||
      r.width < 0 ||
      r.height < 0
    ) {
      return null;
    }
    region = { x: r.x, y: r.y, width: r.width, height: r.height };
  } else {
    return null;
  }
  if (typeof raw.immediate !== 'boolean') return null;
  const selectedText = readNullableString(raw.selectedText, 32_768);
  const targetTag = readNullableString(raw.targetTag, 128);
  const targetLabel = readNullableString(raw.targetLabel, 2048);
  const targetRole = readNullableString(raw.targetRole, 128);
  const targetSelector = readNullableString(raw.targetSelector, 4096);
  const targetPath = readNullableString(raw.targetPath, 4096);
  const nearbyText = readNullableString(raw.nearbyText, 4096);
  const themeVariant =
    raw.themeVariant === null
      ? null
      : raw.themeVariant === 'light' || raw.themeVariant === 'dark'
        ? raw.themeVariant
        : undefined;
  const designBaseline = parseBrowserCommentDesignBaseline(raw.designBaseline);
  const markerNumber = readFiniteNonNegativeInt(raw.markerNumber);
  if (
    selectedText === undefined ||
    targetTag === undefined ||
    targetLabel === undefined ||
    targetRole === undefined ||
    targetSelector === undefined ||
    targetPath === undefined ||
    nearbyText === undefined ||
    themeVariant === undefined ||
    designBaseline === undefined ||
    markerNumber === undefined ||
    markerNumber < 1
  ) {
    return null;
  }
  return {
    kind: raw.kind as ComposerDraftBrowserCommentKind,
    point: { x: pointRaw.x, y: pointRaw.y },
    viewport: { width: viewportRaw.width, height: viewportRaw.height },
    region,
    selectedText,
    immediate: raw.immediate,
    targetTag,
    targetLabel,
    targetRole,
    targetSelector,
    targetPath,
    nearbyText,
    themeVariant,
    designBaseline,
    markerNumber,
  };
}

function parseBrowserCommentScreenshot(value: unknown): ComposerDraftBrowserCommentScreenshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = readOptionalShortString(raw.id, 128);
  const name = readOptionalShortString(raw.name, 512);
  const mimeType = readOptionalShortString(raw.mimeType, 160) ?? 'image/png';
  const size = readFiniteNonNegativeInt(raw.size);
  const ext = typeof raw.ext === 'string' && raw.ext.length <= 32 ? raw.ext : '.png';
  const addedAt = readFiniteNonNegativeInt(raw.addedAt) ?? 0;
  if (!id || !name || size === undefined || raw.category !== 'image') return null;
  const mediaUrl = isValidComposerDraftBlobUrl(raw.mediaUrl) ? raw.mediaUrl : undefined;
  const originalName = readOptionalShortString(raw.originalName, 512);
  const cacheUrlShared = raw.cacheUrlShared === true ? (true as const) : undefined;
  return {
    id,
    name,
    mimeType,
    size,
    ext,
    category: 'image',
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(originalName ? { originalName } : {}),
    ...(cacheUrlShared ? { cacheUrlShared } : {}),
    addedAt,
  };
}

function parseBrowserCommentStyleChanges(
  value: unknown,
): ComposerDraftBrowserCommentStyleChange[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_BROWSER_COMMENT_STYLE_CHANGES) return null;
  const changes: ComposerDraftBrowserCommentStyleChange[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const raw = item as Record<string, unknown>;
    const property = readOptionalShortString(raw.property, 128);
    if (
      !property ||
      typeof raw.previousValue !== 'string' ||
      raw.previousValue.length > COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH ||
      typeof raw.value !== 'string' ||
      raw.value.length > COMPOSER_DRAFT_BROWSER_COMMENT_MAX_STYLE_VALUE_LENGTH
    ) {
      return null;
    }
    changes.push({ property, previousValue: raw.previousValue, value: raw.value });
  }
  return changes.length > 0 ? changes : undefined;
}

export function parseComposerDraftBrowserComment(value: unknown): ComposerDraftBrowserComment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = readOptionalShortString(raw.id, 128);
  const sourcePageId = readOptionalShortString(raw.sourcePageId, 128);
  const markerNumber = readFiniteNonNegativeInt(raw.markerNumber);
  const pageUrl =
    typeof raw.pageUrl === 'string' &&
    raw.pageUrl.length <= COMPOSER_DRAFT_BROWSER_COMMENT_MAX_PAGE_URL_LENGTH
      ? raw.pageUrl
      : null;
  const target = parseBrowserCommentTarget(raw.target);
  const comment = typeof raw.comment === 'string' ? raw.comment : null;
  const screenshot = parseBrowserCommentScreenshot(raw.screenshot);
  const styleChanges = parseBrowserCommentStyleChanges(raw.styleChanges);
  if (
    !id ||
    markerNumber === undefined ||
    markerNumber < 1 ||
    pageUrl === null ||
    !target ||
    comment === null ||
    !screenshot ||
    styleChanges === null
  ) {
    return null;
  }
  return {
    id,
    ...(sourcePageId ? { sourcePageId } : {}),
    markerNumber,
    pageUrl,
    target,
    comment,
    screenshot,
    ...(styleChanges ? { styleChanges } : {}),
  };
}

export function parseComposerDraftBrowserComments(
  value: unknown,
): ComposerDraftBrowserComment[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const comments: ComposerDraftBrowserComment[] = [];
  for (const item of value) {
    if (comments.length >= COMPOSER_DRAFT_MAX_BROWSER_COMMENTS) break;
    const parsed = parseComposerDraftBrowserComment(item);
    if (parsed) comments.push(parsed);
  }
  if (comments.length === 0) return undefined;
  try {
    if (utf16ByteLength(JSON.stringify(comments)) > COMPOSER_DRAFT_MAX_BROWSER_COMMENTS_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return comments;
}

export function parseComposerDraftRecord(value: unknown): ComposerDraftRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
  if (typeof raw.text !== 'string' || utf16ByteLength(raw.text) > COMPOSER_DRAFT_MAX_TEXT_BYTES) {
    return null;
  }
  const revision = readFiniteNonNegativeInt(raw.revision);
  const updatedAt = readFiniteNonNegativeInt(raw.updatedAt);
  if (revision === undefined || updatedAt === undefined) return null;
  const rawAttachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const attachments: ComposerDraftAttachment[] = [];
  for (const item of rawAttachments) {
    if (attachments.length >= COMPOSER_DRAFT_MAX_ATTACHMENTS) break;
    const parsed = parseComposerDraftAttachment(item);
    if (parsed) attachments.push(parsed);
  }
  const browserComments = parseComposerDraftBrowserComments(raw.browserComments);
  const richDoc = readRichDoc(raw.richDoc);
  const richDocText = typeof raw.richDocText === 'string' ? raw.richDocText : undefined;
  const sourceDeviceId = readOptionalShortString(raw.sourceDeviceId, 160);
  return {
    sessionKey: raw.sessionKey,
    text: raw.text,
    ...(richDoc ? { richDoc } : {}),
    ...(richDoc && richDocText !== undefined ? { richDocText } : {}),
    attachments,
    ...(browserComments ? { browserComments } : {}),
    revision,
    updatedAt,
    ...(sourceDeviceId ? { sourceDeviceId } : {}),
  };
}

export function parseComposerDraftMutation(value: unknown): ComposerDraftMutation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const op = raw.op;
  const sourceDeviceId = readOptionalShortString(raw.sourceDeviceId, 160);
  const baseRevision = readFiniteNonNegativeInt(raw.baseRevision);
  const updatedAt = readFiniteNonNegativeInt(raw.updatedAt);

  if (op === 'setText') {
    if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
    if (typeof raw.text !== 'string' || utf16ByteLength(raw.text) > COMPOSER_DRAFT_MAX_TEXT_BYTES) {
      return null;
    }
    const richDoc = readRichDoc(raw.richDoc);
    return {
      op,
      sessionKey: raw.sessionKey,
      text: raw.text,
      ...(richDoc !== undefined ? { richDoc } : {}),
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  if (op === 'addAttachment') {
    if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
    const attachment = parseComposerDraftAttachmentInput(raw.attachment);
    if (!attachment) return null;
    return {
      op,
      sessionKey: raw.sessionKey,
      attachment,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  if (op === 'removeAttachment') {
    if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
    const attachmentId = readOptionalShortString(raw.attachmentId, 128);
    if (!attachmentId) return null;
    return {
      op,
      sessionKey: raw.sessionKey,
      attachmentId,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  if (op === 'setBrowserComments') {
    if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
    if (!Array.isArray(raw.browserComments) || raw.browserComments.length > COMPOSER_DRAFT_MAX_BROWSER_COMMENTS) {
      return null;
    }
    const browserComments: ComposerDraftBrowserComment[] = [];
    for (const item of raw.browserComments) {
      const parsed = parseComposerDraftBrowserComment(item);
      if (!parsed) return null;
      browserComments.push(parsed);
    }
    try {
      if (utf16ByteLength(JSON.stringify(browserComments)) > COMPOSER_DRAFT_MAX_BROWSER_COMMENTS_BYTES) {
        return null;
      }
    } catch {
      return null;
    }
    return {
      op,
      sessionKey: raw.sessionKey,
      browserComments,
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  if (op === 'clear') {
    if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
    const reason = raw.reason === 'sent' || raw.reason === 'manual' || raw.reason === 'deleted'
      ? raw.reason
      : undefined;
    return {
      op,
      sessionKey: raw.sessionKey,
      ...(reason ? { reason } : {}),
      ...(baseRevision !== undefined ? { baseRevision } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  if (op === 'importLegacy') {
    if (!Array.isArray(raw.entries)) return null;
    const entries: ComposerDraftLegacyEntry[] = [];
    for (const item of raw.entries) {
      if (entries.length >= COMPOSER_DRAFT_MAX_ENTRIES) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (!isValidComposerDraftSessionKey(entry.sessionKey)) continue;
      if (typeof entry.text !== 'string' || utf16ByteLength(entry.text) > COMPOSER_DRAFT_MAX_TEXT_BYTES) {
        continue;
      }
      const entryUpdatedAt = readFiniteNonNegativeInt(entry.updatedAt);
      if (entryUpdatedAt === undefined) continue;
      const richDoc = readRichDoc(entry.richDoc);
      entries.push({
        sessionKey: entry.sessionKey,
        text: entry.text,
        ...(richDoc !== undefined ? { richDoc } : {}),
        updatedAt: entryUpdatedAt,
      });
    }
    return {
      op,
      entries,
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  return null;
}

export function parseComposerDraftGetResult(value: unknown): ComposerDraftGetResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
  const revision = readFiniteNonNegativeInt(raw.revision);
  if (revision === undefined) return null;
  const draft = raw.draft === null || raw.draft === undefined
    ? null
    : parseComposerDraftRecord(raw.draft);
  if (raw.draft !== null && raw.draft !== undefined && !draft) return null;
  const clearedAt = readFiniteNonNegativeInt(raw.clearedAt);
  return {
    sessionKey: raw.sessionKey,
    draft,
    revision,
    ...(clearedAt !== undefined ? { clearedAt } : {}),
  };
}

export function parseComposerDraftChangedEvent(value: unknown): ComposerDraftChangedEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isValidComposerDraftSessionKey(raw.sessionKey)) return null;
  const op = raw.op;
  if (op !== 'setText' && op !== 'addAttachment' && op !== 'removeAttachment' && op !== 'clear') {
    return null;
  }
  const revision = readFiniteNonNegativeInt(raw.revision);
  const updatedAt = readFiniteNonNegativeInt(raw.updatedAt);
  if (revision === undefined || updatedAt === undefined) return null;
  const draft = raw.draft === null || raw.draft === undefined
    ? null
    : parseComposerDraftRecord(raw.draft);
  if (raw.draft !== null && raw.draft !== undefined && !draft) return null;
  const clearedAt = readFiniteNonNegativeInt(raw.clearedAt);
  const sourceDeviceId = readOptionalShortString(raw.sourceDeviceId, 160);
  return {
    sessionKey: raw.sessionKey,
    op,
    draft,
    revision,
    updatedAt,
    ...(clearedAt !== undefined ? { clearedAt } : {}),
    ...(sourceDeviceId ? { sourceDeviceId } : {}),
  };
}

export function parseComposerDraftMutateResult(value: unknown): ComposerDraftMutateResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.applied !== 'boolean') return null;
  const revision = readFiniteNonNegativeInt(raw.revision);
  if (revision === undefined) return null;
  const draft = raw.draft === null || raw.draft === undefined
    ? null
    : parseComposerDraftRecord(raw.draft);
  if (raw.draft !== null && raw.draft !== undefined && !draft) return null;
  const clearedAt = readFiniteNonNegativeInt(raw.clearedAt);
  const attachment = raw.attachment ? parseComposerDraftAttachment(raw.attachment) ?? undefined : undefined;
  return {
    applied: raw.applied,
    draft,
    revision,
    ...(clearedAt !== undefined ? { clearedAt } : {}),
    ...(attachment ? { attachment } : {}),
  };
}

export function projectComposerDraftRecordForRemote(
  record: ComposerDraftRecord | null,
): ComposerDraftRecord | null {
  if (!record || typeof record !== 'object') return null;
  const hasText = typeof record.text === 'string' && record.text.trim().length > 0;
  const hasAttachments = Array.isArray(record.attachments) && record.attachments.length > 0;
  if (!hasText && !hasAttachments) return null;
  if (!('browserComments' in record)) return record;
  const { browserComments: _omitted, ...shared } = record;
  return shared;
}

export function projectComposerDraftGetResultForRemote(
  result: ComposerDraftGetResult,
): ComposerDraftGetResult {
  const draft = projectComposerDraftRecordForRemote(result.draft);
  return draft === result.draft ? result : { ...result, draft };
}

export function projectComposerDraftListResultForRemote(
  result: ComposerDraftListResult,
): ComposerDraftListResult {
  let changed = false;
  const drafts: ComposerDraftRecord[] = [];
  for (const record of result.drafts) {
    const projected = projectComposerDraftRecordForRemote(record);
    if (projected !== record) changed = true;
    if (projected) drafts.push(projected);
  }
  return changed ? { ...result, drafts } : result;
}

export function projectComposerDraftMutateResultForRemote(
  result: ComposerDraftMutateResult,
): ComposerDraftMutateResult {
  const draft = projectComposerDraftRecordForRemote(result.draft);
  return draft === result.draft ? result : { ...result, draft };
}

export function projectComposerDraftChangedEventForRemote(
  event: ComposerDraftChangedEvent,
): ComposerDraftChangedEvent {
  const draft = projectComposerDraftRecordForRemote(event.draft);
  return draft === event.draft ? event : { ...event, draft };
}

export const COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS = 15 * 60_000;
const COMPOSER_DRAFT_UNSUPPORTED_PEER_MAX_ENTRIES = 256;

export interface ComposerDraftUnsupportedPeers {
  has(deviceId: string, peerEpoch?: number): boolean;
  add(deviceId: string, peerEpoch?: number): void;
  delete(deviceId: string): void;
  clear(): void;
}

export function createComposerDraftUnsupportedPeers(
  now: () => number = () => Date.now(),
): ComposerDraftUnsupportedPeers {
  const verdicts = new Map<string, { recordedAt: number; peerEpoch: number }>();
  return {
    has(deviceId, peerEpoch = 0) {
      const verdict = verdicts.get(deviceId);
      if (!verdict) return false;
      const age = now() - verdict.recordedAt;
      if (age >= 0 && age < COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS && verdict.peerEpoch === peerEpoch) {
        return true;
      }
      verdicts.delete(deviceId);
      return false;
    },
    add(deviceId, peerEpoch = 0) {
      verdicts.delete(deviceId);
      if (verdicts.size >= COMPOSER_DRAFT_UNSUPPORTED_PEER_MAX_ENTRIES) {
        const oldest = verdicts.keys().next().value;
        if (oldest !== undefined) verdicts.delete(oldest);
      }
      verdicts.set(deviceId, { recordedAt: now(), peerEpoch });
    },
    delete(deviceId) {
      verdicts.delete(deviceId);
    },
    clear() {
      verdicts.clear();
    },
  };
}
