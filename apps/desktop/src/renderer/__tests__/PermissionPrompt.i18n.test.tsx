// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAutoReviewAskText } from '../../main/maker-host/autoReviewAskText';
import i18n from '@/i18n';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { McpAppPermissionPrompt } from '@/components/chat/McpAppPermissionPrompt';
import { handleStreamEvent, makerChatStore } from '@/lib/makerChatStore';

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

describe('PermissionPrompt i18n', () => {
  it.each(['noRequest', 'guestNoRequest', 'guestMemory'] as const)(
    'translates %s from the execution host when the UI language changes',
    async ask => {
      const en = createAutoReviewAskText(key => i18n.t(key, { lng: 'en' }))(ask);
      const zh = createAutoReviewAskText(key => i18n.t(key, { lng: 'zh-CN' }))(ask);
      expect(en).not.toBe(zh);
      for (const reason of [en, zh]) {
        render(<PermissionPrompt permission={{
          requestId: reason, toolName: 'Bash', input: { command: 'pwd' }, autoReviewReason: reason,
        }} onRespond={vi.fn()} />);
      }
      expect(screen.getAllByText(`自动审批需要你决定：${zh}`)).toHaveLength(2);
      await act(async () => { await i18n.changeLanguage('en'); });
      expect(screen.getAllByText(`Auto review needs your decision: ${en}`)).toHaveLength(2);
    },
  );

  it.each([
    ['No verified user request authorizes this action; confirm to proceed.', '未找到可核实的用户请求来授权此操作，请确认是否继续。'],
    ['This action is too large for automatic review in full, so it needs your confirmation.', '操作内容过长，自动审批无法完整检查，请确认是否继续。'],
    ["Someone other than the owner asked for this. Reading or changing the owner's saved memory needs the owner's confirmation.", '此请求由其他人发起。读取或修改账户所有者保存的记忆，需要本人确认。'],
    ['No verified user request authorizes this action; confirm to proceed. Additional context.', 'No verified user request authorizes this action; confirm to proceed. Additional context.'],
    ['Unknown review explanation.', 'Unknown review explanation.'],
  ])('renders the review explanation in the active language: %s', async (reason, translated) => {
    const command = 'printf "%s" "中文 --flag"';
    const onRespond = vi.fn();
    render(<PermissionPrompt permission={{
      requestId: 'review', toolName: 'Bash', input: { command }, autoReviewReason: reason,
    }} onRespond={onRespond} />);
    expect(screen.getByText(`自动审批需要你决定：${translated}`)).toBeTruthy();
    await act(async () => { await i18n.changeLanguage('en'); });
    expect(screen.getByText(`Auto review needs your decision: ${reason}`)).toBeTruthy();
    expect(screen.getByText(command)).toBeTruthy();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it.each([
    ['This action is too large for automatic review in full, so it needs your confirmation.', '操作内容过长，自动审批无法完整检查，请确认是否继续。'],
    ['Automatic review could not complete, so this action needs your confirmation.', '自动审批没完成，请确认要不要允许这次操作。'],
  ])('localizes the host explanation on MCP App cards: %s', (autoReviewReason, translated) => {
    const snapshot = { ...makerChatStore.getSnapshot('review-app'), pendingAppPermissions: [{
      requestId: 'review-app', toolName: 'read', input: {},
      autoReviewReason,
      mcpApp: { clientId: 'card', serverId: 'fixture', title: 'Fixture', scope: 'once' as const },
    }] };
    const getSnapshot = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
    try {
      render(<McpAppPermissionPrompt sessionId="review-app" />);
      expect(screen.getByText(translated)).toBeTruthy();
    } finally { getSnapshot.mockRestore(); }
  });

  it('asks through the companion identity while retaining the exact operation and decision', () => {
    const onRespond = vi.fn();
    render(<PermissionPrompt companion={{ id: 'writer', name: '阿橘' }}
      permission={{ requestId: 'writer-permission', toolName: 'Bash', input: { command: 'git push origin draft' } }}
      onRespond={onRespond} />);
    expect(screen.getByText('阿橘 想请你确认一下')).toBeTruthy();
    expect(screen.getByText('git push origin draft')).toBeTruthy();
    expect(screen.queryByText('本任务总是允许')).toBeNull();
    fireEvent.click(screen.getByText('允许一次'));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ behavior: 'allow' });
  });

  it('uses the selected UI language for Cindy-owned permission copy', () => {
    render(
      <PermissionPrompt
        permission={{
          requestId: 'permission-1',
          toolName: 'exec',
          displayName: 'PowerShell',
          input: { command: 'Get-ChildItem' },
          title: 'Allow Codex to run this command?',
          description: 'Provider-supplied reason stays verbatim.',
          suggestions: [{ destination: 'session' }],
        }}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('允许运行这条命令？')).toBeTruthy();
    expect(screen.getByText('Get-ChildItem')).toBeTruthy();
    expect(screen.getByText('拒绝')).toBeTruthy();
    expect(screen.getByText('本任务总是允许')).toBeTruthy();
    expect(screen.getByText('允许一次')).toBeTruthy();
    expect(screen.queryByText('Allow Codex to run this command?')).toBeNull();
    expect(screen.getByText('Provider-supplied reason stays verbatim.')).toBeTruthy();
  });

  it('replaces English harness file titles with a localized one and shows the path', () => {
    render(
      <PermissionPrompt
        permission={{
          requestId: 'permission-2',
          toolName: 'file_change',
          input: { path: '/tmp/example.txt' },
          title: 'Allow Codex to edit /tmp/example.txt?',
        }}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('允许修改文件？')).toBeTruthy();
    expect(screen.getByText('/tmp/example.txt')).toBeTruthy();
    expect(screen.queryByText('Allow Codex to edit /tmp/example.txt?')).toBeNull();
  });

  it('localizes the tool fallback when no richer title is available', () => {
    render(
      <PermissionPrompt
        permission={{
          requestId: 'permission-3',
          toolName: 'WebFetch',
          input: { url: 'https://example.com' },
        }}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('允许 WebFetch？')).toBeTruthy();
  });

  it('shows why Auto review asked and names the plugin being called', () => {
    render(
      <PermissionPrompt
        permission={{
          requestId: 'permission-ask',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'cindy-github', tool: 'call_tool', args: { name: 'add_repo_collaborator', args: { username: 'octo' } } },
          autoReviewReason: '这会给 octo 开通仓库权限，你只让我查看协作者。',
        }}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('允许使用插件「cindy-github」？')).toBeTruthy();
    expect(screen.getByText('自动审批需要你决定：这会给 octo 开通仓库权限，你只让我查看协作者。')).toBeTruthy();
    expect(screen.getByText('add_repo_collaborator {"username":"octo"}')).toBeTruthy();
  });

  it('preserves the Host title and operation for an internal MCP confirmation', () => {
    const onRespond = vi.fn();
    render(<PermissionPrompt permission={{ requestId: 'mcp-permission',
      toolName: 'mcp__cindy_scheduler__schedule_delete', title: '确认任务操作',
      input: { id: 'completed-followup' } }} onRespond={onRespond} />);
    expect(screen.getByText('确认任务操作')).toBeTruthy();
    expect(screen.getByText('schedule_delete {"id":"completed-followup"}')).toBeTruthy();
    expect(screen.queryByText(/允许使用插件/)).toBeNull();
    fireEvent.click(screen.getByText('允许一次'));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ behavior: 'allow' });
  });

  it('keeps the session boundary explicit in the English approval label', async () => {
    await i18n.changeLanguage('en');

    render(
      <PermissionPrompt
        permission={{
          requestId: 'permission-4',
          toolName: 'exec',
          input: { command: 'pwd' },
          suggestions: [{ destination: 'session' }],
        }}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('Always allow for this session')).toBeTruthy();
  });

  it('explains that auto-review failed and this click only confirms the current action', () => {
    render(
      <PermissionPrompt
        permission={{
          requestId: 'permission-unavailable',
          toolName: 'exec',
          input: { command: 'npx tsc --noEmit' },
          title: 'Allow Codex to run this command?',
          description: 'Automatic review could not finish, so this action needs your confirmation.',
          autoReviewUnavailable: true,
          sourceDescription: '来源：Telegram · 开发群\n原消息：检查仓库',
        }}
        onRespond={vi.fn()}
      />,
    );

    expect(screen.getByText('自动审批没完成，请确认要不要允许这次操作。')).toBeTruthy();
    expect(screen.getByText(/来源：Telegram · 开发群/)).toBeTruthy();
    expect(screen.queryByText('Automatic review could not finish, so this action needs your confirmation.')).toBeNull();
  });
  it('explains quota exhaustion on the confirmation card', () => {
    render(<PermissionPrompt permission={{ requestId: 'quota', toolName: 'exec', input: { command: 'npm run build' },
      autoReviewUnavailable: true, autoReviewQuotaExhausted: true }} onRespond={vi.fn()} />);
    expect(screen.getByText(/自动审批模型的配额已耗尽/)).toBeTruthy();
    expect(screen.queryByText(/完全访问/)).toBeNull();
  });

  it.each([undefined, 'PRIVATE_UPSTREAM_BODY'])('localizes quota exhaustion in MCP App approval details (reason=%s)', autoReviewReason => {
    const snapshot = { ...makerChatStore.getSnapshot('quota-app'), pendingAppPermissions: [{
      requestId: 'quota-app', toolName: 'read', input: {}, autoReviewUnavailable: true,
      autoReviewQuotaExhausted: true, autoReviewReason,
      mcpApp: { clientId: 'card', serverId: 'fixture', title: 'Fixture', scope: 'once' as const },
    }] };
    const getSnapshot = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
    try {
      render(<McpAppPermissionPrompt sessionId="quota-app" />);
      expect(screen.getByText(/自动审批模型的配额已耗尽/)).toBeTruthy();
      expect(screen.queryByText(/PRIVATE_UPSTREAM_BODY|完全访问/)).toBeNull();
    } finally { getSnapshot.mockRestore(); }
  });

  it('shows the remote device label in the title for cross-device ghost_call prompts while keeping local prompts unchanged', async () => {
    const { rerender } = render(
      <PermissionPrompt
        permission={{
          requestId: 'remote-plugin-zh',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'feishu', device: 'dev-office', tool: 'read_messages', args: { limit: 5 } },
        }}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText('允许在「dev-office」上使用插件「feishu」？')).toBeTruthy();

    await act(async () => {
      await i18n.changeLanguage('en');
    });
    rerender(
      <PermissionPrompt
        permission={{
          requestId: 'remote-plugin-en',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'feishu', device: 'dev-office', tool: 'read_messages', args: { limit: 5 } },
        }}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText('Allow the feishu plugin on dev-office?')).toBeTruthy();

    rerender(
      <PermissionPrompt
        permission={{
          requestId: 'local-plugin-en',
          toolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'feishu', device: 'local', tool: 'read_messages' },
        }}
        onRespond={vi.fn()}
      />,
    );
    expect(screen.getByText('Allow the feishu plugin?')).toBeTruthy();
  });

  it('localizes group attachment summary in zh-CN and en and preserves it through makerChatStore', async () => {
    const summary = {
      groupName: '外部联调群',
      isExternal: true,
      threadTitle: '季度汇报',
      files: Array.from({ length: 6 }, (_, index) => ({
        name: `文件_${index + 1}.pdf`,
        size: 1024 * 512,
      })),
      totalBytes: 6 * 1024 * 512,
    };
    const nextState = handleStreamEvent(makerChatStore.getSnapshot('attach-i18n-session'), {
      sessionId: 'attach-i18n-session',
      type: 'permission_request',
      data: {
        sessionId: 'attach-i18n-session',
        requestId: 'attach-i18n-1',
        toolName: 'mcp__cindy_helper__reply_group_thread',
        input: { group_id: 'grp-1', target_message_id: 'msg-1', text: '请查收', attachment_refs: ['r1'] },
        attachmentSummary: summary,
      },
    });
    expect(nextState.pendingPermission?.attachmentSummary).toEqual(summary);

    const { rerender } = render(
      <PermissionPrompt permission={nextState.pendingPermission!} onRespond={vi.fn()} />,
    );
    expect(screen.getByText('发往')).toBeTruthy();
    expect(screen.getByText('外部群')).toBeTruthy();
    expect(screen.getByText('话题：')).toBeTruthy();
    expect(screen.getByText('附件 · 共 6 份')).toBeTruthy();
    expect(screen.getByText('合计 3.0 MB')).toBeTruthy();
    expect(screen.getByText('还有 1 份')).toBeTruthy();
    expect(screen.getByText('附言：请查收')).toBeTruthy();

    await act(async () => {
      await i18n.changeLanguage('en');
    });
    rerender(<PermissionPrompt permission={nextState.pendingPermission!} onRespond={vi.fn()} />);
    expect(screen.getByText('Send to')).toBeTruthy();
    expect(screen.getByText('External group')).toBeTruthy();
    expect(screen.getByText('Topic:')).toBeTruthy();
    expect(screen.getByText('Attachments · 6 files')).toBeTruthy();
    expect(screen.getByText('Total 3.0 MB')).toBeTruthy();
    expect(screen.getByText('1 more file')).toBeTruthy();
    expect(screen.getByText('Message: 请查收')).toBeTruthy();
  });

});
