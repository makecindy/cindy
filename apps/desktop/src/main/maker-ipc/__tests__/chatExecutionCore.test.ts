import { describe, expect, it } from 'vitest';
import { buildChatExecutionContext } from '../chatExecutionCore.js';
import { chatExecutionOperationId, createChatExecutionLifecycle } from '../chatExecutionLifecycle.js';

describe('chat execution core', () => {
  it('keeps one terminal result for duplicate settlement and late callbacks', () => {
    const lifecycle = createChatExecutionLifecycle<{ outcome: string }>({ id: 'execution-1', epoch: 3 });
    expect(lifecycle.state).toBe('claimed');
    expect(lifecycle.markDispatched()).toBe(true);
    expect(lifecycle.markDispatched()).toBe(false);
    expect(lifecycle.beginSettlement({ outcome: 'done' })).toBe(true);
    expect(lifecycle.beginSettlement({ outcome: 'error' })).toBe(false);
    expect(lifecycle.terminal).toEqual({ outcome: 'done' });
    expect(lifecycle.markSettled()).toBe(true);
    expect(lifecycle.markSettled()).toBe(false);
  });

  it('keeps a recorded cancellation terminal after the receipt', () => {
    const lifecycle = createChatExecutionLifecycle<string>({ id: 'execution-2', epoch: 1 });
    expect(lifecycle.beginSettlement('stopped', true)).toBe(true);
    expect(lifecycle.state).toBe('cancelled');
    expect(lifecycle.beginSettlement('completed')).toBe(false);
    expect(lifecycle.markSettled()).toBe(true);
    expect(lifecycle.state).toBe('cancelled');
  });

  it('allows a remote stop to replace an in-flight settlement', () => {
    const lifecycle = createChatExecutionLifecycle<string>({ id: 'execution-3', epoch: 1 });
    expect(lifecycle.beginSettlement('completed')).toBe(true);
    expect(lifecycle.beginSettlement('stopped', true)).toBe(true);
    expect(lifecycle.state).toBe('cancelled');
    expect(lifecycle.terminal).toBe('stopped');
  });

  it('builds the same bounded context for repeated adapter implementations', () => {
    const messages = [
      { author: '甲', text: ' 第一条 ' },
      { author: '乙', text: '' },
      { author: '丙', text: '这是一段很长的内容' },
    ];
    const expected = {
      lines: ['甲：第一条', '丙：这是一段很长…'],
      included: [messages[0], messages[2]],
      omitted: false,
    };
    expect(buildChatExecutionContext(messages, { maxMessages: 3, maxChars: 6 })).toEqual(expected);
    expect(buildChatExecutionContext(messages, { maxMessages: 2, maxChars: 6 })).toEqual({
      lines: ['丙：这是一段很长…'], included: [messages[2]], omitted: true,
    });
  });

  it('uses the execution epoch in stable operation IDs', () => {
    expect(chatExecutionOperationId({ id: 'execution-1', epoch: 4 }, 'complete'))
      .toBe('chat:execution-1:4:complete');
  });
});

