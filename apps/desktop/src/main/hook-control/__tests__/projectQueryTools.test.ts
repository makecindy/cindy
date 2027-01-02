import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { queryTurn } from '../projectAccess';

describe('project query tools', () => {
  it('connects to one in-process MCP, returns only bounded text and closes after a read', async () => {
    const instance = new McpServer({ name: 'cindy_group_history', version: '1.0' });
    const close = vi.spyOn(instance, 'close');
    instance.tool('search', async () => ({ content: [
      { type: 'text', text: 'history'.repeat(10000) }, { type: 'image', mimeType: 'image/png', data: 'AA==' },
    ] }));
    const turn = queryTurn('/repo');
    const text = await turn.invoke({ instance }, 'search', {}, () => true);
    expect(text).toBe('history'.repeat(10000).slice(0, 32_768) + '\n[truncated]');
    expect(close).toHaveBeenCalledOnce();
    expect(turn.requested).toBe(false);
  });
  it('refuses a retired turn before invocation and closes the temporary server', async () => {
    const instance = new McpServer({ name: 'cindy_group_history', version: '1.0' });
    const search = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'old' }] }));
    const close = vi.spyOn(instance, 'close');
    instance.tool('search', search);
    await expect(queryTurn('/repo').invoke({ instance }, 'search', {}, () => false)).rejects.toThrow('ended');
    expect(search).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('omits remote custom MCP guidance when supportsRemoteCustomMcp is false', () => {
    const claudeNote = queryTurn('/repo', { supportsRemoteCustomMcp: true }).note;
    const codexNote = queryTurn('/repo', { supportsRemoteCustomMcp: false }).note;
    expect(claudeNote).toContain('remote custom MCP servers');
    expect(codexNote).not.toContain('remote custom MCP servers');
    expect(codexNote).toContain('MCP servers unavailable in read-only mode');
  });
});
