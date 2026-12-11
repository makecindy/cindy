import { z } from 'zod';
import type { GhostComposerState } from '@cindy/plugin-protocol';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { pluginComposerAttachmentMimeType, pluginComposerAttachmentName, pluginComposerProviderId } from '../../shared/pluginComposerState.js';

export interface ComposerSnapshotDelivery {
  interested(owner: DataOwnerPushStamp): boolean;
  publish(snapshot: GhostComposerState, owner: DataOwnerPushStamp, stillCurrent: () => boolean): void;
}

interface ComposerSnapshotSender {
  isDestroyed(): boolean;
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
    providerId: z.string().nullish().transform(pluginComposerProviderId),
    effort: z.string().nullable(),
    fastMode: z.union([z.boolean(), z.literal('ultrafast')]),
    permissionMode: z.string().min(1),
  }),
  contextTokens: nonnegativeInteger,
});

export function createComposerSnapshotReceiver(
  delivery: ComposerSnapshotDelivery | undefined,
  assertSession: (sessionId: string) => Promise<{ session: { remoteHostId?: string | null; source?: string | null } }>,
) {
  type Scope = { sessionId: string; owner: DataOwnerPushStamp };
  const pending = new WeakMap<ComposerSnapshotSender, Map<string, Scope>>();
  return async (sender: ComposerSnapshotSender | undefined, sessionId: unknown, raw: unknown): Promise<void> => {
    if (!sender || !delivery || typeof sessionId !== 'string') throw new Error('MCP_APP_INVALID_REQUEST');
    const parsed = packetSchema.safeParse(raw);
    if (!parsed.success || !sessionId || sessionId.length > 128) throw new Error('MCP_APP_INVALID_REQUEST');
    const { subscriptionId, ownerStamp, snapshot } = parsed.data;
    const subscriptions = pending.get(sender);
    if (snapshot === null) {
      const previous = subscriptions?.get(subscriptionId);
      if (subscriptions && previous?.sessionId === sessionId
          && previous.owner.dataOwnerId === ownerStamp.dataOwnerId && previous.owner.ownerGeneration === ownerStamp.ownerGeneration) {
        subscriptions.delete(subscriptionId);
      }
      return;
    }
    if (!delivery.interested(ownerStamp) || sender.isDestroyed()) return;
    const data = snapshotSchema.safeParse(snapshot);
    if (!data.success) throw new Error('MCP_APP_INVALID_REQUEST');
    const active = subscriptions ?? new Map<string, Scope>();
    if (!subscriptions) pending.set(sender, active);
    const scope = { sessionId, owner: ownerStamp };
    active.set(subscriptionId, scope);
    const stillCurrent = () => active.get(subscriptionId) === scope && !sender.isDestroyed() && delivery.interested(ownerStamp);
    const { session } = await assertSession(sessionId);
    if (!stillCurrent() || session.remoteHostId || session.source === 'review') return;
    delivery.publish({ sessionId, ...data.data }, ownerStamp, stillCurrent);
  };
}
