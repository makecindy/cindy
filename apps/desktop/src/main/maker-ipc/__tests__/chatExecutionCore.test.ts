import { describe, expect, it } from 'vitest';
import {
  buildChatExecutionContext,
  chatExecutionOperationId,
  createChatExecutionLifecycle,
} from '../chatExecutionCore.js';

describe('chat execution core', () => {
  type Trace = Array<'claim' | 'dispatch' | 'receipt' | 'failure-card' | 'task-card' | 'continue' | 'stop' | 'auto-continue'>;

  const legacyDesktopTrace = (input: { dispatch: boolean; stop: boolean; failed: boolean; autoContinue: boolean }): Trace => {
    const trace: Trace = ['claim'];
    if (!input.dispatch) return trace;
    trace.push('dispatch', 'receipt');
    if (input.failed) trace.push('failure-card');
    else trace.push('task-card', 'continue');
    if (input.stop) trace.push('stop');
    if (input.autoContinue && !input.stop && !input.failed) trace.push('auto-continue');
    return trace;
  };

  const extractedDesktopTrace = (input: { dispatch: boolean; stop: boolean; failed: boolean; autoContinue: boolean }): Trace => {
    const trace: Trace = ['claim'];
    const lifecycle = createChatExecutionLifecycle<{ failed: boolean }>({ id: 'parity', epoch: 1 });
    if (!input.dispatch) return trace;
    lifecycle.markDispatched();
    trace.push('dispatch', 'receipt');
    if (!lifecycle.beginSettlement({ failed: input.failed }, input.stop)) return trace;
    if (input.failed) trace.push('failure-card');
    else trace.push('task-card', 'continue');
    if (input.stop) trace.push('stop');
    if (input.autoContinue && !input.stop && !input.failed) trace.push('auto-continue');
    lifecycle.markSettled();
    return trace;
  };

  it.each([
    { dispatch: true, stop: false, failed: false, autoContinue: false },
    { dispatch: true, stop: false, failed: false, autoContinue: true },
    { dispatch: true, stop: false, failed: true, autoContinue: false },
    { dispatch: true, stop: true, failed: false, autoContinue: true },
    { dispatch: false, stop: false, failed: false, autoContinue: false },
  ])('keeps the desktop execution trace unchanged for %#', input => {
    expect(extractedDesktopTrace(input)).toEqual(legacyDesktopTrace(input));
  });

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

  it('lets the first cancellation win the settlement race', () => {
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

