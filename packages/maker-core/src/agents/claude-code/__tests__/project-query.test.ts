import { describe, expect, it, vi } from 'vitest';
import { permitsProjectQuery, runProjectQuery } from '../../shared/project-query';

describe('project queries', () => {
  const providers = new Set(['cindy', 'cindy_group_history', 'cindy_memory']);
  const lookup = { ghost_id: 'cindy-github', namespace: null, tool: 'call_tool', args: { name: 'get_pull_request', args: { pr_number: 42 } } };
  it('allows scoped history and repository lookups', () => {
    expect(permitsProjectQuery('mcp__cindy_group_history__search', {}, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy__ghost_call', lookup, providers)).toBe(true);
    expect(permitsProjectQuery('mcp__cindy_memory__call_tool', { name: 'memory_read' }, providers)).toBe(true);
  });
  it('does not allow arbitrary shell, write, download, export, or plugin calls', () => {
    for (const input of [
      { ...lookup, save_dir: 'repo' }, { ...lookup, args: { ...lookup.args, out_file: 'a' } },
      { ...lookup, args: { name: 'create_pull_request' } }, { ...lookup, ghost_id: 'different' },
      { ...lookup, namespace: undefined }, { ...lookup, namespace: 'local' }, { ...lookup, tool: 'publish' },
    ]) expect(permitsProjectQuery('mcp__cindy__ghost_call', input, providers)).toBe(false);
    for (const tool of ['Bash', 'Write', 'Agent', 'mcp__other__ghost_call', 'mcp__cindy_group_history__save']) {
      expect(permitsProjectQuery(tool, lookup, providers)).toBe(false);
    }
    expect(permitsProjectQuery('mcp__cindy__ghost_call', lookup, new Set())).toBe(false);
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
    expect(provider.toClaudeSdkConfig).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});
