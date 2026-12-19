import { describe, expect, it } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { collectVoiceContextHotwords, validateVoiceContextHotwords } from '../../../shared/voiceInputContextHotwords';
import { DictationRefiner } from '@cindy/voice-input-core';

import {
  buildReplyToMessageFromChatMessages,
  buildVoiceInputHistoryContext,
  buildEditorSelectionContext,
} from '../refinementContext';

describe('buildReplyToMessageFromChatMessages', () => {
  it('retains the opening subject and the closing question from a long reply', () => {
    const reply = buildReplyToMessageFromChatMessages([
      { role: 'assistant', content: `结论：可以修。\n${'详细解释'.repeat(200)}\n选择方案 A 还是 B？` },
    ]);
    expect(reply).toHaveLength(500);
    expect(reply).toContain('结论：可以修。');
    expect(reply).toContain('选择方案 A 还是 B？');
  });

  it('uses the latest completed assistant reply as the message being replied to', () => {
    const replyToMessage = buildReplyToMessageFromChatMessages([
      { role: 'assistant', content: '旧回复。' },
      { role: 'user', content: '继续。' },
      { role: 'assistant', content: '正在生成到一半', isStreaming: true },
      { role: 'assistant', content: '这是最新完成的 AI 回复。'.repeat(80) },
    ]);

    expect(replyToMessage).toBeDefined();
    expect(replyToMessage).toContain('这是最新完成的 AI 回复。');
    expect(replyToMessage?.length).toBeLessThanOrEqual(500);
  });
});

describe('composer recognition hotwords', () => {
  it('selects known terms from the folder, current agent and last completed reply only', () => {
    const reply = buildReplyToMessageFromChatMessages([
      { role: 'assistant', content: 'GitLab' },
      { role: 'assistant', content: '用C++与QWEN提交 PR。target rapid Codex2 my_API internalName' },
      { role: 'assistant', content: 'MCP', isStreaming: true },
    ]);
    const dictionary = [{ text: 'C++' }, { text: 'get' }, { text: 'ProjectX' }];
    const input = { workingDir: 'D:/private/projectx/', agentName: 'claude-code', reply, dictionary };
    const terms = collectVoiceContextHotwords(input);
    expect(terms).toEqual(['ProjectX', 'Claude Code', 'Qwen', 'PR', 'C++']);
    expect(validateVoiceContextHotwords([...terms, 'internalName'], [])).toEqual(['Claude Code', 'Qwen', 'PR']);
    expect(collectVoiceContextHotwords({
      workingDir: '/Cindy/private-folder', agentName: 'unknown-engine', dictionary,
    })).toEqual([]);
  });

  it('caps the number and combined length of distinct canonical terms', () => {
    const dictionary = [{ text: 'A'.repeat(50) }, { text: 'B'.repeat(50) }];
    expect(validateVoiceContextHotwords(['Codex', 'CODEX', ...dictionary.map(d => d.text), 'PR'], dictionary))
      .toEqual(['Codex', dictionary[0].text, 'PR']);
    expect(collectVoiceContextHotwords({
      dictionary, reply: 'GitHub GitLab VSCode Python React PR API MCP Codex Qwen Cindy',
    })).toHaveLength(8);
  });
});

describe('editor cursor context delivered to refinement', () => {
  const schema = new Schema({ nodes: {
    doc: { content: 'paragraph+' }, paragraph: { content: 'inline*' }, text: { group: 'inline' },
    hard_break: { inline: true, group: 'inline' },
  } });
  const doc = schema.node('doc', null, [
    schema.node('paragraph', null, [schema.text('前文'), schema.node('hard_break'), schema.text('  光标选中后文')]),
    schema.node('paragraph', null, [schema.text('    下一段')]),
  ]);

  it('reads both sides of a real ProseMirror selection and preserves structure through the refiner', async () => {
    const context = buildEditorSelectionContext(doc, { from: 8, to: 10 });
    expect(context).toEqual({ selectionBefore: '前文\n  光标', selectedText: '选中', selectionAfter: '后文\n    下一段' });
    let sent: unknown;
    const refiner = new DictationRefiner({
      model: 'test', contextProvider: () => context,
      client: { async requestJson<T>(input: { user: unknown }) { sent = input.user; return { text: '新的文字。' } as T; } },
    });
    await refiner.refine({ text: '新的文字', runId: 'test', segmentIds: ['segment'] });
    expect(sent).toMatchObject({ context });
    expect(refiner.buildWarmupRequest().user).toMatchObject({ context });
  });

  it('handles a collapsed cursor, an empty editor and long text on both sides', () => {
    expect(buildEditorSelectionContext(doc, { from: 8, to: 8 })).toMatchObject({ selectedText: '', selectionAfter: '选中后文\n    下一段' });
    const empty = schema.node('doc', null, [schema.node('paragraph')]);
    expect(buildEditorSelectionContext(empty, { from: 1, to: 1 })).toEqual({ selectionBefore: '', selectedText: '', selectionAfter: '' });
    const long = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('前'.repeat(1500) + '后'.repeat(1500))])]);
    expect(buildEditorSelectionContext(long, { from: 1501, to: 1501 })).toEqual({ selectionBefore: '前'.repeat(1200), selectedText: '', selectionAfter: '后'.repeat(1200) });
  });
});

describe('buildVoiceInputHistoryContext', () => {
  it('builds one bounded voice-input history block oldest to newest', () => {
    const context = buildVoiceInputHistoryContext([
      { text: '最新一次语音输入' },
      { text: '中间一次语音输入' },
      { text: '最早一次语音输入' },
    ]);

    expect(context).toEqual({
      voiceInputHistory: [
        '语音输入历史（旧到新，仅作术语、别名和用词风格参考）：',
        '- 最早一次语音输入',
        '- 中间一次语音输入',
        '- 最新一次语音输入',
      ].join('\n'),
    });
  });

  it('does not slide-truncate the voice-input history block below compaction threshold', () => {
    const context = buildVoiceInputHistoryContext(
      Array.from({ length: 30 }, (_, index) => ({
        text: `第 ${index + 1} 条语音输入 ${'内容'.repeat(160)}`,
      })),
    );

    expect(context.voiceInputHistory).toContain('第 1 条语音输入');
    expect(context.voiceInputHistory).toContain('第 30 条语音输入');
    expect((context.voiceInputHistory?.length ?? 0)).toBeGreaterThan(8_000);
  });

  it('does not include normal chat messages in the voice-input history block', () => {
    const context = buildVoiceInputHistoryContext([]);

    expect(context).toEqual({});
  });
});
