import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = { audience: ['local'], contractVersion: 1, sender: 'trusted-app-renderer', nativeOnly: true } as const;

const text = { type: 'string' } as const;
const optionalText = { ...text, optional: true };
const nullableText = { ...text, nullable: true } as const;
const optionalBool = { type: 'boolean', optional: true } as const;
const number = { type: 'number' } as const;
const annotationPoint = { type: 'object', properties: { x: number, y: number } } as const;
const annotationMark = { type: 'object', properties: {
  points: { type: 'array', items: annotationPoint },
  kind: { ...text, optional: true, enum: ['pen', 'rect', 'ellipse', 'polygon', 'line', 'arrow', 'step', 'text', 'crop'] },
  ink: { ...text, optional: true, enum: ['red', 'yellow', 'green', 'blue', 'black', 'white'] },
  size: { ...number, optional: true, integer: true },
  filled: optionalBool,
  text: optionalText,
  step: { ...number, optional: true, integer: true },
  fitted: optionalBool,
} } as const;
const attachment = { type: 'object', properties: {
  id: text, name: text, mimeType: text, size: number, ext: text,
  category: { ...text, enum: ['image', 'pdf', 'audio', 'video', 'text', 'file'] },
  mediaUrl: optionalText, stagedPath: optionalText, originalName: optionalText,
  cacheUrlShared: optionalBool, stagedPathShared: optionalBool,
  annotationStrokes: { type: 'array', optional: true, items: annotationMark },
  annotationImageSize: { type: 'object', optional: true, properties: { width: number, height: number } },
  addedAt: number, sourceDeviceId: optionalText,
} } as const;
const browserCommentViewport = { type: 'object', properties: { width: number, height: number } } as const;
const browserCommentRegion = { type: 'object', nullable: true, properties: { x: number, y: number, width: number, height: number } } as const;
const browserCommentDesignBaseline = { type: 'object', nullable: true, properties: {
  styles: { type: 'record', values: text },
  editableText: nullableText,
  provenance: { type: 'record', values: text },
} } as const;
const browserCommentTarget = { type: 'object', properties: {
  kind: { ...text, enum: ['element', 'region', 'text'] },
  point: annotationPoint,
  viewport: browserCommentViewport,
  region: browserCommentRegion,
  selectedText: nullableText,
  immediate: { type: 'boolean' },
  targetTag: nullableText,
  targetLabel: nullableText,
  targetRole: nullableText,
  targetSelector: nullableText,
  targetPath: nullableText,
  nearbyText: nullableText,
  themeVariant: { ...text, nullable: true, enum: ['light', 'dark'] },
  designBaseline: browserCommentDesignBaseline,
  markerNumber: { ...number, integer: true },
} } as const;
const browserCommentScreenshot = { type: 'object', properties: {
  id: text, name: text, mimeType: text, size: number, ext: text,
  category: { ...text, enum: ['image'] },
  mediaUrl: optionalText, originalName: optionalText,
  cacheUrlShared: optionalBool, addedAt: number,
} } as const;
const browserCommentStyleChange = { type: 'object', properties: {
  property: text, previousValue: text, value: text,
} } as const;
const browserComment = { type: 'object', properties: {
  id: text, markerNumber: { ...number, integer: true }, pageUrl: text,
  target: browserCommentTarget, comment: text, screenshot: browserCommentScreenshot,
  styleChanges: { type: 'array', optional: true, items: browserCommentStyleChange },
} } as const;
const draft = { type: 'object', properties: {
  sessionKey: text, text, richDoc: { type: 'record', values: { type: 'json' }, nullable: true, optional: true },
  richDocText: optionalText, attachments: { type: 'array', items: attachment },
  browserComments: { type: 'array', optional: true, items: browserComment },
  revision: number, updatedAt: number, sourceDeviceId: optionalText,
} } as const;
const listResult: HostIpcSchema = { type: 'object', properties: {
  drafts: { type: 'array', items: draft }, revision: number, clearedBySessionKey: { type: 'record', values: number, optional: true },
  localClearRequestedAtBySessionKey: { type: 'record', values: number, optional: true },
} };
const mutationResult: HostIpcSchema = { type: 'object', properties: {
  applied: { type: 'boolean' }, draft: { ...draft, nullable: true }, revision: number,
  clearedAt: { ...number, optional: true }, attachment: { ...attachment, optional: true },
} };

export const COMPOSER_DRAFTS_IPC = [
  { ...local, channel: 'maker:composer-draft:list', result: listResult, access: 'read', params: [] },
  { ...local, channel: 'maker:composer-draft:mutate', result: mutationResult, access: 'write', params: [{ type: 'json' }] },
] as const satisfies readonly HostIpcEntry[];
