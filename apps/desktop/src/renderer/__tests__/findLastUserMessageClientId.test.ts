import { describe, expect, it } from 'vitest';
import { findLastUserMessageClientId } from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

const mk = (clientId: string, role: ChatMessage['role']): ChatMessage =>
  ({ clientId, role, content: clientId, isStreaming: false }) as ChatMessage;

describe('findLastUserMessageClientId', () => {
  it('空列表 → null', () => {
    expect(findLastUserMessageClientId([])).toBeNull();
  });

  it('没有 user 消息 → null', () => {
    expect(
      findLastUserMessageClientId([mk('a1', 'assistant'), mk('t1', 'thinking')]),
    ).toBeNull();
  });

  it('典型对话:取最后一条 user,而不是第一条', () => {
    const messages = [
      mk('u1', 'user'),
      mk('a1', 'assistant'),
      mk('u2', 'user'),
      mk('a2', 'assistant'),
    ];
    expect(findLastUserMessageClientId(messages)).toBe('u2');
  });

  it('尾部跟着 assistant / tool / thinking 消息时仍定位到 user', () => {
    const messages = [
      mk('u1', 'user'),
      mk('a1', 'assistant'),
      mk('u2', 'user'),
      mk('t1', 'tool_use'),
      mk('r1', 'tool_result'),
      mk('th1', 'thinking'),
      mk('a2', 'assistant'),
    ];
    expect(findLastUserMessageClientId(messages)).toBe('u2');
  });

  it('user 是最后一条(steer / 刚发送还没回复)→ 取它自己', () => {
    const messages = [mk('u1', 'user'), mk('a1', 'assistant'), mk('u2', 'user')];
    expect(findLastUserMessageClientId(messages)).toBe('u2');
  });

  it('尾部是 isSyntheticTrigger 合成行 → 跳过,取真实最后一条 user(review P2)', () => {
    const synthetic = { ...mk('syn1', 'user'), isSyntheticTrigger: true };
    const messages = [mk('u1', 'user'), mk('a1', 'assistant'), synthetic];
    expect(findLastUserMessageClientId(messages)).toBe('u1');
  });

  it('全是合成行 → null', () => {
    const messages = [{ ...mk('syn1', 'user'), isSyntheticTrigger: true }];
    expect(findLastUserMessageClientId(messages)).toBeNull();
  });
});
