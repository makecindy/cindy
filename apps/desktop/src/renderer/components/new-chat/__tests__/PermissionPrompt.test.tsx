// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';
import type { PendingPermission } from '@/lib/makerChatStore';
import { assertSharedTaskInvoke, setSharedTaskInteractionReader, type SharedTaskPeerCapture } from '../../../../main/device-link/sharedTaskDispatch';
import {
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
} from '../../../../shared/providerShareCredentialConsent';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args && Object.keys(args).length > 0 ? `${key}:${JSON.stringify(args)}` : key,
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children, text }: { children: React.ReactNode; text?: string }) => (
    <>
      {children}
      <span data-testid="tip-text">{text}</span>
    </>
  ),
}));

import { formatAttachmentSize, formatToolInput, middleTruncateFilename, PermissionPrompt } from '../PermissionPrompt';
import { parsePermissionAttachmentSummary } from '@/lib/permissionAttachmentSummary';

afterEach(cleanup);

it('requires a loaded group picture for the current request before allowing once', () => {
  const onRespond = vi.fn();
  const request = { ...permission(), toolName: 'cindy.group.avatar', input: { preview: 'data:image/jpeg;base64,' + 'YQ=='.repeat(200) } };
  const { rerender } = render(<PermissionPrompt permission={request} onRespond={onRespond} />);
  const allow = () => screen.getByRole('button', { name: /allowOnce/ });
  expect(allow().hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText('newChat.permissionPrompt.viewAll')).toBeNull();
  const picture = screen.getByRole('img');
  expect(picture.getAttribute('src')).toBe(request.input.preview);
  fireEvent.load(picture);
  fireEvent.click(allow());
  expect(onRespond).toHaveBeenCalledWith({ behavior: 'allow', updatedInput: { groupAvatarPreview: 'req-1' } });
  rerender(<PermissionPrompt permission={{ ...request, requestId: 'req-2' }} onRespond={onRespond} />);
  expect(allow().hasAttribute('disabled')).toBe(true);
});

const bashRule = {
  type: 'addRules',
  rules: [{ toolName: 'Bash', ruleContent: 'curl:*' }],
  behavior: 'allow',
  destination: 'session',
};

function permission(suggestions?: unknown[]): PendingPermission {
  return {
    requestId: 'req-1',
    toolName: 'Bash',
    input: { command: 'curl -s https://example.com' },
    ...(suggestions ? { suggestions } : {}),
  };
}

describe('PermissionPrompt 的会话级授权按钮', () => {
  it('在任务挂靠确认中显示伙伴可检索历史的提示', () => {
    render(<PermissionPrompt permission={{
      requestId: 'req-task',
      toolName: 'mcp__cindy_helper__set_task_teammate',
      input: { teammate_id: 'bot-1', session_ids: ['task-1'] },
      description: '请核对本次操作。\n挂靠后，该伙伴可检索这些任务的历史记录。',
    }} onRespond={vi.fn()} />);
    expect(screen.getByText(/挂靠后，该伙伴可检索这些任务的历史记录/)).toBeTruthy();
  });

  it('作者回复保留原评价和将提交的内容，不重复展示工具参数', () => {
    const onRespond = vi.fn();
    const input = { plugin_id: 'private-id', review_id: 'review-id', review: '两个主题？', text: '可以分别订阅。' };
    const description = '评价 · 两个主题？\n\n回复 · 可以分别订阅。\n\n审核后公开';
    const { container } = render(<PermissionPrompt permission={{ ...permission(), toolName: 'ghost_reply_to_review', input, description }} onRespond={onRespond} />);
    expect(container.textContent).toContain(description);
    expect(container.textContent).not.toContain(input.plugin_id);
    expect(container.querySelector('pre')).toBeNull();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('供应商分享的凭证确认提供本任务允许，并回传本机提供的授权标记', () => {
    const onRespond = vi.fn();
    render(<PermissionPrompt permission={permission([PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL])} onRespond={onRespond} />);
    expect(screen.getByTestId('tip-text').textContent).toBe('newChat.sharedProviderCredential.sessionApprovalHint');
    fireEvent.click(screen.getByRole('button', { name: /alwaysAllowForSession/ }));
    expect(onRespond).toHaveBeenCalledWith({
      behavior: 'allow',
      updatedPermissions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL],
      decisionClassification: 'user_permanent',
    });
  });

  it('供应商分享凭证确认展示信任提示栏，点信任并允许提交专用标记且不绑快捷键', () => {
    const onRespond = vi.fn();
    render(
      <PermissionPrompt
        permission={{
          ...permission([PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE]),
          sharedProviderTrust: { ownerName: '李毅', providerLabel: 'Antigravity' },
        }}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByTestId('shared-provider-trust-strip')).toBeTruthy();
    expect(
      screen.getByText('newChat.sharedProviderCredential.trustHintWithProvider:{"name":"李毅","provider":"Antigravity"}'),
    ).toBeTruthy();
    expect(screen.getByText('newChat.sharedProviderCredential.trustScope')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    expect(onRespond).toHaveBeenLastCalledWith({
      behavior: 'allow',
      updatedPermissions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL],
      decisionClassification: 'user_permanent',
    });

    fireEvent.click(screen.getByRole('button', { name: 'newChat.sharedProviderCredential.trustAction' }));
    expect(onRespond).toHaveBeenLastCalledWith({
      behavior: 'allow',
      updatedPermissions: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
      decisionClassification: 'user_permanent',
    });
  });

  it('缺少信任建议标记时不展示信任提示栏', () => {
    render(
      <PermissionPrompt
        permission={{
          ...permission([PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL]),
          sharedProviderTrust: { ownerName: '李毅', providerLabel: 'Antigravity' },
        }}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('shared-provider-trust-strip')).toBeNull();
  });
  it('提交中禁用按钮和快捷键，失败后允许重试', () => {
    const onRespond = vi.fn();
    const request = permission([bashRule]);
    const { rerender } = render(<PermissionPrompt permission={{ ...request, submitting: true }} onRespond={onRespond} />);
    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(button);
    }
    fireEvent.keyDown(window, { key: 'Enter' });
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe('newChat.permissionPrompt.submitting');
    rerender(<PermissionPrompt permission={{ ...request, submitting: false, submissionFailed: true }} onRespond={onRespond} />);
    expect(screen.getByRole('status').textContent).toBe('newChat.permissionPrompt.submissionFailed');
    fireEvent.click(screen.getByRole('button', { name: /allowOnce/ }));
    expect(onRespond).toHaveBeenCalledWith({ behavior: 'allow' });
  });

  it('把规则范围写进按钮文案', () => {
    render(<PermissionPrompt permission={permission([bashRule])} onRespond={vi.fn()} />);

    expect(
      screen.getByText('newChat.permissionPrompt.alwaysAllowScoped:{"scope":"Bash(curl:*)"}'),
    ).toBeTruthy();
  });

  it('规则描述不出来时退回原文案,不编造范围', () => {
    const unknownShape = { type: 'setMode', mode: 'bypassPermissions', destination: 'session' };
    render(<PermissionPrompt permission={permission([unknownShape])} onRespond={vi.fn()} />);

    expect(screen.getByText('agentIsland.native.alwaysAllowForSession')).toBeTruthy();
    expect(screen.queryByText(/alwaysAllowScoped:/)).toBeNull();
  });

  it('列不出范围时提示只讲时效,不声称范围', () => {
    render(
      <PermissionPrompt
        permission={permission([{ type: 'codexSessionApproval', destination: 'session' }])}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByTestId('tip-text').textContent).toBe(
      'newChat.permissionPrompt.alwaysAllowSessionHint',
    );
  });

  it('有范围时提示带上完整规则与范围限定', () => {
    render(<PermissionPrompt permission={permission([bashRule])} onRespond={vi.fn()} />);

    expect(screen.getByTestId('tip-text').textContent).toBe(
      'Bash(curl:*)\nnewChat.permissionPrompt.alwaysAllowScopedHint',
    );
  });

  it('放开文件夹时在按钮和提示里写明能改哪里', () => {
    const editRule = {
      type: 'addRules', behavior: 'allow', destination: 'session',
      rules: [{ toolName: 'Edit', ruleContent: '//Users/me/app/\\[id\\]/**' }],
    };
    render(<PermissionPrompt permission={permission([editRule])} onRespond={vi.fn()} />);

    const scope = 'newChat.permissionPrompt.scopeEditFolder:{"path":"/Users/me/app/[id]"}';
    expect(screen.getByText(`newChat.permissionPrompt.alwaysAllowScoped:${JSON.stringify({ scope })}`)).toBeTruthy();
    expect(screen.getByTestId('tip-text').textContent).toBe(`${scope}\nnewChat.permissionPrompt.alwaysAllowScopedHint`);
  });

  it.each(['Write', 'NotebookEdit'])('共享任务协作者为 %s 点本任务总是允许后主机接受', (toolName) => {
    const suggestions = [{
      type: 'addRules', behavior: 'allow', destination: 'session',
      rules: [{ toolName: 'Edit', ruleContent: '//Users/me/app/**' }],
    }];
    const onRespond = vi.fn();
    render(<PermissionPrompt permission={{ ...permission(suggestions), toolName }} allowPersistentGrant={false} onRespond={onRespond} />);
    fireEvent.click(screen.getByRole('button', { name: /alwaysAllowScoped/ }));
    const { behavior, updatedPermissions } = onRespond.mock.calls[0]![0];
    expect(updatedPermissions).toEqual(suggestions);

    setSharedTaskInteractionReader(() => ({ sessionId: 'task', kind: 'permission', toolName, suggestions }));
    const host = { author: { sessionId: 'task' }, isCurrent: () => true, authorize: () => true } as unknown as SharedTaskPeerCapture;
    try {
      expect(() => assertSharedTaskInvoke(host, {
        channel: 'maker:resolve-interaction',
        args: ['req-1', { kind: 'permission', behavior, permissionUpdates: updatedPermissions }],
      })).not.toThrow();
    } finally {
      setSharedTaskInteractionReader(null);
    }
  });

  it('授权项描述不全时不做范围声明', () => {
    render(
      <PermissionPrompt
        permission={permission([
          bashRule,
          { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
        ])}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('agentIsland.native.alwaysAllowForSession')).toBeTruthy();
    expect(screen.queryByText(/alwaysAllowScoped:/)).toBeNull();
    expect(screen.getByTestId('tip-text').textContent).toBe(
      'newChat.permissionPrompt.alwaysAllowSessionHint',
    );
  });

  it('多条规则用当前语言的分隔符拼接', () => {
    render(
      <PermissionPrompt
        permission={permission([
          {
            type: 'addRules',
            rules: [
              { toolName: 'Bash', ruleContent: 'curl:*' },
              { toolName: 'Bash', ruleContent: 'git:*' },
            ],
            behavior: 'allow',
            destination: 'session',
          },
        ])}
        onRespond={vi.fn()}
      />,
    );

    expect(
      screen.getByRole('button', { name: /alwaysAllowScoped:/ }).textContent,
    ).toContain('Bash(curl:*)newChat.permissionPrompt.ruleSeparatorBash(git:*)');
  });

  it('没有会话级建议时整个按钮不出现', () => {
    render(<PermissionPrompt permission={permission()} onRespond={vi.fn()} />);

    expect(screen.queryByText('agentIsland.native.alwaysAllowForSession')).toBeNull();
    expect(screen.queryByText(/alwaysAllowScoped/)).toBeNull();
    expect(screen.getByText('agentIsland.native.allowOnce')).toBeTruthy();
    expect(screen.getByText('agentIsland.native.deny')).toBeTruthy();
  });

  it('点击后原样转发 agent 建议作为授权载荷', () => {
    const onRespond = vi.fn();
    render(<PermissionPrompt permission={permission([bashRule])} onRespond={onRespond} />);

    fireEvent.click(
      screen.getByText('newChat.permissionPrompt.alwaysAllowScoped:{"scope":"Bash(curl:*)"}'),
    );

    expect(onRespond).toHaveBeenCalledWith({
      behavior: 'allow',
      updatedPermissions: [bashRule],
      decisionClassification: 'user_permanent',
    });
  });

  it('Ctrl+Enter 与点击等价', () => {
    const onRespond = vi.fn();
    render(<PermissionPrompt permission={permission([bashRule])} onRespond={onRespond} />);

    fireEvent.keyDown(window, { key: 'Enter', code: 'Enter', ctrlKey: true });

    expect(onRespond).toHaveBeenCalledWith(
      expect.objectContaining({ decisionClassification: 'user_permanent' }),
    );
  });
});

describe('PermissionPrompt 的插件安装确认', () => {
  it('首行作说明，权限清单放进可滚动区域，不显示内部参数', () => {
    const onRespond = vi.fn();
    render(
      <PermissionPrompt
        permission={{
          requestId: 'req-install',
          toolName: 'cindy.plugin.install',
          input: { ghost_id: 'weather-chip', version: '1.0.0', operation: 'install' },
          title: '安装插件「Weather」？',
          description: '版本 1.0.0 · 由 Agent 发起 · 来自 Cindy 插件市场\n确认后才会安装。\n安装后它将拥有：\n• 访问 api.weather.test',
        }}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByText('版本 1.0.0 · 由 Agent 发起 · 来自 Cindy 插件市场')).toBeTruthy();
    expect(screen.queryByText(/安装后它将拥有/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /confirmInstall/ }));
    expect(onRespond).toHaveBeenCalledOnce();
    expect(onRespond).toHaveBeenCalledWith({ behavior: 'allow' });
    onRespond.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /viewDetails/ }));
    expect(onRespond).not.toHaveBeenCalled();
    const list = screen.getByText(/安装后它将拥有/);
    expect(list.textContent).toContain('• 访问 api.weather.test');
    expect(list.textContent).not.toContain('版本 1.0.0');
    expect(screen.queryByText(/weather-chip/)).toBeNull();
    expect(screen.queryByRole('button', { name: /alwaysAllow/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /confirmInstall/ }));
    expect(onRespond).toHaveBeenCalledWith({ behavior: 'allow' });
  });

  it('本地开发插件确认卡在允许持久授权时展示始终允许按钮并回传精确 suggestion', () => {
    const onRespond = vi.fn();
    render(
      <PermissionPrompt
        permission={{
          requestId: 'req-forge-update',
          toolName: 'cindy.plugin.install',
          input: { ghost_id: 'dev-plugin', version: '1.1.0', operation: 'update', origin: 'forge' },
          title: '更新插件「Dev」？',
          description: '从 1.0.0 更新到 1.1.0\n本次更新将新增：\n• 访问 api.dev.test',
          suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
        }}
        onRespond={onRespond}
      />,
    );

    expect(screen.queryByRole('button', { name: /alwaysAllowForgePlugin/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /viewDetails/ }));
    const alwaysButton = screen.getByRole('button', { name: /alwaysAllowForgePlugin/ });
    expect(screen.getByTestId('tip-text').textContent).toBe('newChat.permissionPrompt.alwaysAllowForgePluginHint');
    fireEvent.click(alwaysButton);
    expect(onRespond).toHaveBeenCalledWith({
      behavior: 'allow',
      updatedPermissions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
      decisionClassification: 'user_permanent',
    });

    cleanup();
    const guestRespond = vi.fn();
    render(
      <PermissionPrompt
        allowPersistentGrant={false}
        permission={{
          requestId: 'req-forge-install',
          toolName: 'cindy.plugin.install',
          input: { ghost_id: 'dev-plugin', version: '1.0.0', operation: 'install', origin: 'forge' },
          title: '安装插件「Dev」？',
          description: '版本 1.0.0\n• 访问 api.dev.test',
          suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
        }}
        onRespond={guestRespond}
      />,
    );
    expect(screen.queryByRole('button', { name: /alwaysAllowForgePlugin/ })).toBeNull();
  });
});

describe('formatToolInput cindy_orca saved team batch unwrapping', () => {
  const longBatch = {
    saved_team_id: 'team-favorite-1',
    workers: Array.from({ length: 12 }, (_, idx) => ({
      role: `reviewer-${idx}`,
      label: `member-${idx}`,
      agent: 'codex',
      model: 'gpt-5-codex',
    })),
  };
  const expectedJson = JSON.stringify(longBatch, null, 2);

  it('keeps full JSON for flat and strict call_tool start_team and create_workers batches', () => {
    expect(expectedJson.length).toBeGreaterThan(500);
    expect(formatToolInput('mcp__cindy_orca__start_team', longBatch)).toBe(expectedJson);
    expect(formatToolInput('mcp__cindy_orca__create_workers', longBatch)).toBe(expectedJson);
    for (const toolName of ['mcp__cindy_orca__call_tool', 'mcp:cindy_orca:call_tool']) {
      for (const inner of ['start_team', 'create_workers']) {
        expect(formatToolInput(toolName, { name: inner, args: longBatch })).toBe(expectedJson);
      }
    }
    expect(formatToolInput('mcp:cindy_orca', {
      serverName: 'cindy_orca',
      toolName: 'call_tool',
      toolParams: { name: 'start_team', args: longBatch },
    })).toBe(expectedJson);
    expect(formatToolInput('mcp:cindy_orca', {
      serverName: 'cindy_orca',
      toolParams: { name: 'create_workers', args: longBatch },
    })).toBe(expectedJson);
  });

  it('falls back to bounded preview for malformed or non-matching call_tool payloads', () => {
    for (const [toolName, payload] of [
      ['mcp__cindy_orca__call_tool', { name: ' start_team', args: longBatch }],
      ['mcp__cindy_orca__call_tool', { name: 'start_team', args: longBatch, extra: true }],
      ['mcp__cindy_orca__call_tool', { name: 'send_to_worker', args: longBatch }],
      ['mcp__other__call_tool', { name: 'start_team', args: longBatch }],
      ['mcp:cindy_orca', { serverName: 'other', toolName: 'call_tool', toolParams: { name: 'start_team', args: longBatch } }],
      ['mcp:cindy_orca', { serverName: 'cindy_orca', toolName: 'list_workers', toolParams: { name: 'start_team', args: longBatch } }],
    ] as const) {
      const formatted = formatToolInput(toolName, payload as Record<string, unknown>);
      expect(formatted.endsWith('...')).toBe(true);
      expect(formatted).not.toBe(expectedJson);
      expect(formatted.length).toBeLessThan(expectedJson.length);
    }
  });
});

describe('PermissionPrompt 的完整内容', () => {
  const changes = [
    { path: 'README.md', kind: { type: 'update' }, diff: `+${'x'.repeat(900)}` },
    { path: '.env', kind: { type: 'update' }, diff: '+KEY=1' },
    { path: '备份.sql', kind: { type: 'delete' }, diff: '-select 1' },
  ];
  const request = (requestId: string, toolName: string, input: Record<string, unknown>): PendingPermission =>
    ({ requestId, toolName, input });
  const code = (container: HTMLElement) => container.querySelector('pre')!.textContent!;

  it('先列出全部文件和删除操作，再点开看全部改动', () => {
    const onRespond = vi.fn();
    const { container, rerender } = render(
      <PermissionPrompt permission={request('files', 'file_change', { changes })} onRespond={onRespond} />,
    );
    const p = 'newChat.permissionPrompt';
    expect(code(container)).toContain([
      `${p}.fileCount:{"defaultValue":"共 3 个文件：","total":3}`,
      `${p}.fileUpdate:{"defaultValue":"修改"} README.md`,
      `${p}.fileUpdate:{"defaultValue":"修改"} .env`,
      `${p}.fileDelete:{"defaultValue":"删除"} 备份.sql`,
    ].join('\n'));
    expect(code(container)).not.toContain('-select 1');
    expect(screen.getByText(new RegExp(`${p}.hiddenCharacters:.*"hidden":\\d+`))).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: `${p}.viewAll` }));
    expect(code(container)).toContain('-select 1');
    expect(screen.queryByText(new RegExp(`${p}.hiddenCharacters`))).toBeNull();
    expect(screen.getByRole('button', { name: `${p}.showLess` }).getAttribute('aria-expanded')).toBe('true');
    expect(onRespond).not.toHaveBeenCalled();

    rerender(<PermissionPrompt permission={request('next', 'file_change', { changes })} onRespond={onRespond} />);
    expect(code(container)).not.toContain('-select 1');
  });

  it('同时带补丁正文时仍先列出全部文件，点开能看到正文', () => {
    const { container } = render(
      <PermissionPrompt permission={request('patch', 'apply_patch', { changes, patch: '*** unique-patch' })} onRespond={vi.fn()} />,
    );
    const p = 'newChat.permissionPrompt';
    for (const path of ['README.md', '.env', '备份.sql']) expect(code(container)).toContain(path);
    expect(code(container)).not.toContain('unique-patch');
    expect(screen.getByText(new RegExp(`${p}.hiddenCharacters:.*"hidden":\\d+`))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `${p}.viewAll` }));
    expect(code(container)).toContain('-select 1');
    expect(code(container)).toContain('unique-patch');
  });

  it.each(['mcp__db__run', 'custom_tool'])('%s 的长参数可以查看全部', (toolName) => {
    const { container } = render(
      <PermissionPrompt permission={request('args', toolName, { sql: `${'x'.repeat(900)} TAIL` })} onRespond={vi.fn()} />,
    );
    expect(code(container)).not.toContain('TAIL');
    fireEvent.click(screen.getByRole('button', { name: 'newChat.permissionPrompt.viewAll' }));
    expect(code(container)).toContain('TAIL');
  });

  it('内容已经完整时不出现查看全部', () => {
    render(<PermissionPrompt permission={permission()} onRespond={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'newChat.permissionPrompt.viewAll' })).toBeNull();
  });

  it.each([
    ['bash', { command: 'npm test', name: 'browser' }, 'titleCommand', 'npm test'],
    ['write', { path: '/repo/a.ts', content: 'x', name: 'browser' }, 'titleFileWrite', '/repo/a.ts'],
    ['read', { path: '/repo/a.ts', name: 'browser' }, 'titleFileRead', '/repo/a.ts'],
    ['mcp__cindy_browser__call_tool', { name: 'browser', args: { action: 'status' } }, 'titleBrowser', 'status'],
  ])('%s 的授权内容按工具类型显示', (toolName, input, title, shown) => {
    const { container } = render(<PermissionPrompt permission={request('kind', toolName, input)} onRespond={vi.fn()} />);
    expect(container.textContent).toContain(`newChat.permissionPrompt.${title}`);
    expect(code(container)).toBe(shown);
  });
});

describe('PermissionPrompt 的带附件群发送摘要', () => {
  const longPdfName = `${'2026年第四季度财务归档与跨部门对账复核说明书'.repeat(5)}_v02.pdf`;

  function attachmentPermission(
    overrides: Partial<PendingPermission> = {},
  ): PendingPermission {
    return {
      requestId: 'attach-req-1',
      toolName: 'mcp__cindy_helper__send_group_message',
      title: '确认任务操作',
      description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
      input: {
        group_id: 'grp-1',
        text: '请查收本季度归档 PDF。',
        attachment_refs: ['ref-1'],
      },
      attachmentSummary: {
        groupName: '产品设计与体验示例群',
        isExternal: false,
        files: [{ name: '组件样式走查记录.pdf', size: 862_822 }],
        totalBytes: 862_822,
      },
      ...overrides,
    };
  }

  it('主群单份内部附件展示目标群、文件名、大小和合计，不显示话题和外部群标记', () => {
    const onRespond = vi.fn();
    const { container } = render(
      <PermissionPrompt permission={attachmentPermission()} onRespond={onRespond} />,
    );
    expect(screen.getByTestId('perm-attach-box')).toBeTruthy();
    expect(screen.getByTestId('perm-target-group').textContent).toBe('产品设计与体验示例群');
    expect(screen.queryByTestId('perm-target-topic')).toBeNull();
    expect(screen.queryByTestId('perm-external-badge')).toBeNull();
    expect(screen.getByTestId('perm-target-banner').getAttribute('data-has-topic')).toBe('false');
    expect(screen.getByTestId('perm-target-banner').getAttribute('data-external')).toBe('false');
    expect(screen.getByTestId('perm-file-row-0').textContent).toContain('组件样式走查记录.pdf');
    expect(screen.getByTestId('perm-file-row-0').textContent).toContain('842.6 KB');
    expect(screen.getByTestId('perm-total-size').textContent).toBe(
      'newChat.permissionPrompt.attachmentTotalSize:{"size":"842.6 KB"}',
    );
    expect(screen.getByTestId('perm-attachment-message').textContent).toBe(
      'newChat.permissionPrompt.attachmentMessageNote:{"text":"请查收本季度归档 PDF。"}',
    );
    expect(screen.queryByTestId('perm-files-toggle')).toBeNull();
    expect(container.querySelector('pre')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /allowOnce/ }));
    expect(onRespond).toHaveBeenCalledWith({ behavior: 'allow' });
  });

  it('话题多份与外部群展示话题标题、外部群标记和全部 2-5 份文件，且拒绝不发送', () => {
    const onRespond = vi.fn();
    render(
      <PermissionPrompt
        permission={attachmentPermission({
          toolName: 'mcp__cindy_helper__reply_group_thread',
          input: { group_id: 'grp-2', target_message_id: 'msg-1', attachment_refs: ['r1', 'r2', 'r3'] },
          attachmentSummary: {
            groupName: '外部联调群',
            isExternal: true,
            threadTitle: '桌面端确认卡信息层级讨论',
            files: [
              { name: '说明_01.pdf', size: 1_677_722 },
              { name: '对照表_02.pdf', size: 524_698 },
              { name: '清单_03.pdf', size: 2_202_010 },
            ],
            totalBytes: 4_404_430,
          },
        })}
        onRespond={onRespond}
      />,
    );
    expect(screen.getByTestId('perm-external-badge')).toBeTruthy();
    expect(screen.getByText('newChat.permissionPrompt.attachmentExternalHint')).toBeTruthy();
    expect(screen.getByTestId('perm-target-topic').textContent).toContain('桌面端确认卡信息层级讨论');
    expect(screen.getByTestId('perm-file-list').querySelectorAll('li')).toHaveLength(3);
    expect(screen.getByTestId('perm-total-size').textContent).toBe(
      'newChat.permissionPrompt.attachmentTotalSize:{"size":"4.2 MB"}',
    );
    expect(screen.queryByTestId('perm-files-toggle')).toBeNull();
    expect(screen.queryByTestId('perm-attachment-message')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /deny/ }));
    expect(onRespond).toHaveBeenCalledWith({
      behavior: 'deny',
      message: 'User denied',
      decisionClassification: 'user_reject',
    });
  });

  it('超过 5 份附件默认折叠成还有 N 份，点开列出全部并在切换请求后重置折叠态', () => {
    const onRespond = vi.fn();
    const files = Array.from({ length: 6 }, (_, index) => ({
      name: `示例文档_0${index + 1}.pdf`,
      size: (index + 1) * 512 * 1024,
    }));
    const sixFiles = attachmentPermission({
      requestId: 'six-1',
      attachmentSummary: {
        groupName: '设计外协群',
        isExternal: false,
        files,
        totalBytes: files.reduce((sum, item) => sum + item.size, 0),
      },
    });
    const { rerender } = render(<PermissionPrompt permission={sixFiles} onRespond={onRespond} />);

    expect(screen.getByTestId('perm-file-list').querySelectorAll('li')).toHaveLength(5);
    expect(screen.queryByText('示例文档_06.pdf')).toBeNull();
    const toggle = screen.getByTestId('perm-files-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('newChat.permissionPrompt.attachmentMoreFilesOne');

    fireEvent.click(toggle);
    expect(screen.getByTestId('perm-file-list').querySelectorAll('li')).toHaveLength(6);
    expect(screen.getByText('示例文档_06.pdf')).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('newChat.permissionPrompt.showLess');
    expect(onRespond).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(screen.getByTestId('perm-file-list').querySelectorAll('li')).toHaveLength(5);
    expect(screen.queryByText('示例文档_06.pdf')).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTestId('perm-file-list').querySelectorAll('li')).toHaveLength(6);
    rerender(<PermissionPrompt permission={{ ...sixFiles, requestId: 'six-2' }} onRespond={onRespond} />);
    expect(screen.getByTestId('perm-file-list').querySelectorAll('li')).toHaveLength(5);
    expect(screen.getByTestId('perm-files-toggle').getAttribute('aria-expanded')).toBe('false');
  });

  it('超过 6 份附件折叠文案带剩余数量', () => {
    const files = Array.from({ length: 7 }, (_, index) => ({
      name: `材料_${index + 1}.pdf`,
      size: 1024 * 100,
    }));
    render(
      <PermissionPrompt
        permission={attachmentPermission({
          attachmentSummary: {
            groupName: '多文件群',
            isExternal: false,
            files,
            totalBytes: 7 * 1024 * 100,
          },
        })}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByTestId('perm-files-toggle').textContent).toBe(
      'newChat.permissionPrompt.attachmentMoreFiles:{"count":2}',
    );
  });

  it('120 字超长文件名按中间省略显示，保留首尾与后缀并在悬停提示提供全名', () => {
    expect(Array.from(longPdfName).length).toBeGreaterThanOrEqual(115);
    render(
      <PermissionPrompt
        permission={attachmentPermission({
          attachmentSummary: {
            groupName: '规范示例群',
            isExternal: false,
            files: [
              { name: longPdfName, size: 3_984_589 },
              { name: '短文件名.pdf', size: 120_000 },
            ],
            totalBytes: 4_104_589,
          },
        })}
        onRespond={vi.fn()}
      />,
    );
    const names = screen.getAllByTestId('perm-file-name');
    expect(names[0].getAttribute('data-truncated')).toBe('true');
    expect(names[0].getAttribute('title')).toBeNull();
    expect(names[0].getAttribute('data-full-name')).toBe(longPdfName);
    expect(names[0].textContent).toContain('…');
    expect(names[0].textContent!.startsWith(longPdfName.slice(0, 22))).toBe(true);
    expect(names[0].textContent!.endsWith('.pdf')).toBe(true);
    expect(names[0].textContent!.length).toBeLessThan(longPdfName.length);
    expect(screen.getByTestId('tip-text').textContent).toBe(longPdfName);

    expect(names[1].getAttribute('data-truncated')).toBe('false');
    expect(names[1].textContent).toBe('短文件名.pdf');
  });

  it('带附件确认卡保留 Enter/Esc 快捷键，且焦点在展开按钮时 Enter 不误批', () => {
    const onRespond = vi.fn();
    const files = Array.from({ length: 6 }, (_, index) => ({
      name: `附件_${index + 1}.pdf`,
      size: 1024 * 256,
    }));
    render(
      <PermissionPrompt
        permission={attachmentPermission({
          attachmentSummary: {
            groupName: '测试群',
            isExternal: false,
            files,
            totalBytes: 6 * 1024 * 256,
          },
        })}
        onRespond={onRespond}
      />,
    );
    const toggle = screen.getByTestId('perm-files-toggle');
    toggle.focus();
    fireEvent.keyDown(toggle, { key: 'Enter' });
    expect(onRespond).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenLastCalledWith({ behavior: 'allow' });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onRespond).toHaveBeenCalledTimes(2);
    expect(onRespond).toHaveBeenLastCalledWith({
      behavior: 'deny',
      message: 'User denied',
      decisionClassification: 'user_reject',
    });
  });

  it('无附件摘要或摘要缺文件时回退现有原始 JSON 渲染且结构不变', () => {
    const plain: PendingPermission = {
      requestId: 'plain-1',
      toolName: 'mcp__cindy_helper__send_group_message',
      title: '确认任务操作',
      description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
      input: { group_id: 'grp-plain', text: '纯文字消息' },
    };
    const { container: baseline } = render(<PermissionPrompt permission={plain} onRespond={vi.fn()} />);
    const baselineHtml = baseline.innerHTML;
    expect(baselineHtml).toMatchInlineSnapshot(`"<div class="w-full max-w-[914px] rounded-xl border p-4 border-[var(--chat-input-border)] bg-[var(--chat-input-bg)]"><div class="flex items-center gap-2.5"><div class="min-w-0"><p class="text-15 font-medium leading-tight text-[var(--chat-input-text)]">确认任务操作</p></div></div><p class="mt-1.5 whitespace-pre-wrap break-words text-13 font-normal leading-tight text-[var(--status-bar-meta)]">请核对下面的目标、动作和完整内容。允许仅对本次操作生效。</p><div class="mt-3 overflow-auto rounded-lg border px-3.5 py-2.5 border-[var(--perm-code-border)] bg-[var(--perm-code-bg)] max-h-[120px] font-mono text-[length:calc(var(--app-code-font-size)_-_1px)] leading-relaxed text-[var(--chat-input-text)]"><pre class="whitespace-pre-wrap break-all">send_group_message {"group_id":"grp-plain","text":"纯文字消息"}</pre></div><div class="mt-4 flex flex-wrap items-center justify-end gap-2 [&amp;_button:disabled]:cursor-wait [&amp;_button:disabled]:opacity-50"><button type="button" data-press-feedback="none" class="cindy-button cindy-button-frame inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full border border-transparent text-13 font-medium transition-colors [&amp;_svg]:shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] enabled:[&amp;:not([aria-disabled=true])]:hover:[--button-face-bg:var(--button-secondary-hover)] enabled:[&amp;:not([aria-disabled=true])]:active:[--button-face-bg:var(--button-secondary-pressed)] disabled:cursor-not-allowed disabled:opacity-60 h-auto min-h-9 max-w-full gap-2 px-3 py-1.5 [--button-face-border:var(--chat-input-border)] [--button-face-bg:transparent] text-[var(--chat-input-text)]"><span>agentIsland.native.deny</span><kbd class="rounded-[4px] border px-1.5 py-px text-11 font-normal border-[var(--border-default)] bg-[var(--perm-code-bg)] text-[var(--text-secondary)]">Esc</kbd></button><button type="button" data-press-feedback="none" class="cindy-button cindy-button-frame inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full border border-transparent text-13 font-medium transition-colors [&amp;_svg]:shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] [--button-face-bg:var(--perm-allow-btn-bg)] text-[var(--perm-allow-btn-text)] enabled:[&amp;:not([aria-disabled=true])]:hover:[--button-face-bg:var(--perm-allow-btn-hover)] enabled:[&amp;:not([aria-disabled=true])]:active:[--button-face-bg:var(--perm-allow-btn-pressed)] disabled:cursor-not-allowed disabled:opacity-60 h-auto min-h-9 max-w-full gap-2 px-3 py-1.5 [--button-face-border:var(--chat-input-border)]"><span>agentIsland.native.allowOnce</span><kbd class="rounded-[4px] border px-1.5 py-px text-11 font-normal border-[var(--perm-allow-kbd-border)] bg-[var(--perm-allow-kbd-bg)] text-[var(--perm-allow-btn-text)] opacity-70">Enter</kbd></button></div></div>"`);
    expect(baseline.querySelector('[data-testid="perm-attach-box"]')).toBeNull();
    expect(baseline.querySelector('pre')?.textContent).toContain('grp-plain');

    cleanup();
    const { container: malformed } = render(
      <PermissionPrompt
        permission={{
          ...plain,
          attachmentSummary: { groupName: '空文件群', isExternal: false, files: [], totalBytes: 0 },
        }}
        onRespond={vi.fn()}
      />,
    );
    expect(malformed.innerHTML).toBe(baselineHtml);
  });

  it('字节大小格式化和中间省略处理边界值', () => {
    expect(formatAttachmentSize(0)).toBe('0.0 KB');
    expect(formatAttachmentSize(-10)).toBe('0.0 KB');
    expect(formatAttachmentSize(Number.NaN)).toBe('0.0 KB');
    expect(formatAttachmentSize(50)).toBe('0.1 KB');
    expect(formatAttachmentSize(512)).toBe('0.5 KB');
    expect(formatAttachmentSize(1024)).toBe('1.0 KB');
    expect(formatAttachmentSize(1_048_550)).toBe('1.0 MB');
    expect(formatAttachmentSize(1_048_576)).toBe('1.0 MB');
    expect(formatAttachmentSize(25 * 1024 * 1024)).toBe('25.0 MB');
    expect(formatAttachmentSize(100 * 1024 * 1024)).toBe('100.0 MB');
    expect(formatAttachmentSize(1024 * 1024 * 1024 - 100)).toBe('1.0 GB');
    expect(formatAttachmentSize(1024 * 1024 * 1024)).toBe('1.0 GB');

    expect(middleTruncateFilename('report.pdf')).toMatchObject({ display: 'report.pdf', truncated: false });
    const exactThreshold = `${'a'.repeat(31)}.pdf`;
    expect(middleTruncateFilename(exactThreshold).truncated).toBe(false);
    const overThreshold = `${'a'.repeat(32)}.pdf`;
    expect(middleTruncateFilename(overThreshold).truncated).toBe(true);
    const zwjName = `${'👨‍👩‍👧‍👦'.repeat(25)}_${'终稿'.repeat(10)}.pdf`;
    const truncated = middleTruncateFilename(zwjName);
    expect(truncated.truncated).toBe(true);
    expect(truncated.display.endsWith('.pdf')).toBe(true);
    expect(truncated.display).toContain('…');
    expect(truncated.head).toBe(`${'👨‍👩‍👧‍👦'.repeat(22)}…`);
  });

  it('makerChatStore 校验并透传合法的 attachmentSummary，拒绝异常结构', () => {
    expect(parsePermissionAttachmentSummary(null)).toBeUndefined();
    expect(parsePermissionAttachmentSummary({ groupName: '', isExternal: false, files: [{ name: 'a.pdf', size: 1 }], totalBytes: 1 })).toBeUndefined();
    expect(parsePermissionAttachmentSummary({ groupName: '群', isExternal: 'no', files: [{ name: 'a.pdf', size: 1 }], totalBytes: 1 })).toBeUndefined();
    expect(parsePermissionAttachmentSummary({ groupName: '群', isExternal: false, files: [], totalBytes: 0 })).toBeUndefined();
    expect(parsePermissionAttachmentSummary({ groupName: '群', isExternal: false, files: [{ name: 'a.pdf', size: -1 }], totalBytes: 1 })).toBeUndefined();
    expect(parsePermissionAttachmentSummary({ groupName: '群', isExternal: false, files: [{ name: 'a.pdf', size: 10 }], totalBytes: Number.NaN })).toBeUndefined();

    const parsed = parsePermissionAttachmentSummary({
      groupName: '  财务群  ',
      isExternal: true,
      threadTitle: '  月结报销  ',
      files: [{ name: ' 报销单.pdf ', size: 2048 }],
      totalBytes: 2048,
    });
    expect(parsed).toEqual({
      groupName: '财务群',
      isExternal: true,
      threadTitle: '月结报销',
      files: [{ name: '报销单.pdf', size: 2048 }],
      totalBytes: 2048,
    });
  });
});
