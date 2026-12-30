import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = { audience: ['local'], contractVersion: 1, sender: 'trusted-app-renderer', nativeOnly: true } as const;

const text = { type: 'string' } as const;
const optionalText = { ...text, optional: true };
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
const draft = { type: 'object', properties: {
  sessionKey: text, text, richDoc: { type: 'record', values: { type: 'json' }, nullable: true, optional: true },
  richDocText: optionalText, attachments: { type: 'array', items: attachment }, revision: number,
  updatedAt: number, sourceDeviceId: optionalText,
} } as const;
const listResult: HostIpcSchema = { type: 'object', properties: {
  drafts: { type: 'array', items: draft }, revision: number, clearedBySessionKey: { type: 'record', values: number, optional: true },
} };
const mutationResult: HostIpcSchema = { type: 'object', properties: {
  applied: { type: 'boolean' }, draft: { ...draft, nullable: true }, revision: number,
  clearedAt: { ...number, optional: true }, attachment: { ...attachment, optional: true },
} };

export const COMPOSER_DRAFTS_IPC = [
  { ...local, channel: 'maker:composer-draft:list', result: listResult, access: 'read', params: [] },
  { ...local, channel: 'maker:composer-draft:mutate', result: mutationResult, access: 'write', params: [{ type: 'json' }] },
] as const satisfies readonly HostIpcEntry[];
