import { describe, expect, it } from 'vitest';

import { classifySchedulerError } from './errors.js';

describe('classifySchedulerError utility model diagnostics', () => {
  it.each([
    'UTILITY_MODEL_NO_CANDIDATE',
    'UTILITY_MODEL_ALL_CANDIDATES_FAILED',
    'UTILITY_MODEL_EMPTY_RESPONSE',
    'UTILITY_MODEL_TIMEOUT',
  ] as const)('preserves the shared %s code for MCP callers', (code) => {
    const result = classifySchedulerError(
      new Error(`[${code}] safe diagnostic`),
    );

    expect(result.code).toBe(code);
    expect(result.message).toContain(`[${code}] safe diagnostic`);
    expect(result.message).toContain('script');
    expect(result.message).toContain('bypass');
  });
});

// CodeQL's unbounded-error-text finding: this public MCP classifier must keep
// the structured refusal and fallbacks while a long whitespace suffix stays cheap.
describe('classifySchedulerError invalid parameter diagnostics', () => {
  it.each([
    ['[INVALID_PARAMS]  The chosen folder does not exist', 'INVALID_PARAMS', 'The chosen folder does not exist'],
    ['[INVALID_PARAMS]  ', 'INVALID_PARAMS', '[INVALID_PARAMS]  '],
    ['[UNSUPPORTED_CAPABILITY] dedicatedSession unavailable', 'UNSUPPORTED_CAPABILITY', 'dedicatedSession unavailable'],
    ['[WORKTREE_UNAVAILABLE] git worktree failed', 'WORKTREE_UNAVAILABLE', 'git worktree failed'],
    ['[NOT_FOUND] source session missing', 'NOT_FOUND', 'source session missing'],
    ['[OTHER] The chosen folder does not exist', 'INTERNAL', '[OTHER] The chosen folder does not exist'],
  ] as const)('classifies %s', (input, code, message) => {
    expect(classifySchedulerError(new Error(input))).toEqual({ code, message });
  });

  it('returns promptly for a long empty reason from a peer', () => {
    const input = `[INVALID_PARAMS]${'\t'.repeat(250_000)}`;
    const started = performance.now();
    expect(classifySchedulerError(new Error(input))).toEqual({ code: 'INVALID_PARAMS', message: input });
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
