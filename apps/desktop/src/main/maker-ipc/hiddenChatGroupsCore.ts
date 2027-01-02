import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { createConversationListState, HiddenChatGroupsAction } from '@cindy/maker-shared/chatConversationList';
import { chatId, type ChatRequest } from './chatServerGroupCore.js';

export const hiddenChatGroupsAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('list') }).strict(),
  z.object({ type: z.literal('restore'), id: chatId, revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict(),
]);

export async function runHiddenChatGroups(action: HiddenChatGroupsAction, list: ReturnType<typeof createConversationListState>,
  request: ChatRequest, supportsRemoval: boolean, changed: (id: string) => void) {
  if (!supportsRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
  if (action.type === 'list') {
    await list.sync(request);
    return { groups: await list.listHiddenGroups(request) };
  }
  await list.restoreHiddenGroup(request, action.id, action.revision, randomUUID());
  changed(action.id);
  return { groups: [] };
}
