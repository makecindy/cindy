import { describe, expect, it } from 'vitest';

import { prependNoteToWireUserMessage } from '../agentHandoff.js';
import { buildBotDmThreadContextNote } from '../botDmThreadContext.js';
import { buildBotTeammateRoster } from '../botSystemPrompt.js';
import { buildChatExecutionContext } from '../chatExecutionCore.js';
import { buildReplyQuoteNote } from '../chatReplyQuoteNote.js';
import { formatCompanionCollabEntryMessage, formatCompanionSourceExcerpt } from '../companionCollabContext.js';

describe('desktop generated context at UTF-16 boundaries', () => {
  it.each([buildReplyQuoteNote, buildBotDmThreadContextNote])('keeps the last complete character in a private note %#', build => {
    const text = '月'.repeat(3997) + '🪁';
    const input = { author: 'companion' as const, text: text + '𠮷末' };
    expect(build(input)).toContain('\n' + text + '\n…(后文已省略)\n');
    expect(build({ ...input, text: '首' + text })).toContain('\n首' + text + '\n>>>');
  });

  it('clips the excerpt before a split pair and counts the ellipsis in the budget', () => {
    const start = '山'.repeat(696) + '𠮷';
    const item = { role: 'user', content: [{ type: 'text', text: start + '🪁结束' }] };
    expect(formatCompanionSourceExcerpt([item], 'Bot')).toBe('User: ' + start + '…');
  });

  it('preserves the target link when a title ends at a pair boundary', () => {
    const title = '南'.repeat(79);
    const entry = (value: string) => formatCompanionCollabEntryMessage({ role: 'worker', title: value, targetSessionId: 'worker-a' });
    expect(entry(title + '🪁')).toContain('[' + title + '](cindy://session/worker-a)');
    expect(entry('原\udc00题')).toContain('[原�题]');
  });

  it('keeps the original group messages separate from their display lines', () => {
    const messages = ['甲𠮷🪁乙', '丙\ud800丁', '𠮷🪁戊'].map(text => ({ author: '小夏', text }));
    const result = buildChatExecutionContext(messages, { maxChars: 4, maxMessages: 3 });
    expect(result.lines).toEqual(['小夏：甲𠮷…', '小夏：丙�丁', '小夏：𠮷🪁…']);
    expect(result.included[1]).toBe(messages[1]);
    expect(result.included[1].text).toBe('丙\ud800丁');
  });

  it('does not split the last character in a teammate description', () => {
    const role = '设计'.repeat(79) + '师';
    const roster = (description: string) => buildBotTeammateRoster([{ name: '夏', id: 'summer', description }]);
    expect(roster(role + '🪁风筝')).toBe(roster(role));
    expect(roster('原\udc00文')).toContain('原�文');
  });

  it('repairs only the generated prefix and keeps the user blocks intact', () => {
    const note = '🪁\ud800尾\\uD800';
    const prefix = '🪁�尾\\uD800';
    const user = '原文\udc00';
    const image = { type: 'image', url: 'fixture' };
    const block = { type: 'text', text: user };
    expect(prependNoteToWireUserMessage(user, note)).toBe(prefix + '\n\n' + user);
    expect(prependNoteToWireUserMessage({ type: 'user', content: user }, note))
      .toEqual({ type: 'user', content: prefix + '\n\n' + user });
    expect(prependNoteToWireUserMessage({ type: 'user', content: [image, block] }, note))
      .toEqual({ type: 'user', content: [{ type: 'text', text: prefix }, image, block] });
  });
});
