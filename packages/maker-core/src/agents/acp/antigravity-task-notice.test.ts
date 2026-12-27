import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../types/events.js';
import { AcpUpdateTranslator } from './translator.js';

const provider = 'acp-plugin:_root__cindy-antigravity-plugin:agy:account:demo';
const task = '11111111-1111-4111-8111-111111111111/task-17';
const receipt = [
  'user',
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
  '',
  '<SYSTEM_MESSAGE>',
  '[Message]',
  'timestamp=2026-12-01T12:34:56Z',
  'sender=' + task,
  'priority=MESSAGE_PRIORITY_HIGH',
  'content=Task id "' + task + '" finished with result:',
  'Duration: 15s',
  'Command exited with code 0.',
  '</SYSTEM_MESSAGE>',
].join('\n');

function translator(providerId = provider) {
  const instance = new AcpUpdateTranslator({ blockIdPrefix: 'test' });
  instance.beginPrompt(providerId);
  return instance;
}

function message(text: string, messageId = 'answer') {
  return { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } };
}

function checkReply(events: AgentEvent[], visible: string, result = visible) {
  const texts = events.filter(event => event.type === 'text').map(event => event.data as { text: string; isFinal: boolean });
  for (const isFinal of [false, true]) {
    expect(texts.filter(data => data.isFinal === isFinal).map(data => data.text).join('')).toBe(visible);
  }
  expect(events.at(-1)).toMatchObject({ type: 'done', data: { result } });
}

describe('Antigravity background task receipts in assistant text', () => {
  it('keeps the surrounding answer in the stream, final text and turn result at every split', () => {
    const input = 'Waiting.\n' + receipt + '\nTests passed.';
    for (let i = 1; i < input.length; i++) {
      const t = translator();
      checkReply([
        ...t.handleUpdate(message(input.slice(0, i))),
        ...t.flushPendingText(),
        ...t.handleUpdate(message(input.slice(i))),
        ...t.finish({ stopReason: 'end_turn' }),
      ], 'Waiting.\nTests passed.');
    }
  });

  it('streams ordinary text immediately and suppresses successive notices one character at a time', () => {
    const t = translator();
    const first = t.handleUpdate(message('Working.\n'));
    expect(first).toMatchObject([{ type: 'text', data: { text: 'Working.\n', isFinal: false } }]);
    const repeated = receipt + '\n' + receipt.slice(5).replace('finished', 'failed');
    const updates = [...repeated.replaceAll('\n', '\r\n')].flatMap(char => t.handleUpdate(message(char)));
    expect(updates).toEqual([]);
    checkReply([...first, ...t.finish({ stopReason: 'end_turn' })], 'Working.\n');
  });

  it('does not replace an earlier answer or emit an empty message for a receipt', () => {
    const t = translator();
    const events = [
      ...t.handleUpdate(message('Done.')),
      ...t.handleUpdate(message(receipt, 'background')),
      ...t.finish({ stopReason: 'end_turn' }),
    ];
    checkReply(events, 'Done.');
    expect(events.filter(event => event.type === 'text')).toHaveLength(2);
  });

  it('discards a truncated result only after the task identity is confirmed and resets at message boundaries', () => {
    const t = translator();
    checkReply([
      ...t.handleUpdate(message(receipt.slice(0, receipt.indexOf('Command')))),
      ...t.handleUpdate(message('Next reply', 'next')),
      ...t.finish({ stopReason: 'end_turn' }),
    ], 'Next reply');
  });

  it('resumes after a closing tag line split across long output chunks', () => {
    const t = translator();
    const start = receipt.slice(0, receipt.indexOf('Duration:')).replace('finished', 'was canceled');
    const events = [
      ...t.handleUpdate(message(start + 'x'.repeat(100_000))),
      ...t.handleUpdate(message('y'.repeat(100_000) + '\n</SYSTEM_')),
      ...t.handleUpdate(message('MESSAGE>\nBack to the answer.')),
      ...t.finish({ stopReason: 'end_turn' }),
    ];
    checkReply(events, 'Back to the answer.');
  });

  it('keeps hiding when command output embeds the closing tag mid-line or with trailing text', () => {
    const t = translator();
    const start = receipt.slice(0, receipt.indexOf('Duration:'));
    checkReply([
      ...t.handleUpdate(message(start + 'echo </SYSTEM_MESSAGE> leaked\n</SYSTEM_MESSAGE> still output\nDuration: 1s\n')),
      ...t.handleUpdate(message('</SYSTEM_MESSAGE>\nAnswer.')),
      ...t.finish({ stopReason: 'end_turn' }),
    ], 'Answer.');
  });

  it('keeps hiding a receipt split by tool updates and idle flushes within the same message', () => {
    const t = translator();
    const cut = receipt.indexOf('Duration:');
    checkReply([
      ...t.handleUpdate(message(receipt.slice(0, cut))),
      ...t.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'test', status: 'in_progress' }),
      ...t.handleUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } }),
      ...t.flushPendingText(),
      ...t.handleUpdate(message(receipt.slice(cut) + '\nDone.')),
      ...t.finish({ stopReason: 'end_turn' }),
    ], 'Done.');
  });

  it('ends suppression at a new message after a truncated receipt is followed by tool and plan updates', () => {
    const t = translator();
    checkReply([
      ...t.handleUpdate(message(receipt.slice(0, receipt.indexOf('Command')), 'background')),
      ...t.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'test', status: 'in_progress' }),
      ...t.handleUpdate({ sessionUpdate: 'plan', entries: [{ content: 'Step', priority: 'medium', status: 'pending' }] }),
      ...t.handleUpdate(message('Next reply', 'next')),
      ...t.finish({ stopReason: 'end_turn' }),
    ], 'Next reply');
  });

  it('preserves a fenced example and filters the actual notice following the fence', () => {
    const t = translator();
    const example = 'user\n````text\n' + receipt + '\n```\n' + receipt + '\n````\n';
    checkReply([
      ...Array.from(example + receipt).flatMap(char => t.handleUpdate(message(char))),
      ...t.finish({ stopReason: 'end_turn' }),
    ], example);
  });

  it.each([
    ['unrelated provider', receipt, 'acp-plugin:demo:other'],
    ['different task', receipt.replace('task-17"', 'task-18"'), provider],
    ['different event', receipt.replace('finished', 'finishedLater'), provider],
    ['ordinary user line', 'user\nThis is a normal reply.', provider],
    ['ordinary XML', '<SYSTEM_MESSAGE>\nhello\n</SYSTEM_MESSAGE>', provider],
    ['incomplete header', receipt.slice(0, receipt.indexOf('priority=')), provider],
    ['quoted example', receipt.split('\n').map(line => '> ' + line).join('\n'), provider],
    ['fenced sample', '~~~text\n' + receipt + '\n~~~', provider],
    ['partial prefix', 'user\nThe following', provider],
  ])('preserves %s verbatim', (_label, input, providerId) => {
    const t = translator(providerId);
    checkReply([...Array.from(input).flatMap(char => t.handleUpdate(message(char))), ...t.finish({ stopReason: 'end_turn' })], input);
  });

  it('includes an unconfirmed prefix when checking whether the whole answer is an account warning', () => {
    const t = translator();
    const example = '⚠ Verification Required\nuser';
    const events = t.handleUpdate(message(example));
    expect(t.verificationWarning()).toBe(false);
    checkReply([...events, ...t.finish({ stopReason: 'end_turn' })], example);
  });

  it('keeps tool status and never combines a tentative prefix across a tool call', () => {
    const t = translator();
    const events = [
      ...t.handleUpdate(message('user')),
      ...t.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'job', title: 'test', status: 'in_progress' }),
      ...t.handleUpdate(message(receipt)),
      ...t.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'job', status: 'completed' }),
      ...t.finish({ stopReason: 'end_turn' }),
    ];
    checkReply(events, 'user');
    expect(events.find(event => event.type === 'tool_result')?.data).toMatchObject({ toolUseIds: ['job'], summary: 'done' });
  });
});
