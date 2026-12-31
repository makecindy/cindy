import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import type { LiziMcpSessionContext } from '../types.js';

const parse = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0].text);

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
    const listWorktreeSparseProfiles = vi.fn(async () => ({
      ok: true as const, defaultProfile: 'docs',
      profiles: [{ id: 'docs', label: 'Docs', summary: 'Manual', pathCount: 1, sparsePaths: ['docs'], skipLfsSmudge: true }],
    }));
    const server = createXdtHelperMcpServer(
      { listWorktreeSparseProfiles, createTaskWorktree, resolveSurface: async () => 'default' },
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

      expect(discovery.tools.map((tool: { name: string }) => tool.name)).toContain('list_worktree_sparse_profiles');
      const found = parse(await client.callTool({ name: 'list_tools', arguments: { query: '查询仓库的稀疏检出档位' } }));
      expect(found.items[0]).toMatchObject({ key: 'native.list_worktree_sparse_profiles', availability: 'available' });
      const list = async (args: object) => parse(await client.callTool({
        name: 'call_tool', arguments: { name: 'list_worktree_sparse_profiles', args },
      }));
      expect(await list({})).toEqual({
        ok: true, defaultProfile: 'docs',
        profiles: [{ id: 'docs', label: 'Docs', summary: 'Manual', pathCount: 1, sparse_paths: ['docs'], skip_lfs_smudge: true }],
      });
      expect(listWorktreeSparseProfiles).toHaveBeenCalledWith({ callerSessionId: 'caller', workingDir: '/repo' });
      await list({ device: 'peer', repo_dir: '/remote' });
      expect(listWorktreeSparseProfiles).toHaveBeenLastCalledWith({ callerSessionId: 'caller', workingDir: '/repo', repoDir: '/remote', device: 'peer' });
      for (const sparse_profile of ['', ' docs ', '../docs', 'x'.repeat(65)]) {
        expect(await call({ sparse_profile })).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
      }
      expect(createTaskWorktree).not.toHaveBeenCalled();
      createTaskWorktree.mockResolvedValueOnce({
        ok: true, created: true, worktreePath: '/wt', baseRepo: '/repo', branch: 'task', sourceBranch: 'main', sparseProfile: 'docs',
      } as never);
      expect(await call({ sparse_profile: 'docs' })).toMatchObject({ ok: true, sparse_profile: 'docs' });
      expect(createTaskWorktree).toHaveBeenLastCalledWith({ callerSessionId: 'caller', sparseProfile: 'docs' });

      expect(await call({ repo_dir: '/repo' })).toMatchObject({
        ok: true,
        worktree_path: '/repo/.cindy-worktrees/brave-ada',
        branch: 'cindy/brave-ada',
        source_branch: 'refs/remotes/origin/main',
        created: true,
      });
      expect(createTaskWorktree).toHaveBeenLastCalledWith({ callerSessionId: 'caller', repoDir: '/repo' });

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
