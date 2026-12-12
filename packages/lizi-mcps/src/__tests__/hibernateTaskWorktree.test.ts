import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import type { LiziMcpSessionContext } from '../types.js';

const parse = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0].text);

describe('hibernate_task_worktree MCP', () => {
  it('hibernates an idle target task worktree and refuses invalid callers or arguments', async () => {
    let context: Partial<LiziMcpSessionContext> = { sessionId: 'caller' };
    const hibernateTaskWorktree = vi.fn(async () => ({
      ok: true as const,
      sessionId: 'target-1',
      worktreePath: '/repo/.cindy-worktrees/brave-ada',
      baseRepo: '/repo',
      branch: 'cindy/brave-ada',
      sourceBranch: 'origin/main',
      snapshotHead: 'a'.repeat(40),
      dirtyArchived: false,
      alreadyHibernated: false,
      restorable: true as const,
    }));
    const server = createXdtHelperMcpServer(
      { hibernateTaskWorktree, resolveSurface: async () => 'default' },
      {
        agentKind: 'claude-code',
        workingDir: '/repo',
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: '/repo', ...context }),
      },
    );
    const client = new Client({ name: 'hibernate-worktree-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    const call = async (args: object) =>
      parse(await client.callTool({ name: 'call_tool', arguments: { name: 'hibernate_task_worktree', args } }));
    try {
      const discovery = parse(await client.callTool({ name: 'list_tools', arguments: { category: 'control' } }));
      expect(discovery.tools.map((tool: { name: string }) => tool.name)).toContain('hibernate_task_worktree');

      expect(await call({ session_id: 'target-1' })).toMatchObject({
        ok: true,
        session_id: 'target-1',
        worktree_path: '/repo/.cindy-worktrees/brave-ada',
        base_repo: '/repo',
        branch: 'cindy/brave-ada',
        source_branch: 'origin/main',
        snapshot_head: 'a'.repeat(40),
        dirty_archived: false,
        already_hibernated: false,
        restorable: true,
      });
      expect(hibernateTaskWorktree).toHaveBeenLastCalledWith({
        callerSessionId: 'caller',
        sessionId: 'target-1',
      });

      expect(await call({ session_id: 'target-1', require_clean: true })).toMatchObject({ ok: true });
      expect(hibernateTaskWorktree).toHaveBeenLastCalledWith({
        callerSessionId: 'caller',
        sessionId: 'target-1',
        requireClean: true,
      });

      hibernateTaskWorktree.mockResolvedValueOnce({
        ok: false,
        errorCode: 'WORKTREE_DIRTY',
        message: 'dirty worktree',
      } as never);
      expect(await call({ session_id: 'target-1', require_clean: true })).toMatchObject({
        ok: false,
        errorCode: 'WORKTREE_DIRTY',
      });

      hibernateTaskWorktree.mockClear();
      expect(await call({})).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(await call({ session_id: '   ' })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(await call({ session_id: 'target-1', require_clean: 'yes' })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(await call({ session_id: 'caller' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });

      for (const [next, errorCode] of [
        [{ sessionId: undefined }, 'NO_SESSION_CONTEXT'],
        [
          {
            sessionId: undefined,
            hostCaller: { kind: 'plugin', pluginId: 'p1', dataOwnerId: 'owner', ownerGeneration: 1 },
          },
          'UNSUPPORTED_CAPABILITY',
        ],
        [{ sessionId: 'caller', remoteHostId: 'ssh-host', agentKind: 'pi' }, 'UNSUPPORTED_CAPABILITY'],
        [{ sessionId: 'caller', mcpCallerKind: 'descendant' }, 'ROOT_REQUIRED'],
      ] as const) {
        context = next as Partial<LiziMcpSessionContext>;
        expect(await call({ session_id: 'target-1' })).toMatchObject({ ok: false, errorCode });
      }
      expect(hibernateTaskWorktree).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});
