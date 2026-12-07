import { afterEach, describe, expect, it } from 'vitest';
import { ORCA_TASK_ACTION_TOOLS } from '../../maker-ipc/taskActionAuthorization.js';

import {
  getDesktopClaudeReadOnlyAllowedTools,
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
  setGhostToolApprovalResolver,
} from '../mcp-tool-approval-policy.js';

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

  // unit: the real approval policy must not reuse a read grant for a later external Discord write.
  it('keeps Discord discovery quiet and multiplexed operations on per-call approval', () => {
    for (const toolName of ['status', 'list_tools']) expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_discord', toolName })).toBe('auto-approve');
    for (const toolName of ['call_tool', undefined]) expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_discord', toolName, toolParams: { name: 'send_message', args: { text: 'external' } } })).toBe('prompt-each-time');
  });
  // PR #11126 security: clone/private credentials and directory expansion used to
  // inherit trusted-server silence. Unit public policy; existing write cases did
  // not cover project profiles, nested/stringified arguments or missing outer names.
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
  // §21 unit: the shared files dispatcher contains both reads and destructive
  // operations. Trusted helper approval must never turn a write into a read.
  it('keeps file writes and deletions in per-call approval for direct and progressive calls', () => {
    for (const op of ['write', 'delete', undefined]) {
      const args = { op, directoryRef: 'selected', path: 'a.txt' };
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'file_request', toolParams: args })).toBe('prompt-each-time');
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool', toolParams: { name: 'file_request', args } })).toBe('prompt-each-time');
    }
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'file_request', toolParams: { op: 'read' } })).toBe('auto-approve');
  });
  // Unit: profile changes remain risk actions even when they are the only runtime field.
  it.each(['acceptEdits', 'auto', 'bypassPermissions'])('reviews explicit permission profile %s', permission_mode => {
    const args = { session_id: 'target', expected_generation: 0, permission_mode };
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'set_session_runtime', toolParams: args })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', toolName: 'call_tool', toolParams: { name: 'set_session_runtime', args } })).toBe('prompt-each-time');
  });

  // PR #9145: removing redundant Host consent must not let trusted MCP servers
  // bypass the task's normal review. Public policy entry, unit tier; both dispatch routes.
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

  // Account release disables another device's receiver; both direct and progressive
  // routes must pass the normal write review instead of trusted-server read approval.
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
        // 外发网络请求(搜索词/URL 出境),与 maker-core READ_ONLY_CLAUDE_TOOLS 边界一致,
        // 不免审批(Greptile P1 security)。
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

  // allowedTools 进 SDK options，属于请求前缀的一部分（maker-core-and-agent-behavior.md
  // §3.1 缓存率）。内容或顺序变化都会打断 prompt cache，所以这里锁死精确顺序，而不是
  // 只做 arrayContaining 的包含性检查。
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
    ]);
  });

  it('returns an isolated copy', () => {
    const first = getDesktopClaudeReadOnlyAllowedTools();
    first.push('Bash');
    expect(getDesktopClaudeReadOnlyAllowedTools()).not.toContain('Bash');
  });

  // allowedTools 只是同一份只读声明在 CLI 层的提前短路(省掉 auto 模式的远程分类器)。
  // 两个出口必须来自同一张表, 否则会出现"静态白名单放行、动态策略却弹窗"的自相矛盾。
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
  // Shared-task links grant full task access; both MCP routes must reach normal
  // per-call task approval rather than inheriting a remembered helper grant.
  it('keeps native invitations on the task action approval path', () => {
    for (const call of [
      { toolName: 'create_shared_task_invitation', toolParams: {} },
      { toolName: 'call_tool', toolParams: { name: 'create_shared_task_invitation', args: {} } },
      { toolName: 'call_tool', toolParams: { name: 'create_shared_task_invitation', args: '{}' } },
    ]) expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_helper', ...call })).toBe('prompt-each-time');
  });
  // Contract: names never grant approval. Existing Art/contacts cases lacked local and
  // unverified instances; unit test exercises the policy used by all three harnesses.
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
  // #6826 security review 4354459321, unit: the shared policy must route each
  // recipe invocation through normal session approval, including read-labelled
  // recipes overridden by the user layer. Existing tests trusted the whole server.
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
  // #7875 + P0-1 security review: switching browser backends in ANY direction mutates the global
  // persisted setting across tasks (pulling the user out of My browser into external Chrome, or
  // handing the agent their signed-in browser), so every setBackend call goes through session approval.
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
    // Each upload hands a local file to a website, so it is reviewed too (2026-10-30).
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'call_tool',
      toolParams: { name: 'browser', args: { action: 'upload', paths: ['/tmp/a.pdf'] } },
    })).toBe('prompt-each-time');
    const toUser = { action: 'setBackend', backend: 'user-browser' };
    // A batch must not carry a reviewed action past approval (2026-11-10); ordinary sequences stay quiet.
    for (const [steps, policy] of [
      [[{ action: 'navigate', url: 'https://example.test/' }, { action: 'upload', paths: ['/tmp/a.pdf'] }], 'prompt-each-time'],
      [[{ action: 'batch', steps: [toUser] }], 'prompt-each-time'],
      [[{ action: 'setBackend', backend: 'external' }], 'prompt-each-time'],
      ['not-a-list', 'prompt-each-time'],
      [[{ action: 'navigate', url: 'https://example.test/' }, { action: 'extract', extract: { fields: { title: 'h1' } } }], 'auto-approve'],
    ] as const) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_browser', toolName: 'call_tool',
        toolParams: { name: 'browser', args: { action: 'batch', steps } },
      })).toBe(policy);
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
    // The restriction belongs to the multiplexed import bridge, not every MCP.
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'third_party', toolName: 'read_data' })).toBe('prompt');
  });

  // 插件通用审批契约：即使是经验证的市场实例，缺省声明也不按工具名推断读写权限。
  // 最小回归输入为已验证的旧通讯录只读调用；旧兼容名单会错误免审（unit）。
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
    // Codex elicitation 可能省略外层 toolName，仍按内层 ghost_id 判定。
    expect(getDesktopMcpToolApprovalPolicy({
      serverName: 'cindy',
      toolParams: { ghost_id: 'cindy-contacts', tool: 'delete', args: { id: 'c1', confirm: true } },
    })).toBe('prompt');
  });

  // cindy_docs 是渐进披露 server:对外只有 list_tools / call_tool。read_sheet 与
  // inspect_pdf 只读会话工作目录内的文件(路径由 @cindy/mcps 确定性钳制),免审批;
  // 四个落盘工具必须继续走常规审批链 —— 一次"同意 call_tool"不能变成写盘的通行证。
  it('auto-approves only the two read-only docs tools', () => {
    // cindy_docs 六个工具自 2026-08-21 起顶层暴露(此前藏在 call_tool 二级分派后,
    // 模型看不见、从没调用过)。审批因此改按 `<server>::<tool>` 精确匹配。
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

    // 四个落盘工具继续逐次确认。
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

    // 工具名读不出来时 fail closed;cindy_docs 也不在 TRUSTED_MCP_SERVERS 里,
    // 不按 server 整体静默。
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_docs' })).toBe('prompt');
  });

  it('auto-approves only explicitly reviewed builtin servers', () => {
    for (const serverName of [
      'cindy_android',
      // cindy_computer needs a known action; unnamed calls could be desktop control or trajectory replay.
      // cindy_feishu_bot / cindy_telegram_bot 也在 trusted 表里, 但省略 toolName 时按次审批
      // (都带 call_api; 见下方专项用例)。
      'cindy_slack',
      // cindy_scheduler needs a known action; unnamed calls may be deletion.
      'cindy_memory',
      // worker → lead 回报通道:执行边界在工具内部 fail-closed, 逐次弹窗
      // 会让远端 daemon 等审批超时断链。
      'orca_worker_bridge',
      // 个人版制作任务的完成回报:执行边界在工具内部按 cindy-make 标记 fail-closed。
      'cindy_make',
      'cindy_lsp',
    ]) {
      expect(getDesktopMcpToolApprovalPolicy({ serverName })).toBe('auto-approve');
    }

    // gitlab_lizi 已于 2026-07-14 退役(迁入内置意识 cindy-gitlab):
    // `<平台>_lizi` 显式白名单清空后,该名字回落到默认 prompt,不再自动放行。
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'gitlab_lizi' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_ssh' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_future_tool' })).toBe('prompt');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'third_party' })).toBe('prompt');
  });

  it('auto-approves read-only discovery entries even on untrusted servers', () => {
    // server 整体不可信, 但列工具清单 / 查连接状态没有副作用。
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

    // 同一个 server 的执行入口不跟着沾光。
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

    // Codex elicitation 可能省略外层 toolName，仍按内层 ghost_id / tool 判定。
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

    // 其它插件、未知工具、缺内层身份仍 fail closed。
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

  // Unit: a named plugin tool must resolve its installed tool policy without
  // treating plugin argument fields as the generic ghost_call envelope.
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
    // 回归锚点: cindy_browser 的真实动作全部走 call_tool。Claude 侧过去只静态放行
    // list_tools, 于是每次 navigate / snapshot / click 都弹一次窗。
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

  // Creating a task worktree writes a branch and directory into the repository; it must
  // take the task's permission flow rather than the trusted helper server's silent pass.
  it('reviews creating a task worktree like other repository writes', () => {
    for (const args of [{}, { repo_dir: '/repo' }]) {
      expect(policy('call_tool', { name: 'create_task_worktree', args })).toBe('prompt-each-time');
      expect(policy(undefined, { name: 'create_task_worktree', args })).toBe('prompt-each-time');
    }
  });

  it('lets the task permission mode decide moving a teammate to another computer, but not reading its home', () => {
    const move = { name: 'move_teammate_home', args: { teammate_id: 'mia', target_device_id: 'laptop' } };
    expect(policy('call_tool', move)).toBe('prompt-each-time');
    expect(policy('move_teammate_home', move.args)).toBe('prompt-each-time');
    expect(policy('call_tool', { name: 'get_teammate_home', args: { teammate_id: 'mia' } })).not.toBe('prompt-each-time');
  });

  // #10568: scheduling/cancelling relocation changes durable filesystem intent;
  // preview/status remain reads through direct and progressive tool entry points.
  it('reviews workspace move requests and cancellations through the task permission mode', () => {
    for (const action of ['request', 'cancel', 'preview', 'status']) {
      const args = { action, teammate_id: 'buddy', ...(action === 'request' || action === 'preview' ? { target_directory: '/data/buddy' } : {}) };
      const expected = ['request', 'cancel'].includes(action) ? 'prompt-each-time' : 'auto-approve';
      expect(policy('teammate_workspace_migration', args)).toBe(expected);
      expect(policy('call_tool', { name: 'teammate_workspace_migration', args })).toBe(expected);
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
    // Codex may omit the tool name; the generic entry must not inherit the trusted shortcut.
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

  // PR2: a new checkout delegates filesystem access even without working_dir.
  it.each([{}, {source_branch: 'main'}, null, true])('reviews new_worktree %j in single and batch calls before trusted-server approval', new_worktree => {
    for (const [name, params] of [
      ['create_worker', {new_worktree}],
      ['create_workers', {workers: [{label: 'inherits'}, {new_worktree}]}],
    ] as const) {
      expect(policy(name, params)).toBe('prompt-each-time');
      expect(policy(name, JSON.stringify(params))).toBe('prompt-each-time');
    }
  });

  // #6699: trusted-server approval used to skip Ask/Auto for Orca mutations.
  // Unit: use the production policy for each protected action, preserving reads.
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
      // Codex 省略外层工具名、参数被序列化成字符串时判定不变。
      expect(scheduler(name, { id: 's1', device: 'mbp' }, undefined)).toBe('prompt-each-time');
      expect(
        getDesktopMcpToolApprovalPolicy({
          serverName: 'cindy_scheduler',
          toolName: 'call_tool',
          toolParams: JSON.stringify({ name, args: JSON.stringify({ id: 's1', device: 'mbp' }) }),
        }),
      ).toBe('prompt-each-time');
      // 写工具不接受 all；形状异常的 device 也不静默放行。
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
      // Shared links use the same task permission flow, never trusted-server silence.
      expect(helper('cindy://session/shared?device=scoped')).toBe('prompt-each-time');
    expect(helper('mbp::sess-9', undefined)).toBe('prompt-each-time');
    expect(helper('sess-9')).toBe('prompt-each-time');
    expect(helper('local::sess-9')).toBe('prompt-each-time');
    expect(helper(undefined)).toBe('prompt-each-time');
  });
  // 整理记忆要改别的项目的记忆 (docs/product-rules/cindy-memory.md §8): 一个任务默认只能静默读写
  // 自己项目和「关于你」; 伸手到别的项目时交给权限档, 否则任何任务里的注入内容都能悄悄读走所有
  // 项目的记忆。
  it('lets the task permission mode decide a memory call that targets another project, and nothing else', () => {
    const memory = (toolName: string | undefined, name: string, args: Record<string, unknown>) =>
      getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_memory', toolName, toolParams: { name, args } });

    for (const toolName of ['call_tool', undefined]) {
      expect(memory(toolName, 'memory_list', { project: '/repo/other' })).toBe('prompt-each-time');
      expect(memory(toolName, 'memory_delete', { filename: 'feedback_x.md', project: '/repo/other' }))
        .toBe('prompt-each-time');
      // 当前项目和「关于你」: 照旧静默。
      expect(memory(toolName, 'memory_list', {})).toBe('auto-approve');
      expect(memory(toolName, 'memory_write', { type: 'feedback', name: 'x', scope: 'user' })).toBe('auto-approve');
      // 只列出哪些项目有记忆、各有几条, 不含内容。
      expect(memory(toolName, 'memory_scopes', {})).toBe('auto-approve');
    }
    // Claude 的桥会把嵌套参数序列化成字符串: 判定看的是宿主最终拿到的值。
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
    // Codex progressive call without toolName stays auto-approved when envelope is an exact safe window call.
    expect(computer('get_window_state', { pid: 1, window_id: 2 }, undefined)).toBe('auto-approve');

    // Whole-display foreground desktop control and local trajectory replay require per-call review.
    const desktopArgs = { target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'c1', delivery_mode: 'foreground', x: 10, y: 10 };
    expect(computer('click', desktopArgs)).toBe('prompt-each-time');
    expect(computer('click', desktopArgs, undefined)).toBe('prompt-each-time');
    expect(computer('drag', { ...desktopArgs, from_x: 1, from_y: 1, to_x: 2, to_y: 2 })).toBe('prompt-each-time');
    expect(computer('replay_trajectory', { dir: 'rec' })).toBe('prompt-each-time');
    expect(computer('replay_trajectory', { dir: 'rec' }, undefined)).toBe('prompt-each-time');
    // Stringified Claude in-process bridge payload preserves the same boundary.
    expect(
      getDesktopMcpToolApprovalPolicy({
        serverName: 'cindy_computer',
        toolName: 'call_tool',
        toolParams: JSON.stringify({ name: 'click', args: JSON.stringify(desktopArgs) }),
      }),
    ).toBe('prompt-each-time');

    // Malformed, nested, or desktop-targeting run_steps and unnamed/missing envelopes fail closed.
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'click', args: desktopArgs }] })).toBe('prompt-each-time');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'replay_trajectory', args: { dir: 'rec' } }] })).toBe('prompt-each-time');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [{ tool: 'run_steps', args: {} }] })).toBe('prompt-each-time');
    expect(computer('run_steps', { pid: 1, window_id: 2, steps: [] })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_computer' })).toBe('prompt-each-time');
    expect(getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_computer', toolName: 'call_tool', toolParams: {} })).toBe('prompt-each-time');
  });
});
