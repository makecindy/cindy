import { describe, it, expect } from 'vitest';

import {
  buildRenderItems,
  findLastUserMessageClientId,
  findLastUserInputClientId,
  selectVisibleMessages,
} from '../components/chat/MessageStream';
import type { ChatMessage } from '@/lib/makerChatStore';

const asst = (clientId: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  clientId,
  role: 'assistant',
  content,
  ...extra,
});

const messageIds = (items: ReturnType<typeof buildRenderItems>['items']): string[] =>
  items.flatMap((it) => (it.type === 'message' ? [it.message.clientId] : []));

describe('buildRenderItems — subagent internal messages', () => {
  it('drops subagent assistant prose from the main stream', () => {
    const msgs: ChatMessage[] = [
      asst('parent-intro', '我先派一个后台调研。'),
      asst('subagent-report', '调研完成,以下是完整报告……', {
        parentToolUseId: 'toolu_01KzTJBHuSyQfTXT74MKLjgp',
        model: 'claude-opus-5',
      }),
      asst('parent-summary', '调研回来了,结论如下。'),
    ];

    expect(messageIds(buildRenderItems(msgs).items)).toEqual([
      'parent-intro',
      'parent-summary',
    ]);
  });

  it('drops subagent thinking blocks too', () => {
    const msgs: ChatMessage[] = [
      { clientId: 'think-sub', role: 'thinking', content: '子代理在想…', parentToolUseId: 'toolu_ABC' },
      asst('parent', '父会话正文'),
    ];

    expect(messageIds(buildRenderItems(msgs).items)).toEqual(['parent']);
  });

  it('recognises the compat tool-use id shape (kimi-style Name_序号)', () => {
    const msgs: ChatMessage[] = [
      asst('sub', '子代理正文', { parentToolUseId: 'Task_1' }),
      asst('parent', '父会话正文'),
    ];

    expect(messageIds(buildRenderItems(msgs).items)).toEqual(['parent']);
  });

  it('keeps main-thread messages untouched when nothing is a subagent child', () => {
    const msgs: ChatMessage[] = [
      asst('a', '第一段'),
      asst('b', '第二段'),
    ];

    expect(messageIds(buildRenderItems(msgs).items)).toEqual(['a', 'b']);
  });

  it('does NOT drop legacy transcript-chain parents (non tool-use id shape)', () => {
    const msgs: ChatMessage[] = [
      asst('legacy-1', '父会话正文', { parentToolUseId: 'preceding-user-uuid' }),
      asst('legacy-2', '父会话正文二', {
        parentToolUseId: '3d2ac20f-509c-4aff-ac12-842c75f56c6f',
      }),
    ];

    expect(messageIds(buildRenderItems(msgs).items)).toEqual(['legacy-1', 'legacy-2']);
  });

  it('still derives generated-file chips from filtered subagent Write calls', () => {
    const msgs: ChatMessage[] = [
      { clientId: 'u1', role: 'user', content: '帮我生成报告' },
      {
        clientId: 'sub-write',
        role: 'tool_use',
        content: '',
        toolName: 'Write',
        toolUseId: 'toolu_write',
        toolInput: { file_path: '/repo/report.md', content: '…' },
        parentToolUseId: 'toolu_AGENT',
      },
      { clientId: 'a1', role: 'assistant', content: '写好了' },
      { clientId: 'u2', role: 'user', content: '谢谢' },
    ];

    const items = buildRenderItems(msgs, undefined, undefined, { workingDir: '/repo' }).items;
    const genfiles = items.filter((it) => it.type === 'generated_files');
    expect(genfiles).toHaveLength(1);
    expect(
      genfiles[0].type === 'generated_files' ? genfiles[0].files.map((f) => f.path) : [],
    ).toEqual(['/repo/report.md']);
    expect(messageIds(items)).toEqual(['u1', 'a1', 'u2']);
  });

  it('still surfaces media produced by filtered subagent tool results', () => {
    const msgs: ChatMessage[] = [
      { clientId: 'u1', role: 'user', content: '画一张图' },
      {
        clientId: 'sub-img-call',
        role: 'tool_use',
        content: '',
        toolName: 'mcp__cindy__ghost_call',
        toolUseId: 'toolu_img',
        parentToolUseId: 'toolu_AGENT',
      },
      {
        clientId: 'sub-img-result',
        role: 'tool_result',
        content: JSON.stringify({ xdt_image_url: 'cindy-media://blobs/abc.png' }),
        toolUseId: 'toolu_img',
        parentToolUseId: 'toolu_AGENT',
      },
      { clientId: 'a1', role: 'assistant', content: '画好了' },
      { clientId: 'u2', role: 'user', content: '谢谢' },
    ];

    const items = buildRenderItems(msgs).items;
    const media = items.filter((it) => it.type === 'tool_media');
    expect(media).toHaveLength(1);
    expect(media[0].type === 'tool_media' ? media[0].items.map((m) => m.url) : []).toEqual([
      'cindy-media://blobs/abc.png',
    ]);
    expect(messageIds(items)).toEqual(['u1', 'a1', 'u2']);
  });

  it('keeps the parent Agent tool call itself (only its children are internal)', () => {
    const msgs: ChatMessage[] = [
      {
        clientId: 'agent-call',
        role: 'tool_use',
        content: '',
        toolName: 'Agent',
        toolUseId: 'toolu_AGENT',
      },
      asst('sub-child', '子代理正文', { parentToolUseId: 'toolu_AGENT' }),
    ];

    const items = buildRenderItems(msgs).items;
    expect(items.some((it) => it.type === 'agent_task')).toBe(true);
    expect(messageIds(items)).toEqual([]);
  });
});

describe('selectVisibleMessages — 可见 UI 派生共用的序列', () => {
  it('剔除子代理内部行,保留主线程与 legacy 链边', () => {
    const msgs: ChatMessage[] = [
      asst('main', '父会话正文'),
      asst('sub', '子代理正文', { parentToolUseId: 'toolu_ABC' }),
      asst('legacy', '老导入正文', { parentToolUseId: 'preceding-user-uuid' }),
    ];

    expect(selectVisibleMessages(msgs).map((m) => m.clientId)).toEqual(['main', 'legacy']);
  });

  it('没有子代理消息时返回同一个引用(useMemo 下游不重算)', () => {
    const msgs: ChatMessage[] = [asst('a', '正文')];
    expect(selectVisibleMessages(msgs)).toBe(msgs);
  });
});

describe('可见 UI 派生不把隐藏的子代理 user 行当成最后一条', () => {
  const msgs: ChatMessage[] = [
    { clientId: 'real-user', role: 'user', content: '帮我查一下' },
    { clientId: 'a1', role: 'assistant', content: '好的' },
    { clientId: 'sub-user', role: 'user', content: '子任务输入', parentToolUseId: 'toolu_AGENT' },
  ];

  it('findLastUserMessageClientId:编辑入口留在真实的最后一条可见 user 上', () => {
    expect(findLastUserMessageClientId(msgs)).toBe('sub-user');
    expect(findLastUserMessageClientId(selectVisibleMessages(msgs))).toBe('real-user');
  });

  it('findLastUserInputClientId:在飞的自愈重连行不被子代理行夺走归属', () => {
    expect(findLastUserInputClientId(selectVisibleMessages(msgs))).toBe('real-user');
  });
});
