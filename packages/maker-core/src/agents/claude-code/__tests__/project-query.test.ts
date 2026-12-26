import { describe, expect, it, vi } from 'vitest';
import { permitsProjectQuery, resolveProjectQueryToolInput, runProjectQuery } from '../../shared/project-query';

describe('project queries', () => {
  const providers = new Set(['cindy', 'cindy_group_history', 'cindy_memory']);
  const lookup = { ghost_id: 'cindy-github', namespace: null, tool: 'call_tool', args: { name: 'get_pull_request', args: { pr_number: 42 } } };
  it('allows scoped history, repository lookups, contacts and non-code remote actions', () => {
    expect(permitsProjectQuery('mcp__cindy_group_history__search', {}, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', lookup, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-github', namespace: null, tool: 'call_tool',
      args: { name: 'list_repo_collaborators', args: { owner: 'xindong', repo: 'xdt' } },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-github', namespace: null, tool: 'call_tool',
      args: { name: 'add_issue_labels', args: { owner: 'xindong', repo: 'xdt', issue_number: 1, labels: ['bug'] } },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_info', { ghost_id: 'cindy-contacts', namespace: null }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-contacts', namespace: null, tool: 'find', args: { query: 'Alice', limit: 5 },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-contacts', namespace: null, tool: 'save',
      args: { name: 'Alice', identities: [{ platform: 'github', value: 'alice' }] },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy_memory__call_tool', { name: 'memory_read' }, providers)).toBe(true);
  });
  it('requires an exact host and method at the first MCP separator', () => {
    const nested = Array(8192).fill('section').join('__');
    for (const name of [
      'mcp__cindy', 'mcp____ghost_call', 'mcp__cindy__', 'mcp__cindy___ghost_call',
      'mcp__cindy__other__ghost_call', 'mcp__cindy__ghost_call__other',
      `mcp__cindy__${nested}.json`,
    ]) {
      expect(permitsProjectQuery(name, lookup, providers)).toBe(false);
      expect(resolveProjectQueryToolInput(name, lookup, providers)).toBeNull();
    }
    expect(resolveProjectQueryToolInput('mcp__cindy_group_history__search', {}, providers)).toEqual({});
  });
  it('pins omitted namespace to null for public root plugins while rejecting local or unsafe calls', () => {
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_info', { ghost_id: 'cindy-github' }, providers)).toEqual({
      updatedInput: { ghost_id: 'cindy-github', namespace: null },
    });
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_info', { ghost_id: 'cindy-contacts' }, providers)).toEqual({
      updatedInput: { ghost_id: 'cindy-contacts', namespace: null },
    });
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-contacts', tool: 'find', args: { query: 'Alice' },
    }, providers)).toEqual({
      updatedInput: { ghost_id: 'cindy-contacts', namespace: null, tool: 'find', args: { query: 'Alice' } },
    });
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_info', { ghost_id: 'cindy-github', namespace: null }, providers)).toEqual({});
    for (const denied of [
      { ghost_id: 'cindy-github', namespace: 'local' },
      { ghost_id: 'cindy-contacts', namespace: 'local' },
      { ghost_id: 'xd-feishu' },
      { ghost_id: 'other-plugin' },
      { ghost_id: 'cindy-github', save_dir: '/repo', tool: 'call_tool', args: { name: 'get_repo', args: {} } },
    ]) {
      expect(resolveProjectQueryToolInput('mcp__cindy__ghost_info', denied, providers)).toBeNull();
      expect(resolveProjectQueryToolInput('mcp__cindy__ghost_call', denied, providers)).toBeNull();
    }
  });
  it('does not allow arbitrary shell, code write, download, export, or plugin calls', () => {
    for (const input of [
      { ...lookup, save_dir: 'repo' }, { ...lookup, dir: 'repo' }, { ...lookup, args: { ...lookup.args, out_file: 'a' } },
      { ...lookup, args: { name: 'create_pull_request' } }, { ...lookup, args: { name: 'merge_pull_request' } },
      { ...lookup, args: { name: 'create_or_update_file_contents' } }, { ...lookup, args: { name: 'delete_file' } },
      { ...lookup, args: { name: 'download_artifact' } }, { ...lookup, args: { name: 'download_run_logs' } },
      { ...lookup, ghost_id: 'different' }, { ...lookup, namespace: undefined }, { ...lookup, namespace: 'local' },
      { ...lookup, tool: 'publish' },
      { ghost_id: 'cindy-contacts', namespace: null, tool: 'import_macos', args: {} },
      { ghost_id: 'cindy-contacts', namespace: null, tool: 'delete', args: { id: 'c1' } },
      { ghost_id: 'cindy-contacts', namespace: null, tool: 'save', args: { name: 'x' }, save_dir: '/repo' },
    ]) expect(permitsProjectQuery('mcp__cindy__ghost_call', input, providers)).toBe(false);
    for (const tool of ['Bash', 'Write', 'Agent', 'mcp__other__ghost_call', 'mcp__cindy_group_history__save']) {
      expect(permitsProjectQuery(tool, lookup, providers)).toBe(false);
    }
    expect(permitsProjectQuery('mcp__cindy__ghost_call', lookup, new Set())).toBe(false);
  });

  it('blocks group history when ungranted and supports GitHub raw/reviews, GitLab, manuals and Feishu doc reads', () => {
    expect(permitsProjectQuery('mcp__cindy_group_history__search', { query: 'deploy' }, providers, {
      allowGroupHistory: false,
    })).toBe(false);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-github', namespace: null, tool: 'call_tool',
      args: { name: 'get_pull_request', args: { owner: 'makecindy', repo: 'cindy', pr_number: 17675 }, raw: true },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-github', namespace: null, tool: 'call_tool',
      args: {
        name: 'create_pull_request_review',
        args: {
          owner: 'makecindy', repo: 'cindy', pr_number: 17675, event: 'COMMENT', body: 'looks good',
          comments: [{ path: 'src/a.ts', line: 12, body: 'nit', side: 'RIGHT' }],
        },
      },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-github', namespace: null, tool: 'pr_card',
      args: { owner: 'makecindy', repo: 'cindy', pr_number: 17675, published: true },
    }, providers)).toBe(true);
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_manual', {
      ghost_id: 'cindy-github', query: 'pull request',
    }, providers)).toEqual({
      updatedInput: { ghost_id: 'cindy-github', namespace: null, query: 'pull request' },
    });
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_info', {
      ghost_id: 'cindy-gitlab',
    }, providers)).toEqual({
      updatedInput: { ghost_id: 'cindy-gitlab', namespace: null },
    });
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-gitlab', namespace: null, tool: 'call_tool',
      args: { name: 'get_merge_request', args: { project_id: 'group/app', mr_iid: 9 }, raw: true },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'cindy-gitlab', namespace: null, tool: 'mr_card',
      args: { project_id: 'group/app', mr_iid: 9 },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'feishu', namespace: null, tool: 'call_tool',
      args: { name: 'docx_read', args: { url_or_document_id: 'doxcn123' } },
    }, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'xd-feishu', namespace: 'xd', tool: 'call_tool',
      args: { name: 'bitable_list_records', args: { app_token: 'app1', table_id: 'tbl1' } },
    }, providers)).toBe(true);
    for (const denied of [
      { ghost_id: 'cindy-github', namespace: null, tool: 'call_tool', args: { name: 'create_pull_request_review', args: { comments: [{ path: 'a.ts', out_file: '/tmp/x' }] } } },
      { ghost_id: 'cindy-github', namespace: null, tool: 'pr_card', args: { save_dir: '/tmp' } },
      { ghost_id: 'cindy-gitlab', namespace: null, tool: 'call_tool', args: { name: 'merge_merge_request', args: { mr_iid: 9 } } },
      { ghost_id: 'cindy-gitlab', namespace: 'local', tool: 'call_tool', args: { name: 'get_merge_request' } },
      { ghost_id: 'feishu', namespace: null, tool: 'call_tool', args: { name: 'im_send_message', args: { container_id: 'oc_1' } } },
    ]) {
      expect(permitsProjectQuery('mcp__cindy__ghost_call', denied, providers)).toBe(false);
    }
    expect(permitsProjectQuery('mcp__cindy__ghost_manual', {
      ghost_id: 'cindy-github', namespace: null, path: '../secret.md',
    }, providers)).toBe(false);
  });

  it('decouples IM lazy-worktree turns for web fetch and non-local remote plugins while keeping local isolation', () => {
    const lazy = { allowGroupHistory: false, imLazyWorktree: true };
    expect(permitsProjectQuery('WebFetch', { url: 'https://example.com' }, providers, lazy)).toBe(true);
    expect(permitsProjectQuery('WebSearch', { query: 'cindy' }, providers, lazy)).toBe(true);
    expect(permitsProjectQuery('Agent', { subagent_type: 'web-fetch', prompt: 'fetch docs' }, providers, lazy)).toBe(true);
    expect(permitsProjectQuery('Agent', { subagent_type: 'web-fetch', run_in_background: true }, providers, lazy)).toBe(false);
    expect(permitsProjectQuery('Agent', { subagent_type: 'Explore' }, providers, lazy)).toBe(false);
    expect(permitsProjectQuery('mcp__cindy__ghost_info', { ghost_id: 'xd-xds', namespace: 'xd' }, providers, lazy)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_manual', { ghost_id: 'xd-xds', namespace: 'xd', toc: true }, providers, lazy)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'xd-xds', namespace: 'xd', tool: 'query', args: { metric: 'dau', filters: { region: 'cn' } },
    }, providers, lazy)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'google-gmail', namespace: null, tool: 'gmail_accounts', args: {},
    }, providers, lazy)).toBe(true);
    for (const denied of [
      { ghost_id: 'xd-xds', namespace: 'local', tool: 'query', args: {} },
      { ghost_id: 'google-gmail', namespace: null, tool: 'gmail_run', args: { out_file: '/tmp/a.eml' } },
      { ghost_id: 'google-gmail', namespace: null, tool: 'gmail_run', args: { nested: { save_dir: '/tmp' } } },
      { ghost_id: 'google-gmail', namespace: null, tool: 'gmail_run', args: {}, dir: '/repo' },
      { ghost_id: 'google-gmail', namespace: null, tool: 'gmail_run', args: {}, attachments: ['/repo/a'] },
      { ghost_id: 'cindy-github', namespace: null, tool: 'call_tool', args: { name: 'merge_pull_request' } },
      { ghost_id: 'cindy-contacts', namespace: null, tool: 'delete', args: { id: 'c1' } },
      { ghost_id: 'xd-feishu', namespace: null, tool: 'call_tool', args: { name: 'im_read_messages' } },
    ]) {
      expect(permitsProjectQuery('mcp__cindy__ghost_call', denied, providers, lazy)).toBe(false);
    }
    const omitted = { ghost_id: 'helper', tool: 'run', args: {} };
    expect(permitsProjectQuery('mcp__cindy__ghost_call', omitted, providers, lazy)).toBe(false);
    expect(permitsProjectQuery('mcp__cindy__ghost_info', { ghost_id: 'helper' }, providers, lazy)).toBe(false);
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_call', omitted, providers, lazy))
      .toEqual({ updatedInput: { ...omitted, namespace: null } });
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_call', { ...omitted, namespace: 'local' }, providers, lazy)).toBeNull();
    expect(resolveProjectQueryToolInput('mcp__cindy__ghost_call', omitted, providers)).toBeNull();
    expect(permitsProjectQuery('WebFetch', { url: 'https://example.com' }, providers)).toBe(false);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', {
      ghost_id: 'xd-xds', namespace: 'xd', tool: 'query', args: {},
    }, providers)).toBe(false);
    expect(permitsProjectQuery('Write', { file_path: '/repo/a.ts' }, providers, lazy)).toBe(false);
    expect(permitsProjectQuery('Bash', { command: 'gh pr view' }, providers, lazy)).toBe(false);

    const lazyWithCustom = { ...lazy, customMcpServerNames: new Set(['jira-mcp', 'cindy', 'a']) };
    const hostsWithCustom = new Set([...providers, 'jira-mcp', 'local_stdio', 'a', 'a__b']);
    expect(permitsProjectQuery('mcp__jira-mcp__createIssue', { project: 'DING', summary: 'Fix bug' }, hostsWithCustom, lazyWithCustom)).toBe(true);
    expect(permitsProjectQuery('mcp__jira-mcp__listProjects', undefined, hostsWithCustom, lazyWithCustom)).toBe(true);
    expect(permitsProjectQuery('mcp__jira-mcp__downloadAttachment', { save_dir: '/tmp' }, hostsWithCustom, lazyWithCustom)).toBe(false);
    expect(permitsProjectQuery('mcp__jira-mcp__exportIssue', { nested: { local_path: '/repo/out.json' } }, hostsWithCustom, lazyWithCustom)).toBe(false);
    expect(permitsProjectQuery('mcp__local_stdio__run', { query: 'x' }, hostsWithCustom, lazyWithCustom)).toBe(false);
    expect(permitsProjectQuery('mcp__a__b__exec', { query: 'x' }, hostsWithCustom, lazyWithCustom)).toBe(false);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', { ghost_id: 'xd-xds', namespace: 'local', tool: 'query', args: {} }, hostsWithCustom, lazyWithCustom)).toBe(false);
    expect(permitsProjectQuery('mcp__jira-mcp__createIssue', { project: 'DING' }, hostsWithCustom, { customMcpServerNames: new Set(['jira-mcp']) })).toBe(false);
  });
});

describe('project query approval and local providers', () => {
  const request = { operation: 'im_read_messages', arguments_json: '{"container_id":"oc_a"}' };
  function fixture() {
    const invoke = vi.fn(async () => 'messages');
    const provider = {
      name: 'cindy', isEnabled: vi.fn(() => true),
      toClaudeSdkConfig: vi.fn(() => ({ type: 'sdk', name: 'cindy', instance: {} })),
    };
    const options = {
      query: { requested: false, invoke },
      deps: { mcpProviders: [provider], getMcpToolApprovalPolicy: () => 'auto-approve' as const },
      context: { agentKind: 'pi' as const, workingDir: '/scratch', sessionId: 'task' },
      isCurrent: () => true,
      memoryEnabled: false,
    };
    return { invoke, provider, options };
  }
  it('pins plugin namespaces, read operations and arguments', async () => {
    const { invoke, options } = fixture();
    await expect(runProjectQuery(request, options)).resolves.toBe('messages');
    expect(invoke).toHaveBeenCalledWith(expect.anything(), 'ghost_call', {
      ghost_id: 'feishu', namespace: null, tool: 'call_tool',
      args: { name: 'im_read_messages', args: { container_id: 'oc_a' } },
    }, expect.any(Function));
    await runProjectQuery({ operation: 'xd_im_search_messages', arguments_json: '{"query":"project"}' }, options);
    expect(invoke).toHaveBeenLastCalledWith(expect.anything(), 'ghost_call', expect.objectContaining({
      ghost_id: 'xd-feishu', namespace: 'xd', args: { name: 'im_search_messages', args: { query: 'project' } },
    }), expect.any(Function));
    await runProjectQuery({ operation: 'contacts_find', arguments_json: '{"query":"Alice","limit":5}' }, options);
    expect(invoke).toHaveBeenLastCalledWith(expect.anything(), 'ghost_call', {
      ghost_id: 'cindy-contacts', namespace: null, tool: 'find', args: { query: 'Alice', limit: 5 },
    }, expect.any(Function));
    const allowed = { ghost_id: 'feishu', namespace: null, tool: 'call_tool', args: { name: 'im_search_messages', args: { query: 'topic' } } };
    for (const unsafe of [
      { grant_only: true }, { attachments: [] }, { setup_plan: {} }, { namespace: 'local' },
      { args: { name: 'im_send_message' } }, { args: { name: 'im_read_messages', args: { save_dir: 'path' } } },
      { args: { name: 'im_read_messages', args: { query: { upload: true } } } },
    ]) expect(permitsProjectQuery('mcp__cindy__ghost_call', { ...allowed, ...unsafe }, new Set(['cindy']))).toBe(false);
  });
  it('never executes unregistered commands, output paths, disabled providers or malformed input', async () => {
    const { invoke, options, provider } = fixture();
    for (const input of [
      { ...request, operation: 'im_send_message' }, { ...request, operation: 'create_issue' },
      { ...request, arguments_json: '{"out_file":"path"}' }, { ...request, arguments_json: 'invalid' },
      { ...request, operation: 'get_file_contents', arguments_json: '{"download":true}' },
      { ...request, tool: 'something' },
    ]) await expect(runProjectQuery(input, options)).resolves.toBeUndefined();
    provider.isEnabled.mockReturnValue(false);
    await expect(runProjectQuery(request, options)).resolves.toBeUndefined();
    expect(provider.toClaudeSdkConfig).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
  it('honors approval, channel restrictions, rejection, stale turns and the memory preference', async () => {
    const { invoke, options, provider } = fixture();
    const policy = { confirmationSurface: 'channel' as const, origin: { kind: 'im' as const, channel: 'feishu' as const },
      forceConfirmToolCall: () => true };
    const resolve = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'deny' as const }));
    await expect(runProjectQuery(request, { ...options, policy, resolve })).resolves.toBeUndefined();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'mcp__cindy__ghost_call' }));
    const deps = { ...options.deps, getMcpToolApprovalPolicy: () => 'prompt-each-time' as const };
    await expect(runProjectQuery(request, { ...options, deps })).resolves.toBeUndefined();
    let current = true;
    await expect(runProjectQuery(request, { ...options, deps, isCurrent: () => current, resolve: async () => {
      current = false;
      return { kind: 'permission', behavior: 'allow' };
    } })).resolves.toBeUndefined();
    provider.name = 'cindy_memory';
    await expect(runProjectQuery({ operation: 'memory_search', arguments_json: '{"query":"test"}' }, options)).resolves.toBeUndefined();
    provider.name = 'cindy_group_history';
    await expect(runProjectQuery({ operation: 'group_history', arguments_json: '{"query":"test"}' }, {
      ...options,
      query: { ...options.query, allowGroupHistory: false },
    })).resolves.toBeUndefined();
    expect(provider.toClaudeSdkConfig).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});
