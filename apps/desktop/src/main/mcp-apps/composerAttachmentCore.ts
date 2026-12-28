import { randomUUID } from 'node:crypto';
import type { McpAppComposerAttachment } from '../../shared/mcpApps.js';
import { validateComposerAttachment, type McpAppsHostDeps } from './host.js';

interface AttachmentOwner { readonly userId?: string | null }

export interface ComposerAttachmentPorts<Owner extends AttachmentOwner> {
  session(sessionId: string): Promise<{ owner: Owner; session: { remoteHostId?: string | null } }> | undefined;
  stage(ownerId: string, name: string, bytes: Uint8Array): Promise<string>;
  ingestImage(owner: Owner, bytes: Uint8Array, mimeType: string): Promise<{ url: string }>;
  cleanup(ownerId: string, file: string): Promise<void>;
  deliver(caller: string, payload: McpAppComposerAttachment): void | Promise<void>;
}

export function createComposerAttachmentSender<Owner extends AttachmentOwner>(
  ports: ComposerAttachmentPorts<Owner>,
): NonNullable<McpAppsHostDeps['sendComposerAttachment']> {
  return async ({ caller, sessionId, viewId, resourceKey, name, mimeType, size, bytes, assertCurrent }) => {
    const scope = await ports.session(sessionId);
    const ownerId = scope?.owner.userId;
    if (!scope || !ownerId || scope.session.remoteHostId) throw new Error('MCP_APP_OWNER_ONLY');
    if (size !== bytes.byteLength || size < 1 || size > 64 * 1024 * 1024) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE');
    const { category, mimeType: normalizedMimeType } = validateComposerAttachment(bytes, mimeType);
    const ext = category === 'image' ? `.${normalizedMimeType === 'image/jpeg' ? 'jpg' : normalizedMimeType.slice('image/'.length)}`
      : category === 'pdf' ? '.pdf' : (() => {
        const base = name.split(/[\\/]/).pop() ?? name;
        const dot = base.lastIndexOf('.');
        return dot > 0 ? base.slice(dot).toLowerCase() : '.txt';
      })();
    await assertCurrent();
    const stagedPath = await ports.stage(ownerId, name, bytes);
    try {
      await assertCurrent();
      let imageUrl: string | undefined;
      if (category === 'image') {
        try { imageUrl = (await ports.ingestImage(scope.owner, bytes, normalizedMimeType)).url; } catch { }
        await assertCurrent();
      }
      await ports.deliver(caller, {
        sessionId, viewId,
        attachment: { id: randomUUID(), mcpAppResourceKey: resourceKey, name, path: stagedPath, ext, size, category, mimeType: normalizedMimeType,
          ...(imageUrl ? { url: imageUrl, originalName: name } : {}) },
      });
    } catch (error) {
      if ((error as Error | undefined)?.message !== 'MCP_APP_ACTION_TIMEOUT') await ports.cleanup(ownerId, stagedPath);
      throw error;
    }
  };
}
