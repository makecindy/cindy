import { describe, expect, it } from 'vitest';

import { parseToolLoopErrorDetails } from './toolLoopError.js';

describe('parseToolLoopErrorDetails', () => {
  it('accepts bounded structured details', () => {
    expect(parseToolLoopErrorDetails({ kind: 'contract', count: 3 })).toEqual({
      kind: 'contract',
      count: 3,
    });
  });

  it.each([
    null,
    undefined,
    { kind: 'unknown', count: 3 },
    { kind: 'contract', count: 0 },
    { kind: 'contract', count: 100_001 },
    { kind: 'contract', count: 1.5 },
    { kind: 'contract', count: '3' },
  ])('rejects untrusted details: %j', (value) => {
    expect(parseToolLoopErrorDetails(value)).toBeUndefined();
  });

  it('keeps a strictly bounded invalid-args summary and drops forged fields', () => {
    expect(parseToolLoopErrorDetails({
      kind: 'consecutive',
      count: 4,
      invalidArgs: {
        toolName: 'mcp:cindy_helper:call_tool',
        errorCode: 'INVALID_ARGS',
        missing: ['args'],
        hint: 'raw message body',
        sessionId: 'session-secret',
      },
      detail: 'raw category',
    })).toEqual({
      kind: 'consecutive',
      count: 4,
      invalidArgs: {
        toolName: 'mcp:cindy_helper:call_tool',
        errorCode: 'INVALID_ARGS',
        missing: ['args'],
      },
    });
  });

  it.each([
    ['overlong tool name', { toolName: `mcp:${'a'.repeat(125)}`, errorCode: 'INVALID_ARGS', missing: ['args'] }],
    ['newline in tool name', { toolName: 'mcp:cindy_helper:\ncall_tool', errorCode: 'INVALID_ARGS', missing: ['args'] }],
    ['special characters in tool name', { toolName: 'mcp:<script>', errorCode: 'INVALID_ARGS', missing: ['args'] }],
    ['wrong error code', { toolName: 'mcp:cindy_helper:call_tool', errorCode: 'INTERNAL', missing: ['args'] }],
    ['non-object summary', 'INVALID_ARGS'],
  ])('drops an invalid invalid-args summary: %s', (_label, invalidArgs) => {
    expect(parseToolLoopErrorDetails({ kind: 'consecutive', count: 4, invalidArgs })).toEqual({
      kind: 'consecutive',
      count: 4,
    });
  });

  it('filters unsafe missing keys and keeps a bounded valid list', () => {
    expect(parseToolLoopErrorDetails({
      kind: 'consecutive',
      count: 4,
      invalidArgs: {
        toolName: 'cindy_helper.call_tool',
        errorCode: 'INVALID_ARGS',
        missing: [
          'args',
          'bad\nkey',
          'x'.repeat(41),
          '<script>',
          'args',
          42,
          ...Array.from({ length: 10 }, (_, index) => `key_${index}`),
        ],
      },
    })).toEqual({
      kind: 'consecutive',
      count: 4,
      invalidArgs: {
        toolName: 'cindy_helper.call_tool',
        errorCode: 'INVALID_ARGS',
        missing: ['args', ...Array.from({ length: 7 }, (_, index) => `key_${index}`)],
      },
    });
    expect(parseToolLoopErrorDetails({
      kind: 'consecutive',
      count: 4,
      invalidArgs: {
        toolName: 'cindy_helper.call_tool',
        errorCode: 'INVALID_ARGS',
        missing: ['bad\nkey', 'x'.repeat(41), '<script>'],
      },
    })).toEqual({
      kind: 'consecutive',
      count: 4,
      invalidArgs: {
        toolName: 'cindy_helper.call_tool',
        errorCode: 'INVALID_ARGS',
      },
    });
  });
});
