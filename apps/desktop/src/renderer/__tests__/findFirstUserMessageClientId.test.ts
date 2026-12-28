import { describe, expect, it } from 'vitest';
import { findFirstUserMessageClientId } from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

const mk = (clientId: string, role: ChatMessage['role']): ChatMessage =>
  ({ clientId, role, content: clientId, isStreaming: false }) as ChatMessage;

describe('findFirstUserMessageClientId', () => {
  it('仅云端回溯不改变首条本地提问，已落库的导入消息仍计入', () => {
    const cloud = { ...mk('cloud-history:m', 'user'), id: 'cloud:m' };
    const local = mk('u1', 'user');
    expect(findFirstUserMessageClientId([cloud, local], false)).toBe('u1');
    expect(findFirstUserMessageClientId([{ ...cloud, id: 'db-row' }, local], false)).toBe(cloud.clientId);
  });

  it('全量已加载(无更早分页)→ 取切片首条 user', () => {
    const messages = [mk('u1', 'user'), mk('a1', 'assistant'), mk('u2', 'user')];
    expect(findFirstUserMessageClientId(messages, false)).toBe('u1');
  });

  it('还有老页未加载 → 返回 null,不把切片首条误判为对话首条(回归场景)', () => {
    const messages = [mk('t1', 'tool_use'), mk('a1', 'assistant'), mk('u9', 'user')];
    expect(findFirstUserMessageClientId(messages, true)).toBeNull();
  });

  it('全量已加载且首条前只有非 user 行 → 仍取第一条 user', () => {
    const messages = [mk('a0', 'assistant'), mk('u1', 'user'), mk('a1', 'assistant')];
    expect(findFirstUserMessageClientId(messages, false)).toBe('u1');
  });

  it('空列表 / 无 user 消息 → null', () => {
    expect(findFirstUserMessageClientId([], false)).toBeNull();
    expect(findFirstUserMessageClientId([mk('a1', 'assistant')], false)).toBeNull();
  });
});
