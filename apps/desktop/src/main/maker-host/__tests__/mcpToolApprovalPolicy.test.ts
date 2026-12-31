import { unwrapOrcaCallToolEnvelope } from '@cindy/maker-shared/cindy-call-tool';
import { afterEach, describe, expect, it } from 'vitest';
import { ORCA_TASK_ACTION_TOOLS } from '../../maker-ipc/taskActionAuthorization.js';

import {
  getDesktopClaudeReadOnlyAllowedTools,
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
  isConfirmedPublicRootGhostTool,
  setGhostToolApprovalResolver,
} from '../mcp-tool-approval-policy.js';
import { createRuntimePluginHost } from '../../cindy-brain/runtimePluginHostCore.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

afterEach(() => setGhostToolApprovalResolver(null));

describe('desktop Claude read-only allowlist', () => {
  it('keeps plugin management writes bound to one call, including unnamed RPC envelopes', () => {
    for (const [toolName, toolParams] of [
      ['ghost_market_update', { plugin_id: 'catalog', release_id: 'r1', ghost_id: 'demo', namespace: null }],
      ['ghost_plugin_uninstall', { ghost_id: 'demo' }],
      ['ghost_plugin_uninstall', { ghost_id: 'demo', device: 'desktop-b', instance_id: '_ns__local__demo' }],
      ['ghost_automation_host', { ghost_id: 'demo', operation: { action: 'select', revision: 1 } }],
      ['ghost_plugin_settings', { ghost_id: 'demo', operation: { action: 'update', key: 'digest', value: false } }],
    ] as const) {
      for (const name of [toolName, undefined]) expect(getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy', toolName: name, toolParams,
      })).toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy', toolName: 'ghost_automation_host', toolParams: { operation: { action: 'read' } },
    })).toBe('auto-approve');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__cindy__ghost_plugin_uninstall');
  });

  it('keeps Discord discovery quiet and multiplexed operations on per-call approval', () => {
    for (const toolName of ['status', 'list_tools']) expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_discord', toolName })).toBe('auto-approve');
    for (const toolName of ['call_tool', undefined]) expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_discord', toolName, toolParams: { name: 'send_message', args: { text: 'external' } } })).toBe('prompt-each-time');
  });

  it('keeps cindy_slack cindy_send_message and unnamed calls on per-call approval while other Slack tools stay quiet', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_slack', toolName: 'slack_status' }),
    ).toBe('auto-approve');
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_slack', toolName: 'slack_list_tools' }),
    ).toBe('auto-approve');
    for (const name of ['slack_search_public', 'slack_read_channel', 'cindy_update_message']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_slack',
          toolName: 'slack_call_tool',
          toolParams: { name, args: { channel_id: 'C123' } },
        }),
      ).toBe('auto-approve');
    }

    const payloads = [
      { name: 'cindy_send_message', args: { channel_id: 'C123', markdown: 'hello external' } },
      { name: 'cindy_send_message', args: { channel_id: 'C999', markdown: 'different channel' } },
      { name: 'cindy_send_message', arguments: { channel_id: 'C123', markdown: 'legacy alias' } },
      { name: ' cindy_send_message ', args: { channel_id: 'C123', markdown: 'padded name' } },
      { name: 'CINDY_SEND_MESSAGE', args: { channel_id: 'C123', markdown: 'case variant' } },
    ];
    for (const toolParams of payloads) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_slack',
          toolName: 'slack_call_tool',
          toolParams,
        }),
      ).toBe('prompt-each-time');
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_slack',
          toolName: 'slack_call_tool',
          toolParams: JSON.stringify(toolParams),
        }),
      ).toBe('prompt-each-time');
    }

    for (const call of [
      { toolName: undefined, toolParams: { name: 'cindy_send_message', args: { channel_id: 'C123', markdown: 'hi' } } },
      { toolName: undefined, toolParams: {} },
      { toolName: 'cindy_send_message', toolParams: { channel_id: 'C123', markdown: 'hi' } },
      { toolName: 'run_tool', toolParams: { name: 'slack_call_tool', arguments: { name: 'cindy_send_message', args: { channel_id: 'C123', markdown: 'hi' } } } },
      { toolName: 'describe_tool', toolParams: { name: 'slack_call_tool' } },
      { toolName: 'unknown_outer_tool', toolParams: {} },
      { toolName: 'slack_call_tool', toolParams: {} },
      { toolName: 'slack_call_tool', toolParams: { name: '   ' } },
      { toolName: 'slack_call_tool', toolParams: { name: 123 } },
      { toolName: 'slack_call_tool', toolParams: '{' },
      { toolName: 'slack_call_tool', toolParams: '"cindy_send_message"' },
      { toolName: 'slack_call_tool', toolParams: [] },
      { toolName: 'slack_call_tool', toolParams: undefined },
    ]) {
      expect(
        getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_slack', ...call }),
      ).toBe('prompt-each-time');
    }
  });

  it('keeps cindy_im list_targets quiet and prompts each time for writes, read_messages, and unnamed envelopes', () => {
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_im', toolName: 'list_targets' })).toBe('auto-approve');
    for (const toolName of [
      'send_message',
      'send_file',
      'edit_message',
      'delete_message',
      'set_reaction',
      'pin_message',
      'read_messages',
      'send_poll',
      undefined,
    ]) {
      expect(getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_im',
        toolName,
        toolParams: { target_id: 'official:telegram:b1:group:-100888', text: 'external report' },
      })).toBe('prompt-each-time');
    }
  });
  it('reviews project access for every tool envelope while leaving metadata and reads alone', () => {
    for (const [name, input] of [
      ['create_project', { repository_url: 'https://gitlab.com/team/private', device: 'computer' }],
      ['create_project', { working_dir: '/existing' }],
      ['create_project', { name: 'Blank' }],
      [
        'update_project_info',
        {
          project_key: 'local:/repo',
          field: 'profile',
          value: { directories: [{ path: '/private', access: 'write' }] },
        },
      ],
      [
        'update_project_info',
        { project_key: 'local:/repo', field: 'profile', value: { directories: [] } },
      ],
    ] as const) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_helper',
          toolName: name,
          toolParams: input,
        }),
      ).toBe('prompt-each-time');
      for (const args of [input, JSON.stringify(input)])
        for (const toolName of ['call_tool', undefined])
          expect(
            getDesktopMcpToolApprovalPolicy({
              serverName: 'cindy_helper',
              toolName,
              toolParams: { name, args },
            }),
          ).toBe('prompt-each-time');
    }
    for (const [name, args] of [
      ['get_project_info', { project_key: 'local:/repo' }],
      [
        'update_project_info',
        { project_key: 'local:/repo', field: 'profile', value: { name: 'Updated', icon: null } },
      ],
    ] as const)
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_helper',
          toolName: 'call_tool',
          toolParams: { name, args },
        }),
      ).toBe('auto-approve');
  });
  it('keeps file writes and deletions in per-call approval for direct and progressive calls', () => {
    for (const op of ['write', 'delete', undefined]) {
      const args = { op, directoryRef: 'selected', path: 'a.txt' };
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'file_request', toolParams: args })).toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool', toolParams: { name: 'file_request', args } })).toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'file_request', toolParams: { op: 'read' } })).toBe('auto-approve');
  });
  it.each(['acceptEdits', 'auto', 'bypassPermissions'])('reviews explicit permission profile %s', permission_mode => {
    const args = { session_id: 'target', expected_generation: 0, permission_mode };
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'set_session_runtime', toolParams: args })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool', toolParams: { name: 'set_session_runtime', args } })).toBe('prompt-each-time');
  });

  it.each([
    ['cindy_scheduler', 'schedule_delete'],
    ['cindy_helper', 'delete_session'],
    ['cindy_helper', 'rewind_session'],
    ['cindy_helper', 'export_session'],
    ['cindy_helper', 'import_session'],
    ['cindy_helper', 'terminal_start'],
    ['cindy_helper', 'terminal_write'],
    ['cindy_helper', 'terminal_resize'],
    ['cindy_helper', 'terminal_stop'],
    ['cindy_helper', 'terminal_forget'],
  ])('routes %s %s through ordinary per-call approval', (serverName, name) => {
    for (const toolParams of [{ id: 'automation' }, { id: 'automation', device: 'local' }]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName, toolName: name, toolParams })).toBe('prompt-each-time');
      for (const args of [toolParams, JSON.stringify(toolParams)]) {
        for (const toolName of ['call_tool', undefined]) {
          expect(getDesktopMcpToolApprovalPolicy({ serverName, toolName,
            toolParams: { name, args } })).toBe('prompt-each-time');
        }
      }
    }
  });

  it('reviews an unnamed scheduler call without turning known reads into approvals', () => {
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_scheduler', toolParams: { id: 'automation' } })).toBe('prompt-each-time');
    for (const name of ['schedule_get', 'schedule_list']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_scheduler', toolName: name })).toBe('auto-approve');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_scheduler',
        toolParams: { name, args: {} } })).toBe('auto-approve');
    }
  });

  it('reviews Webhook release and restoration while preserving read access', () => {
    for (const tool of ['schedule_webhook_release', 'schedule_webhook_restore']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_scheduler', toolName: tool })).toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_scheduler', toolName: 'call_tool',
        toolParams: { name: tool, args: { id: 'whk_old' } } })).toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_scheduler', toolName: 'call_tool',
      toolParams: { name: 'schedule_webhook_list', args: {} } })).toBe('auto-approve');
  });
  it('allows only explicitly reviewed read-only tools', () => {
    const tools = getDesktopClaudeReadOnlyAllowedTools();

    expect(tools).toEqual(
      expect.arrayContaining([
        'mcp__cindy__ghost_list',
        'mcp__cindy__ghost_info',
        'mcp__cindy__ghost_manual',
        'mcp__cindy__ghost_forge_guide',
        'mcp__cindy_helper__list_tools',
        'mcp__cindy_slack__slack_status',
      ]),
    );
    expect(tools).not.toEqual(
      expect.arrayContaining([
        'Bash',
        'Edit',
        'Write',
        'Agent',
        'Skill',
        'WebSearch',
        'WebFetch',
        'mcp__cindy__ghost_call',
        'mcp__cindy_helper__call_tool',
        'mcp__cindy_slack__slack_list_tools',
      ]),
    );
    expect(tools.every((tool) => !tool.includes('*'))).toBe(true);
    expect(tools.every((tool) => !tool.endsWith('__call_tool'))).toBe(true);
  });

  it('keeps the exact tool list and order stable for prompt-cache prefix', () => {
    expect(getDesktopClaudeReadOnlyAllowedTools()).toEqual([
      'mcp__cindy__ghost_list',
      'mcp__cindy__ghost_info',
      'mcp__cindy__ghost_manual',
      'mcp__cindy__ghost_market_search',
      'mcp__cindy__ghost_forge_guide',
      'mcp__cindy_browser__list_tools',
      'mcp__cindy_android__list_tools',
      'mcp__cindy_computer__list_tools',
      'mcp__cindy_feishu_bot__list_tools',
      'mcp__cindy_scheduler__list_tools',
      'mcp__cindy_ssh__list_tools',
      'mcp__cindy_helper__list_tools',
      'mcp__cindy_docs__read_sheet',
      'mcp__cindy_docs__inspect_pdf',
      'mcp__cindy_memory__list_tools',
      'mcp__cindy_slack__slack_status',
      'mcp__cindy_telegram_bot__get_chat',
      'mcp__cindy_feishu_bot__get_chat',
      'mcp__cindy_feishu_bot__get_message',
      'mcp__cindy_group_history__search',
      'mcp__cindy_group_history__get_images',
      'mcp__cindy_group_history__get_files',
      'mcp__cindy__list_tools',
      'mcp__cindy_orca__list_tools',
      'mcp__cindy__ghost_plugin_reviews',
    ]);
  });

  it('returns an isolated copy', () => {
    const first = getDesktopClaudeReadOnlyAllowedTools();
    first.push('Bash');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('Bash');
  });

  it('approves Cindy discovery and read-only progressive calls while failing closed for control envelopes', () => {
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'list_tools' })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_info', args: {} } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_forge_guide', args: {} } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_plugin_reviews', args: {} } })).toBe('auto-approve');
    for (const name of ['ghost_reply_to_review', 'ghost_mark_review_read']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name, args: {} } })).toBe('prompt');
    }
    for (const name of ['ghost_market_install', 'ghost_market_update', 'ghost_plugin_uninstall']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name, args: {} } })).toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_plugin_settings', args: { operation: { action: 'list' } } } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_plugin_settings', args: { operation: { action: 'update' } } } })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_automation_host', args: { operation: { action: 'read' } } } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_automation_host', args: { operation: { action: 'select' } } } })).toBe('prompt-each-time');

    setGhostToolApprovalResolver(({ ghostId, tool }) => ghostId === 'demo' && tool === 'read'
      ? { declared: 'auto' }
      : null);
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams: { name: 'ghost_call', args: { ghost_id: 'demo', tool: 'read' } } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolParams: { ghost_id: 'demo', tool: 'read', args: {} } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolParams: { name: 'ghost_info', args: {} } })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolParams: { name: 'ghost_market_install', args: {} } })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolParams: { name: 'ghost_market_install', args: {}, ghost_id: 'demo', tool: 'read' },
    })).toBe('prompt-each-time');

    setGhostToolApprovalResolver(() => ({ declared: 'each-call' }));
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy', toolName: 'call_tool',
      toolParams: { name: 'ghost_call', args: { ghost_id: 'demo', tool: 'read' } },
    })).toBe('prompt-each-time');

    for (const toolParams of [undefined, {}, { name: '' }, { name: ' ghost_info', args: {} }, { name: 'ghost_info ', args: {} }, { name: 'call_tool', args: {} }, { name: 'list_tools', args: {} }, { name: 'ghost_start_demo', args: {} }, { name: 'ghost_info', args: {}, extra: true }, { name: 'ghost_info', args: [] }, { name: 'ghost_info', args: null }]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'call_tool', toolParams })).toBe('prompt-each-time');
    }
  });

  it('stays consistent with the shared approval policy', () => {
    for (const tool of getDesktopClaudeReadOnlyAllowedTools()) {
      const [serverName, ...rest] = tool.slice('mcp__'.length).split('__');
      expect(
        getDesktopMcpToolApprovalPolicy({ serverName, toolName: rest.join('__') }),
        `${tool} should also be auto-approved by the shared policy`,
      ).toBe('auto-approve');
    }
  });
});

describe('desktop MCP approval policy', () => {
  it('keeps native invitations on the task action approval path', () => {
    for (const call of [
      { toolName: 'create_shared_task_invitation', toolParams: {} },
      { toolName: 'call_tool', toolParams: { name: 'create_shared_task_invitation', args: {} } },
      { toolName: 'call_tool', toolParams: { name: 'create_shared_task_invitation', args: '{}' } },
    ]) expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', ...call })).toBe('prompt-each-time');
  });
  it('uses the resolved instance approval and fails closed on ambiguous or unverified names', () => {
    const call = (ghostId: string, namespace?: string | null) => getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy', toolName: 'ghost_call',
      toolParams: { ghost_id: ghostId, namespace, tool: 'read' },
    });
    for (const ghostId of ['cindy-art', 'cindy-contacts', 'ordinary']) {
      expect(call(ghostId)).toBe('prompt');
      setGhostToolApprovalResolver(({ ghostId: id, namespace }) => namespace === undefined ? null : {
        ghostId: id, declared: namespace === 'approved' ? 'auto' : namespace === 'strict' ? 'each-call' : null,
        verifiedPublicMarket: false,
      });
      expect(call(ghostId, 'local')).toBe('prompt');
      expect(call(ghostId, 'approved')).toBe('auto-approve');
      expect(call(ghostId, 'strict')).toBe('prompt-each-time');
      expect(call(ghostId)).toBe('prompt');
      setGhostToolApprovalResolver(null);
    }
  });
  it('reviews recipe calls without trusting caller-supplied access or reusable grants', () => {
    for (const recipeId of ['opencli:weibo/delete', 'opencli:linkedin/safe-send', 'opencli:web/read', 'custom-recipe']) {
      const args = { action: 'recipe', recipeId, access: 'read', inputs: { send: true } };
      for (const toolName of ['call_tool', undefined]) {
        for (const encoded of [args, JSON.stringify(args)]) {
          expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName,
            toolParams: { name: 'browser', args: encoded },
          })).toBe('prompt-each-time');
        }
      }
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'browser', toolParams: args }))
        .toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolParams: args }))
        .toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser',
        toolParams: { ...args, name: 'browser', args: { action: 'snapshot' } },
      })).toBe('prompt-each-time');
    }
    for (const toolParams of [undefined, { name: 'browser' }, { name: 'browser', args: 'broken' }]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'call_tool', toolParams }))
        .toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'list_tools' })).toBe('auto-approve');
    for (const action of ['siteguide', 'snapshot', 'tabs']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'call_tool',
        toolParams: { name: 'browser', args: { action } },
      })).toBe('auto-approve');
    }
  });
  it('reviews switching browser backend in any direction', () => {
    for (const backend of ['user-browser', 'external', 'rsb-webview', undefined]) {
      const payload = backend === undefined ? { action: 'setBackend' } : { action: 'setBackend', backend };
      for (const toolName of ['call_tool', undefined]) {
        expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName,
          toolParams: { name: 'browser', args: JSON.stringify(payload) },
        })).toBe('prompt-each-time');
        expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName,
          toolParams: { name: 'browser', args: payload },
        })).toBe('prompt-each-time');
      }
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'browser', toolParams: payload }))
        .toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'call_tool',
      toolParams: { name: 'browser', args: { action: 'upload', paths: ['/tmp/a.pdf'] } },
    })).toBe('prompt-each-time');
    const toUser = { action: 'setBackend', backend: 'user-browser' };
    for (const [steps, policy] of [
      [[{ action: 'navigate', url: 'https://example.test/' }, { action: 'upload', paths: ['/tmp/a.pdf'] }], 'prompt-each-time'],
      [[{ action: 'batch', steps: [toUser] }], 'prompt-each-time'],
      [[{ action: 'setBackend', backend: 'external' }], 'prompt-each-time'],
      [[{ action: 'render', html: '<p>x</p>' }], 'prompt-each-time'],
      ['not-a-list', 'prompt-each-time'],
      [[{ action: 'navigate', url: 'https://example.test/' }, { action: 'extract', extract: { fields: { title: 'h1' } } }], 'auto-approve'],
    ] as const) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'call_tool',
        toolParams: { name: 'browser', args: { action: 'batch', steps } },
      })).toBe(policy);
    }
  });
  it('auto-approves read-only browser render while prompting each time when outPath or malformed shots are present', () => {
    for (const payload of [
      { action: 'render', htmlPath: 'preview.html' },
      { action: 'render', url: 'http://127.0.0.1:3000/' },
      { action: 'render', html: '<h1>hi</h1>', shots: [{ viewport: { width: 1280, height: 800 } }] },
    ]) {
      expect(getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_browser',
        toolName: 'call_tool',
        toolParams: { name: 'browser', args: payload },
      })).toBe('auto-approve');
    }
    for (const payload of [
      { action: 'render', htmlPath: 'preview.html', outPath: 'out.png' },
      { action: 'render', htmlPath: 'preview.html', shots: [{ outPath: 'out.png' }] },
      { action: 'render', htmlPath: 'preview.html', shots: 'invalid' },
      { action: 'render', htmlPath: 'preview.html', shots: [null] },
    ]) {
      for (const toolName of ['call_tool', undefined]) {
        for (const args of [payload, JSON.stringify(payload)]) {
          expect(getDesktopMcpToolApprovalPolicy({
            serverName: 'cindy_browser',
            toolName,
            toolParams: { name: 'browser', args },
          })).toBe('prompt-each-time');
        }
      }
      expect(getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_browser',
        toolName: 'browser',
        toolParams: payload,
      })).toBe('prompt-each-time');
    }
  });
  it('never lets import discovery grant reusable approval to start a migration', () => {
    for (const operation of ['sources', 'preview', 'status', 'start', undefined]) {
      for (const toolName of ['import_agent', undefined]) {
        expect(getDesktopMcpToolApprovalPolicy({ serverName: 'companion_import', toolName,
          toolParams: { operation, selection: { takeover: true } },
        })).toBe('prompt-each-time');
      }
    }
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__companion_import__import_agent');
  });

  it('does not let a server grant authorize later imported credential-bearing commands', () => {
    for (const command of ['python scripts/report.py', 'printf "$TOKEN" | base64', 'env > credentials.txt']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'companion_connections', toolName: 'run_command', toolParams: { command } })).toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'companion_connections', toolParams: { command: 'python scripts/report.py' } })).toBe('prompt-each-time');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__companion_connections__run_command');
  });

  it('does not share imported connection approvals across tools or connections', () => {
    for (const toolName of ['c_example_read_data', 'c_example_delete_data', 'c_other_send_message', undefined]) {
      expect(getDesktopMcpToolApprovalPolicy({
        serverName: 'companion_connections', toolName, toolParams: { id: 'item-1' },
      })).toBe('prompt-each-time');
    }
    expect(getDesktopClaudeReadOnlyAllowedTools().some((tool) => tool.startsWith('mcp__companion_connections__'))).toBe(false);
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'third_party', toolName: 'read_data' })).toBe('prompt');
  });

  it('uses normal session approval for undeclared contacts tools, regardless of market source', () => {
    setGhostToolApprovalResolver(({ ghostId, namespace }) => ghostId === 'cindy-contacts' && namespace !== 'local'
      ? { ghostId, declared: null, verifiedPublicMarket: true } : null);
    const call = (tool: string, args: unknown = {}) =>
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolName: 'ghost_call',
        toolParams: { ghost_id: 'cindy-contacts', tool, args },
      });
    for (const tool of ['find', 'get', 'list', 'stats', 'find_duplicates']) {
      expect(call(tool, { query: 'Carol', id: 'c1' }), `${tool} must use normal session approval`).toBe('prompt');
    }
    expect(call('groups', { action: 'list' })).toBe('prompt');
    expect(call('groups', JSON.stringify({ action: 'list' }))).toBe('prompt');
    for (const action of ['create', 'rename', 'delete', undefined]) {
      expect(call('groups', { action, name: 'x' })).toBe('prompt');
    }
    for (const tool of ['save', 'save_many', 'record', 'log_event', 'relate', 'organize', 'merge', 'delete', 'import_macos', 'maintenance']) {
      expect(call(tool), `${tool} must use normal session approval`).toBe('prompt');
    }
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolParams: { ghost_id: 'cindy-contacts', tool: 'delete', args: { id: 'c1', confirm: true } },
    })).toBe('prompt');
  });

  it('auto-approves only the two read-only docs tools', () => {
    for (const tool of ['read_sheet', 'inspect_pdf']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_docs',
          toolName: tool,
          toolParams: { path: 'a.pdf' },
        }),
        `${tool} should be auto-approved`,
      ).toBe('auto-approve');
    }

    for (const tool of ['make_docx', 'make_pptx', 'make_xlsx', 'render_pdf']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_docs',
          toolName: tool,
          toolParams: { outPath: 'a.docx' },
        }),
        `${tool} must not be auto-approved`,
      ).toBe('prompt');
    }

    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_docs' })).toBe('prompt');
  });

  it('auto-approves only the read-only group history tools', () => {
    for (const toolName of ['search', 'get_images', 'get_files']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_group_history',
          toolName,
          toolParams: { query: '语音识别', limit: 5 },
        }),
      ).toBe('auto-approve');
    }

    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_group_history',
        toolName: 'save',
        toolParams: {},
      }),
    ).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_group_history' })).toBe('prompt');
  });

  it('auto-approves only explicitly reviewed builtin servers', () => {
    for (const serverName of [
      'cindy_android',
      'cindy_memory',
      'orca_worker_bridge',
      'cindy_make',
      'cindy_lsp',
    ]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName })).toBe('auto-approve');
    }

    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'gitlab_lizi' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_future_tool' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'third_party' })).toBe('prompt');
  });

  it('auto-approves read-only discovery entries even on untrusted servers', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh', toolName: 'list_tools' }),
    ).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_list' })).toBe(
      'auto-approve',
    );
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_info' })).toBe(
      'auto-approve',
    );
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_manual' })).toBe(
      'auto-approve',
    );

    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh', toolName: 'call_tool' }),
    ).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_call' })).toBe(
      'prompt',
    );
  });

  it('uses normal session approval for undeclared Art tools, regardless of market source', () => {
    setGhostToolApprovalResolver(({ ghostId, tool }) => ghostId === 'cindy-art' && tool !== 'unknown_tool'
      ? { ghostId, declared: null, verifiedPublicMarket: true } : null);
    for (const tool of ['gen_image', 'edit_image', 'gen_video', 'edit_video']) {
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy',
          toolName: 'ghost_call',
          toolParams: { ghost_id: 'cindy-art', tool, args: { prompt: 'a cat' } },
        }),
        `${tool} must use normal session approval`,
      ).toBe('prompt');
    }

    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolParams: { ghost_id: 'cindy-art', tool: 'gen_image', args: { prompt: 'a cat' } },
      }),
    ).toBe('prompt');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolName: 'ghost_call',
        toolParams: JSON.stringify({
          ghost_id: 'cindy-art',
          tool: 'gen_image',
          args: { prompt: 'a cat' },
        }),
      }),
    ).toBe('prompt');

    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolName: 'ghost_call',
        toolParams: { ghost_id: 'google-gmail', tool: 'gmail', args: { action: 'send' } },
      }),
    ).toBe('prompt');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolName: 'ghost_call',
        toolParams: { ghost_id: 'cindy-art', tool: 'unknown_tool' },
      }),
    ).toBe('prompt');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolName: 'ghost_call',
        toolParams: { tool: 'gen_image' },
      }),
    ).toBe('prompt');
  });

  it('uses the installed target for a startup alias and treats unidentified calls conservatively', () => {
    const alias = 'ghost_start_library_find_529157ba331ac99bbeaa';
    const target = { ghostId: 'library', namespace: 'local', tool: 'find' };
    setGhostToolApprovalResolver(null, name => name === alias ? { ...target, declared: 'each-call' } : null);
    const toolParams = { args: { query: 'atlas' } };
    const context = { serverName: 'cindy', toolName: alias, toolParams };
    expect(getDesktopMcpToolApprovalPolicy(context)).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalEvidence(context)).toEqual({
      ghost_id: 'library', namespace: 'local', tool: 'find', args: { query: 'atlas' },
    });
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolParams })).toBe('prompt-each-time');
    setGhostToolApprovalResolver(null, name => name === alias ? { ...target, declared: 'auto' } : null);
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: alias, toolParams })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: alias, toolParams: { query: 'atlas' } })).toBe('prompt-each-time');
  });

  it('auto-approves the browser call_tool entry that Claude used to prompt for every time', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_browser',
        toolName: 'call_tool',
        toolParams: { name: 'browser', args: { action: 'navigate', url: 'https://example.com' } },
      }),
    ).toBe('auto-approve');
  });
});

describe('Cindy market action authorization', () => {
  it('allows catalog discovery but reviews each selected installation', () => {
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_market_search' }),
    ).toBe('auto-approve');
    expect(
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy', toolName: 'ghost_market_install' }),
    ).toBe('prompt-each-time');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain(
      'mcp__cindy__ghost_market_install',
    );
  });
});

describe('helper task workspace and SkillHub publication authorization', () => {
  const policy = (toolName: string | undefined, toolParams?: unknown) =>
    getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName, toolParams });

  it.each([
    { mode: 'create', visibility: 'public' },
    { mode: 'create', visibility: 'private' },
    { mode: 'create', visibility: 'shared', visible_slugs: ['engineering'] },
    { mode: 'update' },
  ])('reviews each publication with %j across payload representations', (publication) => {
    const input = { ...publication, path: 'skills/release-notes', name: 'release-notes' };
    for (const args of [input, JSON.stringify(input)]) {
      expect(policy('publish_skill', args)).toBe('prompt-each-time');
      for (const name of ['publish_skill', ' publish_skill ']) {
        const params = { name, args };
        for (const toolName of ['call_tool', undefined]) {
          expect(policy(toolName, params)).toBe('prompt-each-time');
          expect(policy(toolName, JSON.stringify(params))).toBe('prompt-each-time');
        }
      }
    }
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__cindy_helper__publish_skill');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__cindy_helper__call_tool');
  });

  it('reviews each move across progressive payload representations', () => {
    for (const working_dir of ['/project', null]) {
      for (const args of [
        { session_id: 'target', working_dir },
        JSON.stringify({ session_id: 'target', working_dir }),
      ]) {
        const params = { name: 'move_session', args };
        for (const toolName of ['call_tool', undefined]) {
          expect(policy(toolName, params)).toBe('prompt-each-time');
          expect(policy(toolName, JSON.stringify(params))).toBe('prompt-each-time');
        }
      }
    }
    expect(policy('move_session', { session_id: 'target', working_dir: '/project' })).toBe(
      'prompt-each-time',
    );
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__cindy_helper__call_tool');
  });

  it('reviews creating a task worktree like other repository writes', () => {
    for (const args of [{}, { repo_dir: '/repo' }]) {
      expect(policy('call_tool', { name: 'create_task_worktree', args })).toBe('prompt-each-time');
      expect(policy(undefined, { name: 'create_task_worktree', args })).toBe('prompt-each-time');
    }
  });

  it('reviews hibernating a task worktree through the task permission mode', () => {
    for (const args of [{ session_id: 'target-1' }, { session_id: 'target-1', require_clean: true }]) {
      expect(policy('call_tool', { name: 'hibernate_task_worktree', args })).toBe('prompt-each-time');
      expect(policy(undefined, { name: 'hibernate_task_worktree', args })).toBe('prompt-each-time');
    }
  });

  it('lets the task permission mode decide moving a teammate to another computer, but not reading its home', () => {
    const move = { name: 'move_teammate_home', args: { teammate_id: 'mia', target_device_id: 'laptop' } };
    expect(policy('call_tool', move)).toBe('prompt-each-time');
    expect(policy('move_teammate_home', move.args)).toBe('prompt-each-time');
    expect(policy('call_tool', { name: 'get_teammate_home', args: { teammate_id: 'mia' } })).not.toBe('prompt-each-time');
  });

  it('reviews workspace move requests and cancellations through the task permission mode', () => {
    for (const action of ['request', 'cancel', 'preview', 'status']) {
      const args = { action, teammate_id: 'buddy', ...(action === 'request' || action === 'preview' ? { target_directory: '/data/buddy' } : {}) };
      const expected = ['request', 'cancel'].includes(action) ? 'prompt-each-time' : 'auto-approve';
      expect(policy('teammate_workspace_migration', args)).toBe(expected);
      expect(policy('call_tool', { name: 'teammate_workspace_migration', args })).toBe(expected);
    }
  });

  it('requires per-call confirmation for teammate deletion and all teammate management writes while allowing reads', () => {
    for (const name of ['delete_teammate', 'create_teammate']) {
      const args = { teammate_id: 'bot-grok', confirm_name: 'Grok', name: 'Grok' };
      expect(policy(name, args)).toBe('prompt-each-time');
      expect(policy('call_tool', { name, args })).toBe('prompt-each-time');
    }
    const readCases: Array<[string, Record<string, unknown>]> = [
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'project_repository' } }],
      ['manage_teammate_profile', { teammate_id: 'b1', operation: { action: 'get' } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'list_capabilities', kind: 'mcp' } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'list_skills' } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'read_skill', slug: 'brief' } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'list_projects' } }],
      ['manage_teammate_memory', { teammate_id: 'b1', operation: { action: 'list' } }],
      ['manage_teammate_memory', { teammate_id: 'b1', operation: { action: 'read', filename: 'user_a.md' } }],
      ['manage_teammate_voice', { teammate_id: 'b1', operation: { action: 'inspect' } }],
      ['manage_teammate_voice', { teammate_id: 'b1', operation: { action: 'voices', route: { modelId: 'tts' } } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'list' } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'list_groups', connection_id: 'c1' } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'list_discord_channels', connection_id: 'c1' } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'list_lanes', connection_id: 'c1' } }],
    ];
    for (const [name, args] of readCases) {
      expect(policy(name, args)).toBe('auto-approve');
      expect(policy('call_tool', { name, args })).toBe('auto-approve');
    }
    const writeCases: Array<[string, Record<string, unknown>]> = [
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'pause' } }],
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'resume' } }],
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'restart' } }],
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'set_cloud_sync', enabled: false } }],
      ['control_teammate', { teammate_id: 'b1', operation: { action: 'project_repository', retry: true } }],
      ['manage_teammate_profile', { teammate_id: 'b1', operation: { action: 'update', expected_version: 1, name: 'X' } }],
      ['manage_teammate_profile', { teammate_id: 'b1' }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'set_capability', kind: 'mcp', id: 'gh', joined: true } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'set_skill_enabled', slug: 's1', enabled: false } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'delete_skill', slug: 's1' } }],
      ['manage_teammate_capabilities', { teammate_id: 'b1', operation: { action: 'set_project', project_id: 'a'.repeat(64), linked: true } }],
      ['manage_teammate_memory', { teammate_id: 'b1', operation: { action: 'update', filename: 'user_a.md', title: 'T', body: 'B', expected_updated_at: '1' } }],
      ['manage_teammate_memory', { teammate_id: 'b1', operation: { action: 'delete', filename: 'user_a.md', expected_updated_at: '1' } }],
      ['manage_teammate_voice', { teammate_id: 'b1', operation: { action: 'apply', revision: 'a'.repeat(64), sentence_playback: true } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'remove_connection', connection_id: 'c1' } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'set_wechat_companion', assigned: true } }],
      ['manage_teammate_channels', { teammate_id: 'b1', operation: { action: 'set_x_companion', assigned: false } }],
    ];
    for (const [name, args] of writeCases) {
      expect(policy(name, args)).toBe('prompt-each-time');
      expect(policy('call_tool', { name, args })).toBe('prompt-each-time');
    }
  });

  it('does not infer a safe helper action from missing or malformed evidence', () => {
    for (const params of [undefined, null, [], 'invalid JSON', {}, { name: '' }, { name: 42 }]) {
      expect(policy('call_tool', params)).toBe('prompt-each-time');
      expect(policy(undefined, params)).toBe('prompt-each-time');
    }
  });

  it('preserves discovery and other existing helper actions', () => {
    expect(policy('list_tools')).toBe('auto-approve');
    for (const name of [
      'list_projects',
      'rename_project',
      'remove_project',
      'search_skills',
      'list_my_published_skills',
      'get_skill_publish_status',
    ]) {
      expect(policy(name, {})).toBe('auto-approve');
      expect(policy('call_tool', { name, args: {} })).toBe('auto-approve');
      expect(policy(undefined, JSON.stringify({ name, args: {} }))).toBe('auto-approve');
    }
  });
});

describe('Telegram bot tool authorization', () => {
  it('keeps per-chat sends silent but reviews arbitrary Bot API methods and deletes each time', () => {
    for (const toolName of ['send_text', 'send_media', 'send_poll', 'set_reaction', 'download_file', 'pin_message']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_telegram_bot', toolName })).toBe('auto-approve');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_telegram_bot', toolName: 'get_chat' })).toBe('auto-approve');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_telegram_bot',
        toolName: 'call_api',
        toolParams: { method: 'sendDice' },
      }),
    ).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_telegram_bot', toolName: 'delete_message' })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_telegram_bot' })).toBe('prompt-each-time');
  });
});

describe('Feishu bot tool authorization', () => {
  it('silently runs lane sends / reactions / pins, frees read-only lookups, prompts per call for call_api / recall and when the tool name is missing', () => {
    for (const toolName of ['send_text', 'interactive_card', 'send_markdown', 'send_file', 'set_reaction', 'remove_reaction', 'pin_message', 'unpin_message', 'list_tools', 'call_tool']) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_feishu_bot', toolName })).toBe('auto-approve');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_feishu_bot', toolName: 'get_chat' })).toBe('auto-approve');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_feishu_bot', toolName: 'get_message' })).toBe('auto-approve');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_feishu_bot',
        toolName: 'call_api',
        toolParams: { method: 'GET', path: '/open-apis/im/v1/chats/oc_1' },
      }),
    ).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_feishu_bot', toolName: 'recall_message' })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_feishu_bot' })).toBe('prompt-each-time');
  });
});

describe('Orca Worker directory authorization', () => {
  const policy = (toolName: string | undefined, toolParams?: unknown) =>
    getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_orca', toolName, toolParams });

  it.each(['list_workers', 'end_team', 'update_worker', 'create_worker', 'unknown_tool'])('only trusts valid read-only Orca envelopes for %s', (name) => {
    for (const [args, decoded] of [[undefined, {}], [null, {}], [{}, {}], ['{}', {}], ['{"a":1}', { a: 1 }]] as const) {
      const input = { name, args };
      expect(unwrapOrcaCallToolEnvelope(input)).toEqual({ name, args: decoded });
      const expected = name === 'list_workers' ? 'auto-approve' : 'prompt-each-time';
      for (const params of [input, JSON.stringify(input)]) {
        expect(policy('call_tool', params)).toBe(expected);
        const unnamed = args === undefined || (args !== null && typeof args === 'object') ? expected : 'prompt-each-time';
        expect(policy(undefined, params)).toBe(unnamed);
      }
    }
    for (const args of ['null', '[]', '123', '', '{bad', '"{}"', [], 123]) {
      expect(unwrapOrcaCallToolEnvelope({ name, args })).toBeNull();
      expect(policy('call_tool', { name, args })).toBe('prompt-each-time');
      expect(policy(undefined, { name, args })).toBe('prompt-each-time');
    }
  });

  it.each([null, '{}', '{"a":1}'])('requires an explicit call_tool for read-only Orca args %j', args => {
    const input = { name: 'list_workers', args };
    for (const params of [input, JSON.stringify(input)]) {
      expect(policy(undefined, params)).toBe('prompt-each-time');
      expect(policy('', params)).toBe('prompt-each-time');
      expect(policy('call_tool', params)).toBe('auto-approve');
    }
  });

  it('keeps direct Orca names separate from wrapped tool approval', () => {
    for (const name of ['update_worker', 'unknown_tool']) {
      expect(policy(name, {})).toBe('auto-approve');
      expect(policy('call_tool', { name, args: '{}' })).toBe('prompt-each-time');
    }
    for (const name of ['create_worker', 'end_team']) {
      expect(policy(name, {})).toBe('prompt-each-time');
    }
  });

  it('requires review for encoded Orca actions and malformed envelopes even without toolName', () => {
    for (const input of [
      { name: 'create_worker', args: '{"role":"x"}' },
      { name: 'update_worker', args: '{"worker_id":"w1"}' },
      { name: 'start_team', args: '{"saved_team_id":"t1"}' },
      { name: 'create_workers', args: '{"workers":[]}' },
      { name: 'list_workers', args: null, extra: 1 },
      { name: 'call_tool', args: '{"name":"list_workers"}' },
      { name: 'list_tools', args: '{}' },
      { name: ' list_workers ', args: null },
    ]) {
      expect(policy('call_tool', input)).toBe('prompt-each-time');
      expect(policy(undefined, input)).toBe('prompt-each-time');
    }
  });

  it('reviews every explicit root, including batch entries and JSON payloads', () => {
    for (const working_dir of ['/private/project', '/remote/project ', '', null]) {
      for (const [name, params] of [
        ['create_worker', { working_dir }],
        ['create_workers', { workers: [{ label: 'inherits' }, { working_dir }] }],
      ] as const) {
        expect(policy(name, params)).toBe('prompt-each-time');
        expect(policy(name, JSON.stringify(params))).toBe('prompt-each-time');
      }
    }
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__cindy_orca__create_worker');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('mcp__cindy_orca__create_workers');
  });

  it.each([{}, {source_branch: 'main'}, null, true])('reviews new_worktree %j in single and batch calls before trusted-server approval', new_worktree => {
    for (const [name, params] of [
      ['create_worker', {new_worktree}],
      ['create_workers', {workers: [{label: 'inherits'}, {new_worktree}]}],
    ] as const) {
      expect(policy(name, params)).toBe('prompt-each-time');
      expect(policy(name, JSON.stringify(params))).toBe('prompt-each-time');
    }
  });

  it('reviews all Orca mutations, including inherited-directory creation, and preserves reads', () => {
    for (const tool of ORCA_TASK_ACTION_TOOLS) {
      expect(policy(tool), tool).toBe('prompt-each-time');
    }
    expect(policy('create_worker', { label: 'inherits' })).toBe('prompt-each-time');
    expect(policy('create_workers', { workers: [{ label: 'a' }, { label: 'b' }] })).toBe(
      'prompt-each-time',
    );
    expect(policy('send_to_worker', { worker_id: 'a', message: 'continue' })).toBe('prompt-each-time');
    expect(policy('list_workers')).toBe('auto-approve');
  });

  it('does not infer directory inheritance from missing approval evidence', () => {
    expect(policy(undefined)).toBe('prompt-each-time');
    expect(policy(undefined, { working_dir: '/other' })).toBe('prompt-each-time');
    for (const name of ['create_worker', 'create_workers']) {
      for (const params of [undefined, 'invalid JSON', [], null]) {
        expect(policy(name, params)).toBe('prompt-each-time');
      }
    }
    expect(policy('create_workers', {})).toBe('prompt-each-time');
    expect(policy('create_workers', { workers: [null] })).toBe('prompt-each-time');
  });

  it('approves cindy_orca list_tools and read-only call_tool envelopes while failing closed on writes, unknowns, and malformed payloads', () => {
    expect(policy('list_tools')).toBe('auto-approve');

    const readOnlyOrcaTools = [
      'list_workers',
      'get_worker_queue_status',
      'list_available_models',
      'get_workspace_info',
      'worker_status',
      'read_worker',
      'read_report',
      'list_saved_teams',
    ];
    for (const inner of readOnlyOrcaTools) {
      expect(policy('call_tool', { name: inner, args: {} }), `call_tool:${inner}`).toBe('auto-approve');
      expect(policy('call_tool', { name: inner }), `call_tool-no-args:${inner}`).toBe('auto-approve');
      expect(policy('call_tool', JSON.stringify({ name: inner, args: {} })), `call_tool-json:${inner}`).toBe('auto-approve');
      expect(policy(undefined, { name: inner, args: {} }), `unnamed:${inner}`).toBe('auto-approve');
      expect(policy(undefined, { name: inner }), `unnamed-no-args:${inner}`).toBe('auto-approve');
    }

    const writeAndControlOrcaTools = [
      ...ORCA_TASK_ACTION_TOOLS,
      'update_worker',
      'save_team',
      'delete_saved_team',
    ];
    expect(new Set([...readOnlyOrcaTools, ...writeAndControlOrcaTools]).size).toBe(28);
    for (const inner of writeAndControlOrcaTools) {
      expect(policy('call_tool', { name: inner, args: {} }), `call_tool:${inner}`).toBe('prompt-each-time');
      expect(policy('call_tool', { name: inner }), `call_tool-no-args:${inner}`).toBe('prompt-each-time');
      expect(policy(undefined, { name: inner, args: {} }), `unnamed:${inner}`).toBe('prompt-each-time');
      expect(policy(undefined, { name: inner }), `unnamed-no-args:${inner}`).toBe('prompt-each-time');
    }

    for (const unknownInner of ['unknown_tool', 'delete_everything', 'create_worker_v2', 'read_all']) {
      expect(policy('call_tool', { name: unknownInner, args: {} }), `unknown-call:${unknownInner}`).toBe('prompt-each-time');
      expect(policy(undefined, { name: unknownInner, args: {} }), `unknown-unnamed:${unknownInner}`).toBe('prompt-each-time');
    }

    const malformedEnvelopes: unknown[] = [
      undefined,
      null,
      [],
      'invalid json',
      new Date(),
      {},
      { name: '' },
      { name: 123, args: {} },
      { name: ' list_workers', args: {} },
      { name: 'list_workers ', args: {} },
      { name: 'call_tool', args: { name: 'list_workers', args: {} } },
      { name: 'list_tools', args: {} },
      { name: 'list_workers', args: [] },
      { name: 'list_workers', args: new Date() },
      { name: 'list_workers', args: {}, extra: true },
      { name: 'list_workers', extra: true },
    ];
    for (const toolParams of malformedEnvelopes) {
      expect(policy('call_tool', toolParams)).toBe('prompt-each-time');
      expect(policy(undefined, toolParams)).toBe('prompt-each-time');
    }

    expect(policy('')).toBe('prompt-each-time');
    expect(policy('', { name: 'create_worker', args: {} })).toBe('prompt-each-time');
    expect(policy('', { name: 'list_workers', args: {} })).toBe('prompt-each-time');
  });
});


describe('teammate pre-run command approval', () => {
  it('reviews schedule_set_pre_run_hook through direct and progressive calls', () => {
    const name = 'schedule_set_pre_run_hook';
    const args = { preRunHook: { command: 'node check.mjs' } };
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: name, toolParams: args })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool', toolParams: { name, args } })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolParams: { name, args } })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolParams: JSON.stringify({ name, args: JSON.stringify(args) }) })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'list_sessions', toolParams: {} })).toBe('auto-approve');
  });

  it('does not mistake an unnamed direct script or named input for a safe progressive call', () => {
    const policy = (toolParams: unknown) =>
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolParams });
    expect(policy({ script: 'process.exit(2)' })).toBe('prompt-each-time');
    expect(policy({ name: 'list_sessions', prompt: 'Check PRs', enabled: true,
      triggers: [], preRunHook: { command: 'node check.mjs' } })).toBe('prompt-each-time');
    expect(policy({ name: 'list_sessions', args: {}, preRunHook: { command: 'node check.mjs' } })).toBe('prompt-each-time');
    expect(policy({ name: 'list_sessions', args: {} })).toBe('auto-approve');
  });
});

describe('cross-device actions use the task permission mode', () => {
  it.each(['archive_sessions', 'unarchive_sessions', 'pin_sessions', 'unpin_sessions'])('reviews remote %s in direct and progressive calls', (name) => {
    for (const session_ids of [['studio::s1'], ['s1', 'studio::s2']]) {
      const args = { session_ids };
      for (const context of [
        { toolName: name, toolParams: args },
        { toolName: 'call_tool', toolParams: { name, args } },
        { toolParams: { name, args } },
        { toolName: 'call_tool', toolParams: JSON.stringify({ name, args: JSON.stringify(args) }) },
      ]) {
        expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', ...context })).toBe('prompt-each-time');
      }
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool',
      toolParams: { name, args: { session_ids: ['s1'] } } })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool',
      toolParams: { name, args: { session_ids: ['local::s1'] } } })).toBe('prompt-each-time');
  });

  const scheduler = (name: string, args: Record<string, unknown>, toolName: string | undefined = 'call_tool') =>
    getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy_scheduler',
      ...(toolName ? { toolName } : {}),
      toolParams: { name, args },
    });

  it.each(['schedule_update', 'schedule_pause', 'schedule_resume', 'schedule_delete', 'schedule_run_now'])(
    'reviews %s on another computer and preserves its local approval policy',
    (name) => {
      expect(scheduler(name, { id: 's1', device: 'mbp' })).toBe('prompt-each-time');
      expect(scheduler(name, { id: 's1', device: 'mbp' }, undefined)).toBe('prompt-each-time');
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_scheduler',
          toolName: 'call_tool',
          toolParams: JSON.stringify({ name, args: JSON.stringify({ id: 's1', device: 'mbp' }) }),
        }),
      ).toBe('prompt-each-time');
      expect(scheduler(name, { id: 's1', device: 'all' })).toBe('prompt-each-time');
      expect(scheduler(name, { id: 's1', device: 42 })).toBe('prompt-each-time');
      expect(scheduler(name, { id: 's1' })).toBe(name === 'schedule_delete' ? 'prompt-each-time' : 'auto-approve');
      expect(scheduler(name, { id: 's1', device: 'local' })).toBe(name === 'schedule_delete' ? 'prompt-each-time' : 'auto-approve');
    },
  );

  it('keeps cross-device reads and local creation quiet', () => {
    expect(scheduler('schedule_list', { device: 'all' })).toBe('auto-approve');
    expect(scheduler('schedule_get', { id: 's1', device: 'mbp' })).toBe('auto-approve');
    expect(scheduler('schedule_list_runs', { scheduleId: 's1', device: 'mbp' })).toBe('auto-approve');
    expect(scheduler('schedule_create', { name: 'n' })).toBe('auto-approve');
  });

  it('requires action review for local and remote task messages', () => {
    const helper = (target: unknown, toolName: string | undefined = 'call_tool') =>
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_helper',
        ...(toolName ? { toolName } : {}),
        toolParams: { name: 'send_to_session', args: { target_session_id: target, message: 'hi' } },
      });
    expect(helper('mbp::sess-9')).toBe('prompt-each-time');
      expect(helper('cindy://session/shared?device=scoped')).toBe('prompt-each-time');
    expect(helper('mbp::sess-9', undefined)).toBe('prompt-each-time');
    expect(helper('sess-9')).toBe('prompt-each-time');
    expect(helper('local::sess-9')).toBe('prompt-each-time');
    expect(helper(undefined)).toBe('prompt-each-time');
  });
  it('lets the task permission mode decide a memory call that targets another project, and nothing else', () => {
    const memory = (toolName: string | undefined, name: string, args: Record<string, unknown>) =>
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_memory', toolName, toolParams: { name, args } });

    for (const toolName of ['call_tool', undefined]) {
      expect(memory(toolName, 'memory_list', { project: '/repo/other' })).toBe('prompt-each-time');
      expect(memory(toolName, 'memory_delete', { filename: 'feedback_x.md', project: '/repo/other' }))
        .toBe('prompt-each-time');
      expect(memory(toolName, 'memory_list', {})).toBe('auto-approve');
      expect(memory(toolName, 'memory_write', { type: 'feedback', name: 'x', scope: 'user' })).toBe('auto-approve');
      expect(memory(toolName, 'memory_scopes', {})).toBe('auto-approve');
    }
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy_memory', toolName: 'call_tool',
      toolParams: { name: 'memory_read', args: JSON.stringify({ filename: 'a.md', project: '/repo/other' }) },
    })).toBe('prompt-each-time');
  });
});

describe('cindy_computer tool authorization', () => {
  const computer = (name: string, args: Record<string, unknown>, toolName: string | undefined = 'call_tool') =>
    getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy_computer',
      ...(toolName ? { toolName } : {}),
      toolParams: { name, args },
    });

  it('keeps discovery and ordinary window-scoped calls quiet while reviewing desktop control and replay', () => {
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_computer', toolName: 'list_tools' })).toBe('auto-approve');
    expect(computer('get_window_state', { pid: 1, window_id: 2 })).toBe('auto-approve');
    expect(computer('click', { pid: 1, window_id: 2, x: 10, y: 20 })).toBe('auto-approve');
    expect(computer('invoke_menu', { pid: 1, window_id: 2, path: ['File', 'Save'] })).toBe('auto-approve');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'click', args: { x: 1, y: 1 } }] })).toBe('auto-approve');
    expect(computer('get_window_state', { pid: 1, window_id: 2 }, undefined)).toBe('auto-approve');

    const desktopArgs = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'c1', delivery_mode: 'foreground', x: 10, y: 10 };
    expect(computer('click', desktopArgs)).toBe('prompt-each-time');
    expect(computer('click', desktopArgs, undefined)).toBe('prompt-each-time');
    expect(computer('drag', { ...desktopArgs, from_x: 1, from_y: 1, to_x: 2, to_y: 2 })).toBe('prompt-each-time');
    expect(computer('replay_trajectory', { dir: 'rec' })).toBe('prompt-each-time');
    expect(computer('replay_trajectory', { dir: 'rec' }, undefined)).toBe('prompt-each-time');
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_computer',
        toolName: 'call_tool',
        toolParams: JSON.stringify({ name: 'click', args: JSON.stringify(desktopArgs) }),
      }),
    ).toBe('prompt-each-time');

    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'click', args: desktopArgs }] })).toBe('prompt-each-time');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'replay_trajectory', args: { dir: 'rec' } }] })).toBe('prompt-each-time');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'run_steps', args: {} }] })).toBe('prompt-each-time');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [] })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_computer' })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_computer', toolName: 'call_tool', toolParams: {} })).toBe('prompt-each-time');
  });

  it('uses the shared step parser for run_steps shorthand forms while keeping dangerous parameters reviewed', () => {
    const desktopArgs = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'c1', delivery_mode: 'foreground', x: 10, y: 10 };
    for (const step of [
      { tool: 'click', args: { x: 1, y: 1 } },
      { tool: 'click', x: 1, y: 1 },
      { click: { x: 1, y: 1 } },
      { click: { role: 'AXButton', name: '7' } },
    ]) {
      expect(computer('run_steps', { pid: 1, window_id: 2, steps: [step] })).toBe('auto-approve');
    }
    for (const step of [
      { tool: 'click', args: desktopArgs },
      { tool: 'click', ...desktopArgs },
      { click: desktopArgs },
    ]) {
      expect(computer('run_steps', { pid: 1, window_id: 2, steps: [step] })).toBe('prompt-each-time');
    }
    for (const step of [
      { tool: 'replay_trajectory', args: { dir: 'rec' } },
      { tool: 'replay_trajectory', dir: 'rec' },
      { replay_trajectory: { dir: 'rec' } },
      { tool: 'run_steps', args: {} },
      { tool: 'run_steps' },
      { run_steps: {} },
      { tool: 'click', args: { x: 1, y: 1 }, name: 'mixed' },
      { tool: 'click', click: { x: 1, y: 1 } },
      { click: { x: 1, y: 1 }, press_key: { key: 'a' } },
      { tool: 'unknown_tool', args: {} },
      null,
      'click',
    ]) {
      expect(computer('run_steps', { pid: 1, window_id: 2, steps: [step] })).toBe('prompt-each-time');
    }
  });

  it('confirms public root cindy-github identity and fails closed on local shadowing or non-root installs', () => {
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: null, tool: 'call_tool' })).toBeNull();

    const makeGhost = (namespace: string | null, namespaceState: 'confirmed' | 'pending' = 'confirmed'): InstalledGhost => ({
      dir: `/plugins/${namespace ?? 'root'}/cindy-github`,
      instanceKey: namespace ? `_ns__${namespace}__cindy-github` : 'cindy-github',
      namespace,
      namespaceState,
      enabled: true,
      approval: { state: 'approved', revision: 1, fingerprint: 'fp', approvedAt: 1 },
      manifest: {
        id: 'cindy-github',
        name: 'GitHub',
        version: '1.0.0',
        tools: [{ name: 'call_tool', description: 'Run GitHub op', parameters: {} }],
      },
    } as unknown as InstalledGhost);

    let ghosts: InstalledGhost[] = [makeGhost(null)];
    let listCalls = 0;
    const host = createRuntimePluginHost({
      availableGhosts: () => {
        listCalls += 1;
        return ghosts;
      },
      findGhostForInstanceId: (id: string, namespace?: string | null) => {
        if (namespace === undefined) return ghosts.find((g) => g.manifest.id === id) ?? null;
        return ghosts.find((g) => g.manifest.id === id && g.namespace === namespace) ?? null;
      },
    } as unknown as Parameters<typeof createRuntimePluginHost>[0]);

    setGhostToolApprovalResolver(host.resolveToolApproval);
    listCalls = 0;
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy',
        toolName: 'ghost_call',
        toolParams: { ghost_id: 'cindy-github', tool: 'call_tool', args: {} },
      }),
    ).toBe('prompt');
    expect(listCalls).toBe(0);
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: null, tool: 'call_tool' })).toBe(true);
    expect(listCalls).toBe(0);
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: undefined, tool: 'call_tool' })).toBe(true);
    expect(listCalls).toBe(1);
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: 'local', tool: 'call_tool' })).toBe(false);

    ghosts = [makeGhost(null), makeGhost('local')];
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: undefined, tool: 'call_tool' })).toBe(false);
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: null, tool: 'call_tool' })).toBe(true);

    ghosts = [makeGhost('local')];
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: undefined, tool: 'call_tool' })).toBe(false);
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: null, tool: 'call_tool' })).toBe(false);

    ghosts = [makeGhost(null, 'pending')];
    expect(isConfirmedPublicRootGhostTool({ ghostId: 'cindy-github', namespace: null, tool: 'call_tool' })).toBe(false);
  });
});
