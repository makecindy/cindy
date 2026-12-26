import { describe, expect, it, vi } from 'vitest';
import { applyManualMentionQaStages, personalMentionQaVisualFixture, subscribeMentionQaChanges } from './groupMaskVisualFixture';
import type { BotGroupRemoteChatData, ChatMaskMention } from '@cindy/maker-shared/botGroupChat';

const roomId = 'qa-mention-manual-room';
const singleId = 'qa-mention-manual-single';
const group = (id: string) => (personalMentionQaVisualFixture('maker:remote-resources:get', { ref: { id } }) as {
  blocks: { data: BotGroupRemoteChatData }[];
}).blocks[0].data;
const mentions = (id: string, readIds?: string[]) => (personalMentionQaVisualFixture('maker:remote-resources:invoke', {
  resourceRef: { id }, actionId: 'mask-mentions', input: { readIds },
}) as { result: { mentions: ChatMaskMention[] } }).result.mentions.map(entry => entry.messageId);

describe('manually controlled mention QA fixture', () => {
  it('delivers only the requested separated two messages and clears only explicit IDs', () => {
    vi.useFakeTimers();
    const changes = vi.fn();
    const unsubscribe = subscribeMentionQaChanges(changes);
    try {
      applyManualMentionQaStages({ room: 0, single: 0 });
      expect(group(roomId).messages).toHaveLength(2);
      expect(group(singleId).messages).toHaveLength(0);
      applyManualMentionQaStages({ room: 1, single: 0 });
      expect(mentions(roomId)).toEqual(['qa-first-at']);
      expect(mentions(singleId)).toEqual([]);
      applyManualMentionQaStages({ room: 2, single: 0 });
      expect(group(roomId).messages).toHaveLength(62);
      expect(mentions(roomId)).toEqual(['qa-second-at', 'qa-first-at']);
      expect(changes).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(120_000);
      applyManualMentionQaStages({ room: 3, single: 0 });
      expect(mentions(roomId)).toEqual(['qa-second-at', 'qa-first-at']);
      expect(mentions(roomId, ['qa-first-at'])).toEqual(['qa-second-at']);
      expect(mentions(roomId, ['qa-second-at'])).toEqual([]);
      applyManualMentionQaStages({ room: 2, single: 1 });
      expect(group(singleId).messages.map(message => message.id)).toEqual(['qa-single-at']);
      expect(mentions(singleId)).toEqual(['qa-single-at']);
      expect(mentions(roomId)).toEqual([]);
      applyManualMentionQaStages({ room: 0, single: 0 });
      applyManualMentionQaStages({ room: 2, single: 1 });
      expect(mentions(roomId)).toEqual(['qa-second-at', 'qa-first-at']);
      expect(mentions(singleId)).toEqual(['qa-single-at']);
    } finally {
      unsubscribe();
      vi.useRealTimers();
      applyManualMentionQaStages({ room: 0, single: 0 });
    }
  });
});
