import { describe, expect, it } from 'vitest';
import { abortStartup, isStartupAborted, StartupAborted } from '../startupAbort.js';

describe('abortStartup', () => {
  it('calls exit once and then throws so no later startup code can run', () => {
    const codes: number[] = [];
    let after = false;
    const run = () => {
      abortStartup(code => { codes.push(code); }, 3);
      after = true;
    };
    expect(run).toThrow(StartupAborted);
    expect(codes).toEqual([3]);
    expect(after).toBe(false);
  });

  it('carries the exit code and is recognised only for its own error', () => {
    let caught: unknown;
    try {
      abortStartup(() => undefined, 7);
    } catch (error) {
      caught = error;
    }
    expect(isStartupAborted(caught)).toBe(true);
    expect((caught as StartupAborted).code).toBe(7);
    expect(isStartupAborted(new Error('startup aborted (7)'))).toBe(false);
    expect(isStartupAborted(undefined)).toBe(false);
  });
});
