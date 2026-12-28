import { describe, expect, it } from 'vitest';
import { parsePluginSelectionArgs } from '../pluginSelectionCore.js';

describe('parsePluginSelectionArgs', () => {
  it('preserves the exact selection at the length limit', () => {
    const selection = ' ' + 'x'.repeat(127998) + '\n';
    expect(parsePluginSelectionArgs('message.selection', { selection })).toEqual({ selection });
  });

  it.each([undefined, null, 3, '', ' \n', 'x'.repeat(128001)])('rejects invalid selection #%#', selection => {
    expect(() => parsePluginSelectionArgs('message.selection', { selection })).toThrow('MCP_APP_INVALID_REQUEST');
  });

  it.each([{ input: {} }, { requestId: 'request' }])('rejects conflicting fields %#', fields => {
    expect(() => parsePluginSelectionArgs('message.selection', { selection: 'text', ...fields }))
      .toThrow('MCP_APP_INVALID_REQUEST');
  });

  it.each([undefined, 'composer.completion'])('leaves other actions alone and rejects forged selections %#', position => {
    const action = { input: {}, requestId: 'request' };
    expect(parsePluginSelectionArgs(position, action)).toEqual({});
    expect(() => parsePluginSelectionArgs(position, { ...action, selection: 'text' })).toThrow('MCP_APP_INVALID_REQUEST');
  });
});
