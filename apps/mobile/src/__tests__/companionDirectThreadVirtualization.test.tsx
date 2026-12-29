// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotDirectMessageItem } from '@cindy/maker-shared/botDirectMessage';

const h = vi.hoisted(() => ({ listProps: null as Record<string, unknown> | null }));

vi.mock('@legendapp/list/react-native', () => ({
  LegendList: (props: Record<string, unknown>) => {
    h.listProps = props;
    return null;
  },
}));

import { CompanionDirectMessageList } from '@/session/CompanionDirectMessageList';

function message(id: string): BotDirectMessageItem {
  return {
    id,
    sequence: Number(id.slice(1)) + 1,
    senderBotId: 'bot-a',
    senderBotName: 'A',
    recipientBotId: 'bot-b',
    recipientBotName: 'B',
    content: 'reply',
    createdAt: 0,
  };
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('companion direct thread rendering', () => {
  let root: Root;

  beforeEach(() => {
    h.listProps = null;
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('keeps a long history in a virtualized list during streaming updates', async () => {
    const messages = Array.from({ length: 50_000 }, (_, index) => message('m' + index));
    await act(async () => root.render(createElement(CompanionDirectMessageList, {
      messages,
      renderMessage: () => null,
      contentContainerStyle: { gap: 24 },
      testID: 'companion.directThread',
    })));

    expect(h.listProps?.data).toBe(messages);
    expect(h.listProps?.contentContainerStyle).toEqual([{ gap: 24 }, { gap: 0 }]);
    const keyExtractor = h.listProps?.keyExtractor as ((item: BotDirectMessageItem) => string) | undefined;
    expect(keyExtractor?.(messages[123]!)).toBe('m123');
    expect(h.listProps?.estimatedItemSize).toBe(96);
    expect(h.listProps?.drawDistance).toBe(360);
    expect(h.listProps?.recycleItems).toBe(false);

    const streamingMessages = [...messages];
    streamingMessages[streamingMessages.length - 1] = { ...streamingMessages[streamingMessages.length - 1]!, content: 'reply grows' };
    await act(async () => root.render(createElement(CompanionDirectMessageList, {
      messages: streamingMessages,
      renderMessage: () => null,
      contentContainerStyle: { gap: 24 },
      testID: 'companion.directThread',
    })));
    expect(h.listProps?.data).toBe(streamingMessages);
  });
});
