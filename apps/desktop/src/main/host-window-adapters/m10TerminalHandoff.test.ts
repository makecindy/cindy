import { describe, it, expect, vi } from 'vitest';
import { createM10TerminalHandoff, terminalInputEvents, type TerminalTicket } from './m10TerminalHandoff.js';

function windowDocument() {
  const life = new AbortController();
  return {
    owner: 'a', ownerGeneration: 2, document: {}, life, signal: life.signal,
    assertCurrent() { life.signal.throwIfAborted(); },
    deliver: vi.fn(),
  };
}

describe('M10 document handoff', () => {
  it('consumes an offer once and only for the selected top-level document', async () => {
    const origin = windowDocument(), target = windowDocument(), rival = windowDocument();
    const attempts: boolean[] = [];
    let ticket!: TerminalTicket;
    const windows = createM10TerminalHandoff({
      select: async () => target,
      async present(document, offered) {
        ticket = offered;
        attempts.push(windows.claim(rival.document, offered),
          windows.claim(document, { ...offered, deviceId: 'b' }),
          windows.claim(document, { ...offered, generation: offered.generation + 1 }),
          windows.claim(document, offered), windows.claim(document, offered));
      },
    });
    const binding = await windows.handoff(origin, 'a', origin.signal);
    expect(attempts).toEqual([false, false, false, true, false]);
    expect(windows.claim(target.document, ticket)).toBe(false);
    binding.deliver({ instance: 'p', generation: binding.generation, chunk: 'ok' });
    expect(target.deliver).toHaveBeenCalledTimes(1);
    expect(rival.deliver).not.toHaveBeenCalled();
    origin.life.abort();
    expect(() => binding.deliver({ instance: 'p', generation: binding.generation, chunk: 'late' })).toThrow();
    expect(target.deliver).toHaveBeenCalledTimes(1);
  });

  it('retires the previous binding and never presents an offer to a different account', async () => {
    const origin = windowDocument(), target = windowDocument();
    const present = vi.fn(async (document: object, ticket: TerminalTicket) => {
      expect(windows.claim(document, ticket)).toBe(true);
    });
    const windows = createM10TerminalHandoff({ select: async () => target, present });
    const old = await windows.handoff(origin, 'one', origin.signal);
    const current = await windows.handoff(origin, 'two', origin.signal);
    expect(old.signal.aborted).toBe(true);
    expect(current.signal.aborted).toBe(false);
    target.ownerGeneration++;
    await expect(windows.handoff(origin, 'other', origin.signal)).rejects.toThrow();
    expect(present).toHaveBeenCalledTimes(2);
    expect(() => current.assertCurrent()).toThrow();
  });

  it('expires an unclaimed ticket when the destination navigates', async () => {
    const origin = windowDocument(), target = windowDocument();
    let ticket!: TerminalTicket;
    const windows = createM10TerminalHandoff({
      select: async () => target,
      async present(_, offered) { ticket = offered; target.life.abort(); },
    });
    await expect(windows.handoff(origin, 'a', origin.signal)).rejects.toThrow();
    expect(windows.claim(target.document, ticket)).toBe(false);
  });

  it('sends input as ordered events pinned to the original document and PTY instance', () => {
    const target = windowDocument();
    const trace: unknown[][] = [];
    const input = terminalInputEvents(target, 7, 'original', {
      write: (...args) => trace.push(['write', ...args]),
      resize: (...args) => trace.push(['resize', ...args]),
    });
    input.write({}, 7, 'unrelated');
    input.resize(target.document, 6, 78, 24);
    input.write(target.document, 7, '字');
    input.resize(target.document, 7, 80, 30);
    input.write(target.document, 7, '\r');
    target.life.abort();
    input.write(target.document, 7, 'late');
    input.resize(target.document, 7, 100, 30);
    expect(trace).toEqual([
      ['write', target.document, 7, 'original', '字'],
      ['resize', target.document, 7, 'original', 80, 30],
      ['write', target.document, 7, 'original', '\r'],
    ]);
  });
});
