import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import type { LiziMcpSessionContext } from '../types.js';

const parse = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0].text);

// Production entry: the cindy_helper `create_task_worktree` tool. It binds the worktree to the
// calling task only, so the task identity it forwards and the callers it refuses are the contract.
describe('create_task_worktree MCP', () => {
  it('creates the worktree for the calling task and refuses callers that cannot own one', async () => {
    let context: Partial<LiziMcpSessionContext> = { sessionId: 'caller' };
    const createTaskWorktree = vi.fn(async () => ({
      ok: true as const,
      worktreePath: '/repo/.cindy-worktrees/brave-ada',
      branch: 'cindy/brave-ada',
      baseRepo: '/repo',
      sourceBranch: 'refs/remotes/origin/main',
      created: true,
    }));
    const server = createXdtHelperMcpServer(
      { createTaskWorktree, resolveSurface: async () => 'default' },
      {
        agentKind: 'claude-code',
        workingDir: '/repo',
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: '/repo', ...context }),
      },
    );
    const client = new Client({ name: 'task-worktree-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    const call = async (args: object) =>
      parse(await client.callTool({ name: 'call_tool', arguments: { name: 'create_task_worktree', args } }));
    try {
      const discovery = parse(await client.callTool({ name: 'list_tools', arguments: { category: 'control' } }));
      expect(discovery.tools.map((tool: { name: string }) => tool.name)).toContain('create_task_worktree');

      expect(await call({ repo_dir: '/repo' })).toMatchObject({
        ok: true,
        worktree_path: '/repo/.cindy-worktrees/brave-ada',
        branch: 'cindy/brave-ada',
        source_branch: 'refs/remotes/origin/main',
        created: true,
      });
      expect(createTaskWorktree).toHaveBeenLastCalledWith({ callerSessionId: 'caller', repoDir: '/repo' });

      // A base that could not be refreshed must say so instead of passing as the latest code.
      createTaskWorktree.mockResolvedValueOnce({
        ok: true,
        worktreePath: '/repo/.cindy-worktrees/brave-ada',
        branch: 'cindy/brave-ada',
        baseRepo: '/repo',
        sourceBranch: 'refs/remotes/origin/main',
        created: true,
        staleBaseReason: 'stale-remote-ref',
      } as never);
      const stale = await call({});
      expect(stale).toMatchObject({ ok: true, base_fetched: false });
      expect(stale.warning).toContain('stale-remote-ref');
      expect(stale).not.toHaveProperty('temporary_location');

      // A repository the system purges (a clone in a /tmp scratchpad) lost its worktree files and
      // left a recycle pause behind; the agent must hear it, alongside any stale-base warning.
      createTaskWorktree.mockResolvedValueOnce({
        ok: true,
        worktreePath: '/tmp/scratchpad/engine/.cindy-worktrees/brave-ada',
        branch: 'cindy/brave-ada',
        baseRepo: '/tmp/scratchpad/engine',
        sourceBranch: 'refs/remotes/origin/main',
        created: true,
        staleBaseReason: 'stale-remote-ref',
        temporaryLocation: true,
        multiboxWarnings: ['Unity Client/Library/ left behind: source 2022.3 vs target 2020.3'],
      } as never);
      const temporary = await call({});
      expect(temporary).toMatchObject({
        ok: true,
        base_fetched: false,
        temporary_location: true,
        multibox_warnings: ['Unity Client/Library/ left behind: source 2022.3 vs target 2020.3'],
      });
      expect(temporary.warning).toContain('stale-remote-ref');
      expect(temporary.warning).toContain('system temporary folder');
      expect(temporary.warning).toContain('Multibox: Unity Client/Library/ left behind');

      // #9513:base_ref is optional; when given it reaches the host as the explicit base branch.
      expect(await call({ repo_dir: '/repo', base_ref: 'release/2.x' })).toMatchObject({ ok: true });
      expect(createTaskWorktree).toHaveBeenLastCalledWith({
        callerSessionId: 'caller',
        repoDir: '/repo',
        baseRef: 'release/2.x',
      });

      createTaskWorktree.mockResolvedValueOnce({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'not a git repository' } as never);
      expect(await call({})).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
      expect(createTaskWorktree).toHaveBeenLastCalledWith({ callerSessionId: 'caller' });

      createTaskWorktree.mockClear();
      for (const [next, errorCode] of [
        [{ sessionId: undefined }, 'NO_SESSION_CONTEXT'],
        // Remote Claude/Codex tasks never see control tools; remote Pi keeps them, so the tool refuses.
        [{ sessionId: 'caller', remoteHostId: 'ssh-host', agentKind: 'pi' }, 'UNSUPPORTED_CAPABILITY'],
        [{ sessionId: 'caller', mcpCallerKind: 'descendant' }, 'ROOT_REQUIRED'],
      ] as const) {
        context = next;
        expect(await call({})).toMatchObject({ ok: false, errorCode });
      }
      expect(createTaskWorktree).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});
