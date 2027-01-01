import { runProjectQuery } from '../project-query.js';
import { describe, it, expect, vi } from 'vitest';
import { businessOperations, parseBusinessQuery } from '../project-business';
import type { AgentKind, EngineKind } from '../../../types/common.js';

describe('project business queries', () => {
  it('maps browser reads to the local built-in MCP without exposing navigation or page commands', () => {
    const url = 'https://developer.mozilla.org/en-US/docs/Web';
    expect(parseBusinessQuery('browser_status', {})?.toolParams).toEqual({ name: 'browser', args: { action: 'status' } });
    expect(parseBusinessQuery('browser_read', { url, offset: 200 })).toEqual({
      serverName: 'cindy_browser', toolName: 'call_tool',
      toolParams: { name: 'browser', args: { action: 'read', url, offset: 200 } },
    });
    for (const extra of [
      { action: 'act' }, { targetId: 'tab' }, { profile: 'local' }, { steps: [{}] }, { selector: 'input' },
      { pages: [] }, { save_dir: 'out' }, { offset: -1 }, { maxChars: 50000 }, { request: { kind: 'click' } },
    ]) expect(parseBusinessQuery('browser_read', { url, ...extra })).toBeUndefined();
  });

  it('does not allow local addresses, URL confusion, non-HTTPS schemes or query-based navigation', () => {
    for (const url of [
      'file:///etc/config', 'javascript:void(0)', 'http://docs.github.com/', 'https://localhost/',
      'https://127.0.0.1/', 'https://docs.github.com@other.example/', 'https://other.example@docs.github.com/',
      'https://docs.github.com.example.org/', 'https://docs.github.com/redirect?to=file:///tmp',
      'https://docs.github.com:9000/', 'https://docs.github.com/../not-docs', 'https://docs.github.com/\\foo',
      'https://docs.github.com/%2F%2Fexample.com', 'https://docs.github.com/#other',
    ]) expect(parseBusinessQuery('browser_read', { url })).toBeUndefined();
  });

  it('binds the plugin identity and forbids payloads enabling downloads or tool forwarding', () => {
    const doc = { document_id: 'doc123' };
    expect(parseBusinessQuery('docx_read', doc)).toEqual({
      serverName: 'cindy', toolName: 'ghost_call', toolParams: { ghost_id: 'feishu', namespace: null,
        tool: 'call_tool', args: { name: 'docx_read', args: { ...doc, max_images: 0 } } },
    });
    expect(parseBusinessQuery('xd_wiki_read', { node_id: 'node1' })?.toolParams).toMatchObject({
      ghost_id: 'xd-feishu', namespace: 'xd', args: { name: 'wiki_read', args: { max_images: 0 } },
    });
    for (const extra of [
      { namespace: 'local' }, { ghost_id: 'other' }, { args: {} }, { setup_plan: {} }, { grant_only: true },
      { max_images: 1 }, { save_dir: '/repo' }, { out_file: 'out' }, { document_id: '/repo' }, { attachments: [] },
    ]) expect(parseBusinessQuery('docx_read', { ...doc, ...extra })).toBeUndefined();
    for (const op of ['constructor', '__proto__', 'browser_act', 'browser_eval', 'xd_xd_docx_read', 'sheet_write_range', 'ghost_call']) {
      expect(businessOperations).not.toContain(op);
      expect(parseBusinessQuery(op, {})).toBeUndefined();
    }
  });

  it('validates Feishu docs, wiki, sheet and bitable arguments independently', () => {
    expect(parseBusinessQuery('docx_search_blocks', { url_or_document_id: 'https://org.feishu.cn/docx/id', keyword: 't' })).toBeDefined();
    expect(parseBusinessQuery('docx_read_outline', { url_or_document_id: 'https://org.feishu.cn.other/docx/id' })).toBeUndefined();
    expect(parseBusinessQuery('wiki_list_children', { space_id: 's', node_id: 'n' })).toBeDefined();
    expect(parseBusinessQuery('sheet_read_range', { spreadsheet: 's', range: 'A1:D20' })).toBeDefined();
    expect(parseBusinessQuery('sheet_read_range', { spreadsheet: 's', range: '../x' })).toBeUndefined();
    expect(parseBusinessQuery('bitable_list_records', { app_token: 'a', table_id: 't', page_size: 20 })).toBeDefined();
    expect(parseBusinessQuery('bitable_list_records', { app_token: 'a', table_id: 't', page_size: 1000 })).toBeUndefined();
  });
});

describe('project query engine routing', () => {
  it('routes all EngineKind branches explicitly and fails closed for ACP', async () => {
    const innerParams = { ghost_id: 'cindy-github', namespace: null, tool: 'list_tools', args: {} };
    for (const [agentKind, expectedResult, expectedTool, expectedParams] of [
      ['codex', 'ok', 'call_tool', { name: 'ghost_call', args: innerParams }],
      ['claude-code', 'ok', 'ghost_call', innerParams],
      ['pi', 'ok', 'ghost_call', innerParams],
      ['acp', undefined, null, null],
    ] as const) {
      const invoke = vi.fn(async () => 'ok');
      const toClaudeSdkConfig = vi.fn(() => ({ type: 'sdk', name: 'cindy', instance: {} }));
      const engineKind: EngineKind = agentKind;
      const result = await runProjectQuery({ operation: 'github_list_tools', arguments_json: '{}' }, {
        context: { sessionId: 's', agentKind: engineKind as AgentKind, workingDir: '/repo' },
        query: { requested: false, invoke },
        deps: {
          getMcpToolApprovalPolicy: () => 'auto-approve',
          mcpProviders: [{
            name: 'cindy', capability: { source: 'builtin', title: 'Cindy', description: 'List plugin tools' },
            toClaudeSdkConfig,
          }],
        },
        memoryEnabled: false,
        isCurrent: () => true,
      });
      expect(result).toBe(expectedResult);
      if (expectedTool) {
        expect(toClaudeSdkConfig).toHaveBeenCalledTimes(1);
        expect(invoke).toHaveBeenCalledWith(expect.anything(), expectedTool, expectedParams, expect.anything());
      } else {
        expect(toClaudeSdkConfig).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalled();
      }
    }
  });

  it('keeps non-cindy MCP calls direct for Codex', async () => {
    const invoke = vi.fn(async () => 'ok');
    const result = await runProjectQuery({ operation: 'group_history', arguments_json: JSON.stringify({ query: 'release' }) }, {
      context: { sessionId: 's', agentKind: 'codex', workingDir: '/repo' },
      query: { requested: false, invoke },
      deps: {
        getMcpToolApprovalPolicy: () => 'auto-approve',
        mcpProviders: [{
          name: 'cindy_group_history', capability: { source: 'builtin', title: 'Group history', description: 'Search group messages' },
          toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy_group_history', instance: {} }),
        }],
      },
      memoryEnabled: false,
      isCurrent: () => true,
    });
    expect(result).toBe('ok');
    expect(invoke).toHaveBeenCalledWith(
      expect.anything(),
      'search',
      { query: 'release' },
      expect.anything(),
    );
  });
});

describe('ordinary project attachment approval', () => {
  it.each(['allow', 'deny', 'modified', 'stopped', 'unsupported'])('respects %s before writing an attachment', async answer => {
    const input = { operation: 'snapshot_document', arguments_json: JSON.stringify({ format: 'md', content: 'notes' }) };
    const document = vi.fn(async () => 'file');
    let active = true;
    const result = await runProjectQuery(input, {
      context: { sessionId: 'query', agentKind: 'codex', workingDir: '/reserved' },
      query: { requested: false, invoke: vi.fn(), snapshot: {
        commit: 'b'.repeat(40), activate: vi.fn(), read: vi.fn(), document,
      } },
      resolve: answer === 'unsupported' ? undefined : async () => {
        if (answer === 'stopped') active = false;
        return answer === 'deny' ? { kind: 'permission', behavior: 'deny', message: 'no' }
          : { kind: 'permission', behavior: 'allow', updatedInput: answer === 'modified' ? { path: 'forbidden' } : input };
      },
      deps: {}, memoryEnabled: false, isCurrent: () => active,
    });
    expect(result).toBe(answer === 'allow' ? 'file' : undefined);
    expect(document).toHaveBeenCalledTimes(answer === 'allow' ? 1 : 0);
  });
});

describe('snapshot browser reads', () => {
  const rejected = { error: 'This read-only snapshot does not support reading that URL. The request was not sent to the website.' };
  async function read(args: object, state = 'available') {
    const invoke = vi.fn(async () => {
      if (state === 'visit failed') return 'Website returned 404';
      return 'Page text';
    });
    const result = await runProjectQuery({ operation: 'browser_read', arguments_json: JSON.stringify(args) }, {
      context: { sessionId: 's', agentKind: 'codex', workingDir: '/repo' },
      query: { requested: false, invoke, snapshot: { commit: 'b'.repeat(40), activate: vi.fn(), read: vi.fn() } },
      deps: {
        getMcpToolApprovalPolicy: () => state === 'denied' ? 'prompt' : 'auto-approve',
        mcpProviders: state === 'missing' ? [] : [{
          name: 'cindy_browser', capability: { source: 'builtin', title: 'Browser', description: 'Read pages' },
          isEnabled: () => state !== 'disabled',
          toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy_browser', instance: {} }),
        }],
      },
      resolve: async () => ({ kind: 'permission', behavior: 'deny', message: 'denied' }),
      memoryEnabled: false,
      isCurrent: () => state !== 'stopped',
    });
    return { result, calls: invoke.mock.calls.length };
  }

  it.each([
    'https://example.org/', 'http://docs.github.com/', 'https://docs.github.com/?q=search', 'https://docs.github.com/#section',
  ])('explains the URL rejection before invoking the browser for %s', async url => {
    expect(await read({ url })).toEqual({ result: rejected, calls: 0 });
  });

  it.each(['docs.github.com', 'developer.mozilla.org', 'docs.python.org', 'react.dev', 'nodejs.org', 'git-scm.com'])(
    'invokes the browser for %s', async host => {
      expect(await read({ url: 'https://' + host + '/' })).toEqual({ result: 'Page text', calls: 1 });
    },
  );

  it.each(['missing', 'disabled', 'stopped'])('preserves unavailability when %s', async state => {
    expect(await read({ url: 'https://example.org/' }, state)).toEqual({ result: undefined, calls: 0 });
  });

  it('preserves invalid argument, approval denial and browser error outcomes', async () => {
    const url = 'https://docs.github.com/';
    expect(await read({ url: 'https://example.org/', offset: -1 })).toEqual({ result: undefined, calls: 0 });
    expect(await read({ url: 12 })).toEqual({ result: undefined, calls: 0 });
    expect(await read({ url }, 'denied')).toEqual({ result: undefined, calls: 0 });
    expect(await read({ url }, 'visit failed')).toEqual({ result: 'Website returned 404', calls: 1 });
  });
});
