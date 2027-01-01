import { isCanonicalBase64 } from '@cindy/maker-shared';

export interface PluginMessageAttachment {
  base64: string;
  name?: string;
}
export const PLUGIN_ATTACHMENT_KINDS = ['image', 'video', 'audio', 'file'] as const;
export const PLUGIN_ATTACHMENT_MAX_ITEM_BYTES = 30 * 1024 * 1024;
export const PLUGIN_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
export const PLUGIN_ATTACHMENT_MAX_COUNT = 10;
export const PLUGIN_CONTEXT_ATTACHMENT_MAX_COUNT = 10;

export function pluginAttachmentDecodedBytes(base64: string): number {
  return base64.length / 4 * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
}
export type PluginAttachmentRejectionReason =
  | 'NOT_ARRAY' | 'TOO_MANY' | 'ITEM_NOT_OBJECT' | 'UNKNOWN_FIELD'
  | 'BASE64_MISSING' | 'BASE64_NOT_CANONICAL' | 'ITEM_TOO_LARGE'
  | 'NAME_INVALID' | 'TOTAL_TOO_LARGE';
export interface PluginAttachmentSetFailure {
  list: 'attachments' | 'contextAttachments';
  reason: PluginAttachmentRejectionReason;
}
function itemFailure(item: unknown): PluginAttachmentRejectionReason | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'ITEM_NOT_OBJECT';
  const value = item as Record<string, unknown>;
  if (Object.keys(value).some(key => !['base64', 'name'].includes(key))) return 'UNKNOWN_FIELD';
  if (typeof value.base64 !== 'string' || value.base64.length === 0) return 'BASE64_MISSING';
  if (value.base64.length > Math.ceil(PLUGIN_ATTACHMENT_MAX_ITEM_BYTES / 3) * 4) return 'ITEM_TOO_LARGE';
  if (!isCanonicalBase64(value.base64)) return 'BASE64_NOT_CANONICAL';
  if (pluginAttachmentDecodedBytes(value.base64) > PLUGIN_ATTACHMENT_MAX_ITEM_BYTES) return 'ITEM_TOO_LARGE';
  if (value.name !== undefined && !(typeof value.name === 'string' && !!value.name.trim()
    && value.name.length <= 200 && !value.name.includes('/') && !value.name.includes('\\')
    && !Array.from(value.name).some(char => char.charCodeAt(0) < 32))) return 'NAME_INVALID';
  return null;
}
function validItem(item: unknown): item is PluginMessageAttachment {
  return itemFailure(item) === null;
}
function listFailure(value: unknown, maxCount: number): PluginAttachmentRejectionReason | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return 'NOT_ARRAY';
  if (value.length > maxCount) return 'TOO_MANY';
  for (const item of value) {
    const reason = itemFailure(item);
    if (reason) return reason;
  }
  return null;
}
function validList(value: unknown, maxCount: number): value is PluginMessageAttachment[] | undefined {
  return listFailure(value, maxCount) === null;
}
export function pluginAttachmentBytes(...lists: Array<PluginMessageAttachment[] | undefined>): number {
  return lists.reduce((total, list) =>
    total + (list ?? []).reduce((sum, item) => sum + pluginAttachmentDecodedBytes(item.base64), 0), 0);
}
export function validPluginMessageAttachments(value: unknown): value is PluginMessageAttachment[] | undefined {
  return validList(value, PLUGIN_ATTACHMENT_MAX_COUNT) && pluginAttachmentBytes(value) <= PLUGIN_ATTACHMENT_MAX_BYTES;
}
export function pluginMessageAttachmentSetFailure(attachments: unknown, contextAttachments: unknown): PluginAttachmentSetFailure | null {
  const attachmentsFailure = listFailure(attachments, PLUGIN_ATTACHMENT_MAX_COUNT);
  if (attachmentsFailure) return { list: 'attachments', reason: attachmentsFailure };
  const contextFailure = listFailure(contextAttachments, PLUGIN_CONTEXT_ATTACHMENT_MAX_COUNT);
  if (contextFailure) return { list: 'contextAttachments', reason: contextFailure };
  return pluginAttachmentBytes(attachments as PluginMessageAttachment[] | undefined,
    contextAttachments as PluginMessageAttachment[] | undefined) <= PLUGIN_ATTACHMENT_MAX_BYTES
    ? null : { list: 'attachments', reason: 'TOTAL_TOO_LARGE' };
}
export function validPluginMessageAttachmentSet(attachments: unknown, contextAttachments: unknown): boolean {
  return pluginMessageAttachmentSetFailure(attachments, contextAttachments) === null;
}
