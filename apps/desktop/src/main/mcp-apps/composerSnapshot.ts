import type { WebContents } from 'electron';
import { z } from 'zod';
import type { GhostComposerState } from '@cindy/plugin-protocol';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { pluginComposerAttachmentMimeType, pluginComposerAttachmentName } from '../../shared/pluginComposerState.js';

export interface ComposerSnapshotDelivery {
  interested(owner: DataOwnerPushStamp): boolean;
  publish(snapshot: GhostComposerState, owner: DataOwnerPushStamp, stillCurrent: () => boolean): void;
}

const nonnegativeInteger = z.number().int().nonnegative();
const packetSchema = z.object({
  subscriptionId: z.uuid(),
  ownerStamp: z.custom<DataOwnerPushStamp>(isDataOwnerPushStamp),
  snapshot: z.unknown(),
});
const snapshotSchema = z.object({
  draftText: z.string(),
  draftRevision: nonnegativeInteger,
  attachments: z.array(z.object({
    kind: z.enum(['image', 'pdf', 'text', 'office', 'file']),
    name: z.string().optional().transform(pluginComposerAttachmentName),
    mimeType: z.string().optional().transform(pluginComposerAttachmentMimeType),
    sizeBytes: nonnegativeInteger.optional(),
  })),
  runtimeConfig: z.object({
    agentKind: z.string().min(1),
    model: z.string(),
    effort: z.string().nullable(),
    fastMode: z.union([z.boolean(), z.literal('ultrafast')]),
    permissionMode: z.string().min(1),
  }),
  contextTokens: nonnegativeInteger,
});

export function createComposerSnapshotReceiver(
  delivery: ComposerSnapshotDelivery,
  assertSession: (sessionId: string) => Promise<{ session: { remoteHostId?: string | null; source?: string | null } }>,
) {
  const pending = new WeakMap<WebContents, { subscriptionId: string; sessionId: string; owner: DataOwnerPushStamp }>();
  return async (sender: WebContents, sessionId: string, raw: unknown): Promise<void> => {
    const parsed = packetSchema.safeParse(raw);
    if (!parsed.success || !sessionId || sessionId.length > 128) throw new Error('MCP_APP_INVALID_REQUEST');
    const { subscriptionId, ownerStamp, snapshot } = parsed.data;
    if (snapshot === null) {
      const previous = pending.get(sender);
      if (previous?.subscriptionId === subscriptionId && previous.sessionId === sessionId
          && previous.owner.dataOwnerId === ownerStamp.dataOwnerId && previous.owner.ownerGeneration === ownerStamp.ownerGeneration) {
        pending.delete(sender);
      }
      return;
    }
    if (!delivery.interested(ownerStamp) || sender.isDestroyed()) return;
    const data = snapshotSchema.safeParse(snapshot);
    if (!data.success) throw new Error('MCP_APP_INVALID_REQUEST');
    const scope = { subscriptionId, sessionId, owner: ownerStamp };
    pending.set(sender, scope);
    const stillCurrent = () => pending.get(sender) === scope && !sender.isDestroyed() && delivery.interested(ownerStamp);
    const { session } = await assertSession(sessionId);
    if (!stillCurrent() || session.remoteHostId || session.source === 'review') return;
    delivery.publish({ sessionId, ...data.data }, ownerStamp, stillCurrent);
  };
}
