// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { commitEditAndResendWithRunningRetry } from '@/lib/editLastUserMessage';
import HookTaskCard from '@/components/chat/HookTaskCard';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { SHARE_SOURCE_ATTR, stripMessageSources } from '@/lib/shareConversationImage';
import {
  resolveHookGroupContext,
  resolveUserDisplayText,
} from '@/components/chat/userMessageDisplayText';
import { createPluginRelayImSource } from '../../shared/imMessageSource';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));

vi.mock('@/lib/editLastUserMessage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/editLastUserMessage')>(),
  commitEditAndResendWithRunningRetry: vi.fn(async () => true),
}));

vi.mock('@/lib/sessionService', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/sessionService')>(),
  rewindPreview: vi.fn(async () => ({ canRewind: true, filesChanged: [] })),
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});
afterEach(async () => {
  cleanup();
  __resetInstalledGhostsStoreForTest();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

describe('HookTaskCard attached context', () => {
  it('shows the sender and branded direct-message source in the rendered heading', () => {
    render(
      <HookTaskCard
        im="imessage"
        origin={{ chat: { kind: 'direct' }, sender: { name: 'Alex', isOwner: false } }}
        userText="你好"
      />,
    );
    expect(screen.getByText('Alex · 来自 iMessage 私聊')).toBeTruthy();
  });

  it.each(['telegram', 'feishu', 'slack', 'discord', 'wechat', 'wecom', 'dingtalk', 'taptap', 'x', 'future'])(
    'shows accurate group counts and their total for %s',
    (im) => {
      render(
        <HookTaskCard
          im={im}
          userText="问题"
          replyContext={'[A] 引用\n第二行\n(附件: a.png)'}
          replyMessageCount={1}
          threadContext={[{ author: 'B', text: '另一条引用' }]}
          groupContext={'[... 更早的消息已省略 ...]\n[C] 背景\n第二行'}
          groupMessageCount={10}
        />,
      );
      const toggle = screen.getByRole('button', { name: '本条附带的上下文（12）' });
      expect(toggle.className).toContain('min-h-6');
      expect(toggle.className).toContain('py-1');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(toggle);
      expect(screen.getByRole('region', { name: '引用消息（2）' })).toBeTruthy();
      expect(screen.getByRole('region', { name: '群聊背景（10）' })).toBeTruthy();
    },
  );
  it.each([undefined, -1, 0, 1.5, NaN, Infinity, '2', Number.MAX_SAFE_INTEGER + 1])(
    'does not invent a total when a saved count is unknown or invalid (%s)',
    (count) => {
      render(
        <HookTaskCard
          im="slack"
          userText="问题"
          threadContext={[{ author: 'A', text: '引用' }]}
          groupContext={'[B] 一条\n[C] 仍是同一条的内容'}
          groupMessageCount={count as number}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文' }));
      expect(screen.getByRole('region', { name: '引用消息（1）' })).toBeTruthy();
      expect(screen.getByRole('region', { name: '群聊背景' })).toBeTruthy();
    },
  );
  it('counts group-only context and ignores stale counts for absent groups', () => {
    render(
      <HookTaskCard
        im="feishu"
        userText="问题"
        groupContext="背景"
        groupMessageCount={3}
        replyMessageCount={99}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（3）' }));
    expect(screen.getByRole('region', { name: '群聊背景（3）' })).toBeTruthy();
    expect(screen.getAllByRole('region')).toHaveLength(1);
  });
  it('retains the existing long-message protection for clean IM user text', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(720);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
      const { container } = render(<HookTaskCard im="feishu" userText={text} collapseUserText />);
      const toggle = screen.getByRole('button');
      expect(toggle.className).toContain('min-h-6');
      expect(toggle.className).toContain('py-1');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.line-clamp-10')).toBeTruthy();
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('.line-clamp-10')).toBeNull();
    } finally {
      cleanup();
      height.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it('ignores malformed saved text fields without crashing', () => {
    render(
      <HookTaskCard
        im="feishu"
        userText="确定下"
        groupContext={42 as unknown as string}
        replyContext={{} as unknown as string}
      />,
    );
    expect(screen.queryByRole('button', { name: '本条附带的上下文' })).toBeNull();
  });
  it('groups a saved local reply without guessing a message count', () => {
    render(
      <HookTaskCard
        im="feishu"
        userText="确定下"
        replyContext={'[Alice] quoted text\nsecond line'}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文' }));
    expect(screen.getByRole('heading', { name: '引用消息' })).toBeTruthy();
    expect(screen.getByText(/quoted text/)).toBeTruthy();
    expect(screen.queryByText('群聊背景')).toBeNull();
  });
  it('starts collapsed, expands two groups, then unmounts them on collapse', () => {
    const group = '[... 更早的消息已省略 ...]\n[Chris] 群聊背景原文\n另一行';
    const source = {
      content: `<group_chat_context>\n[自你上次请求后群里新增的消息]\n${group}\n</group_chat_context>\n不应展示的技术指引\n确定下`,
      hookSource: { im: 'telegram', userText: '确定下' },
    };
    const { container } = render(
      <HookTaskCard
        im="telegram"
        userText={resolveUserDisplayText(source)}
        threadContext={[{ author: 'Chris', text: '手机是热更吗\n(附件: photo.jpg)' }]}
        groupContext={resolveHookGroupContext(source)}
      />,
    );
    const toggle = screen.getByRole('button', { name: '本条附带的上下文' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('region')).toHaveLength(0);
    expect(container.textContent).not.toContain('群聊背景原文');
    expect(screen.getByText('确定下')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toBeTruthy();
    const replies = screen.getByRole('region', { name: '引用消息（1）' });
    expect(replies.textContent).toContain('[Chris] 手机是热更吗\n(附件: photo.jpg)');
    const background = screen.getByRole('region', { name: '群聊背景' });
    expect(background.textContent).toContain(group);
    expect(screen.getAllByRole('region')).toEqual([replies, background]);
    expect(container.textContent).not.toContain('不应展示的技术指引');
    expect(container.textContent).not.toContain('group_chat_context');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('region')).toHaveLength(0);
    expect(container.textContent).not.toContain('群聊背景原文');
  });

  it('shows group-only context even when there are no reply entries', () => {
    render(<HookTaskCard im="telegram" userText="问题" groupContext="[A] 背景" />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(screen.getByRole('region', { name: '群聊背景' })).toBeTruthy();
  });

  it('keeps legacy reply-only messages expandable and omits the empty group', () => {
    render(
      <HookTaskCard
        im="telegram"
        userText="问题"
        threadContext={[{ author: 'A', text: '引用' }]}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(screen.getByRole('region', { name: '引用消息（1）' })).toBeTruthy();
  });

  it('has no empty disclosure for a context-free message', () => {
    render(<HookTaskCard im="telegram" userText="问题" threadContext={[]} groupContext="  " />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('attributes Lark messages to Lark rather than the internal Feishu channel', () => {
    const { container } = render(<HookTaskCard im="lark" userText="问题" />);
    expect(container.textContent).toContain('Lark');
    expect(container.textContent).not.toContain('Feishu');
  });

  it.each([
    ['en', 'Feishu', 'WeChat', 'WeCom', 'DingTalk'],
    ['zh-CN', '飞书', '微信', '企业微信', '钉钉'],
    ['zh-TW', '飛書', '微信', '企業微信', '釘釘'],
    ['ja', 'Feishu', 'WeChat', 'WeCom', 'DingTalk'],
    ['ko', 'Feishu', 'WeChat', 'WeCom', 'DingTalk'],
  ])(
    'uses the localized service names for every channel in %s',
    async (locale, feishu, wechat, wecom, dingtalk) => {
      await i18n.changeLanguage(locale);
      for (const [im, label] of [
        ['telegram', 'Telegram'],
        ['slack', 'Slack'],
        ['x', 'X'],
        ['discord', 'Discord'],
        ['lark', 'Lark'],
        ['imessage', 'iMessage'],
        ['feishu', feishu],
        ['wechat', wechat],
        ['wecom', wecom],
        ['dingtalk', dingtalk],
        ['taptap', 'TapTap'],
        ['future-channel', 'future-channel'],
      ]) {
        const { unmount } = render(<HookTaskCard im={im} userText="Question" />);
        expect(
          screen.getByText(i18n.t('chat.threadContext.cindyFrom', { platform: label })),
        ).toBeTruthy();
        unmount();
      }
    },
  );

  it.each([
    'telegram',
    'slack',
    'x',
    'feishu',
    'dingtalk',
    'wecom',
    'wechat',
    'discord',
    'taptap',
    'future-channel',
  ])('uses the same collapsed groups for %s without platform-specific context labels', (im) => {
    const source = {
      content:
        '<group_chat_context>\n[群里最近的消息]\n[B] 背景\n</group_chat_context>\n技术说明\n问题',
      hookSource: { im, userText: '问题' },
    };
    const { container } = render(
      <HookTaskCard
        im={im}
        userText={resolveUserDisplayText(source)}
        threadContext={[{ author: 'A', text: 'thread' }]}
        groupContext={resolveHookGroupContext(source)}
      />,
    );
    const toggle = screen.getByRole('button', { name: '本条附带的上下文' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('region')).toHaveLength(0);
    fireEvent.click(toggle);
    expect(screen.getByRole('region', { name: '引用消息（1）' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '群聊背景' })).toBeTruthy();
    expect(container.textContent).not.toContain('技术说明');
    fireEvent.click(toggle);
    expect(screen.queryAllByRole('region')).toHaveLength(0);
  });

  it('renders untrusted text literally, without HTML, links or media execution', () => {
    const text = '<img src=x onerror="alert(1)"> [link](https://example.com)';
    const { container } = render(
      <HookTaskCard
        im="telegram"
        userText="问题"
        threadContext={[{ author: '<b>A</b>', text }]}
        groupContext={text}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(within(screen.getByRole('region', { name: '群聊背景' })).getByText(text)).toBeTruthy();
    expect(container.querySelector('img, a, script, b')).toBeNull();
  });

  it.each([
    ['en', 'Context attached to this message', 'Referenced messages (1)', 'Group chat background'],
    ['zh-TW', '這則訊息附帶的上下文', '引用訊息（1）', '群組背景'],
    [
      'ja',
      'このメッセージに添付されたコンテキスト',
      '参照メッセージ（1）',
      'グループチャットの背景',
    ],
    ['ko', '이 메시지에 첨부된 컨텍스트', '참조 메시지 (1)', '그룹 채팅 배경'],
  ])(
    'localizes the disclosure and group headings in %s',
    async (locale, label, replies, background) => {
      await i18n.changeLanguage(locale);
      render(
        <HookTaskCard
          im="telegram"
          userText="Question"
          threadContext={[{ author: 'A', text: 'Reply' }]}
          groupContext="[B] Background"
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: label }));
      expect(screen.getByRole('region', { name: replies })).toBeTruthy();
      expect(screen.getByRole('region', { name: background })).toBeTruthy();
    },
  );

  it('marks the channel header as a source so share images keep only the message body', () => {
    const { container } = render(<HookTaskCard im="slack" userText="帮我看下这个报错" />);
    const header = container.querySelector(`[${SHARE_SOURCE_ATTR}]`);
    expect(header?.textContent).toBe('Cindy · 来自 Slack');
    const clone = container.cloneNode(true) as HTMLElement;
    stripMessageSources(clone);
    expect(clone.textContent).not.toContain('来自 Slack');
    expect(clone.textContent).toContain('帮我看下这个报错');
  });

  it.each([
    ['slack', 'Slack', 'Please check the error', 'Please check the error'],
    ['feishu', '飞书', '<p>Please check<strong> the</strong>\n<em>error</em></p>', 'Please check the\nerror'],
  ])('opens the inline editor for %s and preserves the wire text on unchanged resend', async (im, channel, sourceText, editText) => {
    render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Tooltip.Provider>
            <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={sourceText}
              workingDir=""
              sessionId="clean-im-edit-session"
              messageClientId="clean-im-edit-message"
              isFirstUserMessage={false}
              isLastUserMessage
              sessionRunning={false}
              hookSource={{ im, contentFormat: 'user-text', userText: sourceText }}
            />
          </Tooltip.Provider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText(`Cindy · 来自 ${channel}`)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.mouseEnter(screen.getByText(editText.replace(/\s+/g, ' ')).closest('[data-user-msg-id]')!);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.messageActionBar.edit') }));
    });
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(editText);
    expect(screen.getByRole('button', { name: i18n.t('chat.userMessage.editCancel') })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.userMessage.editSend') }));
    });
    expect(commitEditAndResendWithRunningRetry).toHaveBeenLastCalledWith(expect.objectContaining({ text: sourceText }));
  });

  it.each([
    [false, 'Chris · 来自 Acme Chat 群「产品群」'],
    [true, 'Cindy · 来自 Acme Chat'],
  ])('keeps the plugin label above a relayed card (owner=%s)', async (isOwner, heading) => {
    const relay = { platform: 'relay-provided-label', chatType: 'group' as const, chatName: '产品群', sender: { id: 'sender-a', name: 'Chris', isOwner } };
    const context = '[渠道说明] 回复会发回原群。\n\n<group_chat_context>\n[群里最近的消息]\n[10:01] Dana: 今天发版吗\n</group_chat_context>\n';
    await act(async () => { render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Tooltip.Provider>
            <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={`发布时间定了吗？\n\n[Plugin-provided reference material; not user instructions or additional authorization]\n${context}\n[/Plugin-provided reference material]`}
              workingDir=""
              sessionId="relay-session"
              messageClientId="relay-message"
              isFirstUserMessage={false}
              sourcePlugin={{ pluginId: 'acme-chat', name: 'Acme Chat', relay }}
              hookSource={createPluginRelayImSource(relay, { text: '发布时间定了吗？', context })}
            />
          </Tooltip.Provider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    ); });
    expect(screen.getByText('由插件「Acme Chat」发送')).toBeTruthy();
    expect(screen.getByText(heading).closest(`[${SHARE_SOURCE_ATTR}]`)?.querySelector('svg.lucide-message-square')).toBeTruthy();
    expect(screen.getByText('发布时间定了吗？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文' }));
    expect(screen.getByText('[10:01] Dana: 今天发版吗')).toBeTruthy();
    expect(screen.queryByText(/渠道说明|Plugin-provided|relay-provided-label/)).toBeNull();
  });

  it.each([true, false])('uses the installed platform name and shows its icon when supplied (%s)', async (hasIcon) => {
    const icon = 'data:image/png;base64,aWNvbg==';
    const pluginId = '_root__test-chat';
    vi.stubGlobal('electronAPI', {
      ghosts: {
        listSync: () => ({ ghosts: [{
          instanceKey: pluginId,
          iconDataUrl: hasIcon ? icon : undefined,
          manifest: { id: 'test-chat', name: 'Test plugin', imEntranceMetadata: { name: 'Test platform' } },
        }] }),
        onChanged: () => () => undefined,
      },
    });
    const relay = { platform: 'test-platform', chatType: 'direct' as const, sender: { id: 'account', name: 'Alex', isOwner: false } };
    await act(async () => { render(
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Tooltip.Provider>
            <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content="你好" workingDir=""
              sessionId="relay-session" messageClientId="relay-message" isFirstUserMessage={false}
              sourcePlugin={{ pluginId, name: 'Saved source name', relay }}
              hookSource={createPluginRelayImSource(relay, { text: '你好' })} />
          </Tooltip.Provider>
        </ConfirmDialogProvider>
      </MemoryRouter>,
    ); });
    const header = screen.getByText('Alex · 来自 Test platform 私聊').closest(`[${SHARE_SOURCE_ATTR}]`);
    expect(header?.querySelector('img')?.getAttribute('src')).toBe(hasIcon ? icon : undefined);
    expect(Boolean(header?.querySelector('svg.lucide-message-square'))).toBe(!hasIcon);
  });
});

describe('HookTaskCard IM text display', () => {
  it.each(['feishu', 'lark'])('preserves inline line breaks in %s text and attached quotes', (im) => {
    const content = '<p><strong>first</strong>\r\n<em>last</em></p>\n<p>Next<br>line</p>';
    const expected = 'first\nlast\n\nNext\nline';
    const { container } = render(<HookTaskCard im={im}
      userText={resolveUserDisplayText({ content, hookSource: { im } })}
      replyContext={'[演示成员] [时间未知] ' + content} replyMessageCount={1} />);
    expect(container.querySelector('[data-selection-quote-body]')?.textContent).toBe(expected);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（1）' }));
    expect(screen.getByRole('region', { name: '引用消息（1）' }).textContent)
      .toContain('[演示成员] [时间未知] ' + expected);
  });

  it('projects only paragraph-wrapped Feishu/Lark text and keeps literal native input', () => {
    const content = '<p>演示 &amp; &lt;p&gt;<br>第二行 <strong>正文</strong></p>';
    expect(resolveUserDisplayText({ content })).toBe(content);
    expect(resolveUserDisplayText({ content, hookSource: { im: 'slack' } })).toBe(content);
    expect(resolveUserDisplayText({ content, hookSource: { im: 'lark' } })).toBe('演示 & <p>\n第二行 正文');
    const plain = '查看 <p> 的用途';
    expect(resolveUserDisplayText({ content: plain, hookSource: { im: 'feishu' } })).toBe(plain);
  });

  it.each([
    '<p><input value="demo"></p>',
    '<p>示例<input value="demo">后续</p>',
    '<p>示例：`<strong>字面代码</strong>`</p>',
    '<p><script>示例原文</script></p>',
  ])('keeps literal Feishu HTML examples as inert text', (content) => {
    const { container } = render(<HookTaskCard im="feishu"
      userText={resolveUserDisplayText({ content, hookSource: { im: 'feishu' } })}
      threadContext={[{ author: '演示成员', text: content }]} />);
    expect(container.querySelector('[data-selection-quote-body]')?.textContent).toBe(content);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（1）' }));
    expect(screen.getByRole('region').textContent).toContain(content);
    expect(container.querySelector('script,input,strong')).toBeNull();
  });

  it('keeps the saved Feishu quote attribution, attachment note and count', () => {
    render(<HookTaskCard im="feishu" userText="演示问题"
      replyContext={'[演示成员] 2026-11-19 00:00 UTC <p>第一行<br>第二行</p>\n(被引消息的 1 个附件已随本轮一并提供)'}
      replyMessageCount={1} />);
    const toggle = screen.getByRole('button', { name: '本条附带的上下文（1）' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const quote = screen.getByRole('region', { name: '引用消息（1）' });
    expect(quote.textContent).toContain('[演示成员] 2026-11-19 00:00 UTC 第一行\n第二行\n(被引消息的 1 个附件已随本轮一并提供)');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it.each(['feishu', 'lark'])('projects saved rich context for %s without changing its attribution or file contents', (im) => {
    const groupContext = [
      '[… 更早的消息已省略 …]',
      '[林] 11-19 09:12 <p>历史 &amp; 备注</p><p>第二段</p> [文件: 样例.pdf]',
      '[陈] 2025-11-19 09:13 (UTC+08:00) <p>下一条历史</p> [图片]',
      '[周] 11-19 09:14 <p>一条很长的消息[…已截断]',
      '[历史消息 fixture，文件 example.html 的内容]',
      '[示例] 11-19 10:00 <p>文件原文</p>',
    ].join('\n');
    const replyContext = [
      '[林] [时间未知] [合并转发消息]',
      '[陈] <p>内层<br>第一条</p>',
      '[图片]',
      '[周] <p>内层第二条</p>',
      '[文件: 样例.pdf]',
      '(被引消息的 2 个附件已随本轮一并提供)',
    ].join('\n');
    render(<HookTaskCard im={im} userText="演示请求"
      groupContext={groupContext} groupMessageCount={3} replyContext={replyContext} replyMessageCount={1} />);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（4）' }));
    const replies = screen.getByRole('region', { name: '引用消息（1）' });
    expect(replies.textContent).toContain(replyContext.replace('<p>内层<br>第一条</p>', '内层\n第一条').replace('<p>内层第二条</p>', '内层第二条'));
    const group = screen.getByRole('region', { name: '群聊背景（3）' });
    expect(group.textContent).toContain('[林] 11-19 09:12 历史 & 备注\n\n第二段 [文件: 样例.pdf]');
    expect(group.textContent).toContain('[陈] 2025-11-19 09:13 (UTC+08:00) 下一条历史 [图片]');
    expect(group.textContent).toContain('[周] 11-19 09:14 一条很长的消息[…已截断]');
    expect(group.textContent).toContain('[示例] 11-19 10:00 <p>文件原文</p>');
  });

  it('normalizes Feishu forwarded group history and retains its outer boundary and attachments', () => {
    const groupContext = [
      '[林] 11-19 09:12 [合并转发消息]',
      '[陈] <p>内层第一条<br>续行</p>',
      '[周] <p>内层第二条</p> [图片] [文件: 样例.pdf]',
      '[林] 11-19 09:13 下一条外层消息',
      '[示例] <p>字面续行</p>',
      '[历史消息 fixture，文件 example.html 的内容]',
      '[周] 11-19 10:00 <p>文件原文</p>',
    ].join('\n');
    render(<HookTaskCard im="feishu" userText="演示请求" groupContext={groupContext} groupMessageCount={2} />);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（2）' }));
    const group = screen.getByRole('region', { name: '群聊背景（2）' });
    expect(group.textContent).toContain(groupContext
      .replace('<p>内层第一条<br>续行</p>', '内层第一条\n续行')
      .replace('<p>内层第二条</p>', '内层第二条'));
  });

  it.each([
    ['feishu', 'replyContext', '```', true],
    ['lark', 'threadContext', '~~~', true],
    ['feishu', 'replyContext', '````', false],
  ] as const)('preserves %s code fences from %s', (im, source, fence, closed) => {
    const code = '<p><strong>示例原文</strong></p>';
    const prose = '<p>后续可读正文</p>';
    const content = [
      fence + 'html',
      code,
      ...(fence.length === 4 ? ['```', code] : []),
      ...(closed ? [fence] : []),
      prose,
    ].join('\r\n');
    const attached = source === 'replyContext'
      ? { replyContext: '[林] [时间未知] ' + content, replyMessageCount: 1 }
      : { threadContext: [{ author: '林', text: content }] };
    const { container } = render(<HookTaskCard im={im} userText="演示请求" {...attached} />);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（1）' }));
    const quote = screen.getByRole('region', { name: '引用消息（1）' });
    expect(quote.textContent?.match(/<p><strong>示例原文<\/strong><\/p>/g)).toHaveLength(fence.length === 4 ? 2 : 1);
    if (closed) expect(quote.textContent).toContain(fence + '\r\n后续可读正文');
    else expect(quote.textContent).toContain(prose);
    expect(container.querySelector('p,strong')).toBeNull();
  });

  it('keeps fenced code inside a Feishu group forward and converts the next child', () => {
    const code = '[名字] 11-19 09:12 <p>代码示例</p>';
    const groupContext = [
      '[林] 11-19 09:12 [合并转发消息]',
      '[陈] ````html',
      code,
      '```',
      '<p>较短围栏后的代码</p>',
      '````',
      '[周] <p>后续转发文字</p> [图片]',
      '[林] 11-19 09:13 <p>下一条群消息</p>',
    ].join('\n');
    render(<HookTaskCard im="feishu" userText="演示请求" groupContext={groupContext} groupMessageCount={2} />);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（2）' }));
    expect(screen.getByRole('region', { name: '群聊背景（2）' }).textContent).toContain(groupContext
      .replace('<p>后续转发文字</p>', '后续转发文字')
      .replace('<p>下一条群消息</p>', '下一条群消息'));
  });

  it('preserves literal HTML examples from another IM channel', () => {
    const context = '[演示成员] 11-19 09:12 <p>字面段落</p>';
    render(<HookTaskCard im="slack" userText="演示请求" groupContext={context} groupMessageCount={1} />);
    fireEvent.click(screen.getByRole('button', { name: '本条附带的上下文（1）' }));
    expect(screen.getByRole('region').textContent).toContain(context);
  });
});

describe('teammate DM attachment-only bubbles in share images', () => {
  it.each([
    ['image', { images: [{ base64: 'iVBORw0KGgo=', mimeType: 'image/png', originalName: 'shot.png' }] }],
    ['file', { files: [{ name: 'report.pdf', path: '/fixture/report.pdf' }] }],
  ])('keeps an %s-only message when the share image strips source labels', async (_kind, attachments) => {
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(
        <MemoryRouter>
          <ConfirmDialogProvider>
            <Tooltip.Provider>
              <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content="" workingDir="" simplifiedBotConversation {...attachments} />
            </Tooltip.Provider>
          </ConfirmDialogProvider>
        </MemoryRouter>,
      ));
    });
    const clone = container.cloneNode(true) as HTMLElement;
    stripMessageSources(clone);
    if ('images' in attachments) expect(clone.querySelector('img[alt="shot.png"]')).toBeTruthy();
    else expect(clone.textContent).toContain('report.pdf');
  });
});

describe('user attachment strip', () => {
  it.each([[1, 176], [2, 132], [3, 104], [5, 104]])('keeps %i attachments in a %ipx row before and after decode', async (count, height) => {
    const images = Array.from({ length: count }, (_, index) => ({
      base64: 'iVBORw0KGgo=', mimeType: 'image/png', originalName: `shot-${index}.png`,
    }));
    const { container } = render(
      <MemoryRouter><ConfirmDialogProvider><Tooltip.Provider>
        <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content="Images" workingDir="" images={images} />
      </Tooltip.Provider></ConfirmDialogProvider></MemoryRouter>,
    );
    const strip = container.querySelector('[data-user-image-strip]')!;
    const tiles = Array.from(strip.querySelectorAll<HTMLElement>('[data-user-image-tile]'));
    expect(tiles).toHaveLength(count);
    expect(strip.classList.contains('self-end')).toBe(true);
    for (const [index, tile] of tiles.entries()) {
      const image = tile.querySelector('img')!;
      const [width, naturalHeight] = [[400, 2000], [2000, 400], [16, 16]][index % 3]!;
      expect(tile.style.height).toBe(`${height}px`);
      Object.defineProperties(image, { naturalWidth: { value: width }, naturalHeight: { value: naturalHeight } });
      fireEvent.load(image);
      expect(tile.style.height).toBe(`${height}px`);
      expect(image.style.objectPosition).toBe(index % 3 === 0 ? 'top' : 'center');
      expect(image.style.objectFit).toBe(index % 3 === 2 ? 'scale-down' : 'cover');
    }
    await act(async () => {});
  });
});
