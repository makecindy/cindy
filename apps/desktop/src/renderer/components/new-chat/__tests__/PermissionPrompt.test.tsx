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

import { formatToolInput, PermissionPrompt } from '../PermissionPrompt';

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
        const envelope = { name: inner, args: JSON.stringify(longBatch) };
        expect(formatToolInput(toolName, envelope)).toBe(expectedJson);
        expect(formatToolInput('mcp:cindy_orca', { toolName: 'call_tool', toolParams: envelope })).toBe(expectedJson);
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
      ['mcp__cindy_orca__call_tool', { name: 'start_team', args: JSON.stringify(JSON.stringify(longBatch)) }],
      ['mcp__cindy_orca__call_tool', { name: 'create_workers', args: JSON.stringify([longBatch]) }],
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
