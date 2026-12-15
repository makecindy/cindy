import { describe, expect, it } from 'vitest';
import { buildRenderItems } from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

const user = (clientId: string, content = '继续跟进 PR'): ChatMessage => ({
  clientId,
  role: 'user',
  content,
  isStreaming: false,
});

const assistant = (clientId: string, content = '我先核对最新 CI。'): ChatMessage => ({
  clientId,
  role: 'assistant',
  content,
  isStreaming: false,
});

const error = (
  clientId: string,
  content = 'The request failed during streaming.',
  errorReason: string | null = 'upstream-stream-interrupted',
): ChatMessage => ({
  clientId,
  role: 'error',
  content,
  isStreaming: false,
  ...(errorReason ? { errorReason } : {}),
});

const autoResume = (clientId: string, attempt: number, data: Record<string, unknown> = {}): ChatMessage => ({
  clientId,
  role: 'user',
  content: '',
  isStreaming: false,
  isSyntheticTrigger: true,
  isContinuationTrigger: true,
  systemCardType: 'auto-resume',
  systemCardData: { reason: 'network-recovery', attempt, maxAttempts: 3, sessionTotal: 0, ...data },
});

const visibleMessages = (messages: ChatMessage[]) =>
  buildRenderItems(messages).items.flatMap((item) => (item.type === 'message' ? [item.message] : []));

const ids = (messages: ChatMessage[]) => visibleMessages(messages).map((message) => message.clientId);

describe('自动续跑接上的报错并进续跑那一行', () => {
  it('上游断流后 Cindy 已自动续跑：不再单独显示报错，原因和原文交给续跑那一行', () => {
    const rows = visibleMessages([
      user('ask'),
      assistant('reply'),
      error('failed'),
      autoResume('resume', 1, { error: 'The request failed during streaming.' }),
      assistant('continued', '两条评审都有依据。'),
    ]);
    expect(rows.map((message) => message.clientId)).toEqual(['ask', 'reply', 'resume', 'continued']);
    expect(rows.find((message) => message.clientId === 'resume')?.systemCardData).toMatchObject({
      interruptionReason: 'upstream-stream-interrupted',
      error: 'The request failed during streaming.',
    });
  });

  it('续跑记录没有带原文时用报错原文补上，让续跑那一行仍可展开查看和诊断', () => {
    const rows = visibleMessages([user('ask'), error('failed', 'socket hang up', null), autoResume('resume', 1)]);
    expect(rows.find((message) => message.clientId === 'resume')?.systemCardData).toMatchObject({
      error: 'socket hang up',
    });
    expect(rows.find((message) => message.clientId === 'resume')?.systemCardData).not.toHaveProperty(
      'interruptionReason',
    );
  });

  it('三次自动续跑都失败：前面被接上的报错都收起，只有最后一次失败显示红色报错', () => {
    expect(
      ids([
        user('ask'),
        error('e1'),
        autoResume('r1', 1),
        error('e2'),
        autoResume('r2', 2),
        error('e3'),
        autoResume('r3', 3),
        error('e4'),
      ]),
    ).toEqual(['ask', 'r1', 'r2', 'r3', 'e4']);
  });

  it('换模型提示夹在报错和续跑之间时照样并入', () => {
    expect(
      ids([
        user('ask'),
        error('failed'),
        {
          clientId: 'switch',
          role: 'assistant',
          content: '',
          isStreaming: false,
          systemCardType: 'agent-switch',
          systemCardData: { fromAgentKind: 'codex', toAgentKind: 'cc' },
        },
        autoResume('resume', 1),
      ]),
    ).toEqual(['ask', 'switch', 'resume']);
  });

  it('正在等待自动重连时报错也不单独显示', () => {
    expect(
      ids([
        user('ask'),
        error('failed'),
        {
          clientId: 'pending',
          role: 'assistant',
          content: '',
          isStreaming: false,
          systemCardType: 'auto-resume-pending',
          systemCardData: { attempt: 1, maxAttempts: 3 },
        },
      ]),
    ).toEqual(['ask', 'pending']);
  });

  it('应用退出造成的中断只收起，不把退出提示写进续跑那一行', () => {
    const rows = visibleMessages([
      user('ask'),
      error('exit', 'Interrupted because the app quit', 'app-exit-interrupted'),
      autoResume('resume', 1, { reason: 'app-exit' }),
    ]);
    expect(rows.map((message) => message.clientId)).toEqual(['ask', 'resume']);
    expect(rows.find((message) => message.clientId === 'resume')?.systemCardData).toEqual({
      reason: 'app-exit',
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 0,
    });
  });

  it('报错后是用户自己发的消息或什么都没有：保留红色报错', () => {
    expect(ids([user('ask'), error('failed'), user('again', '重试一下')])).toEqual(['ask', 'failed', 'again']);
    expect(ids([user('ask'), error('failed')])).toEqual(['ask', 'failed']);
  });
});
