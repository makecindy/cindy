import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../i18n.desktop';

import { layoutTelegramCard } from '@cindy/im';
import type { InteractionRequest } from '@cindy/maker-core';

import {
  cancelHookInteraction,
  composeInteractionCard,
  registerHookInteraction,
  resolveHookInteraction,
} from '../interactions';

const ASK: InteractionRequest = {
  kind: 'ask_user_question',
  requestId: 'int-1',
  questions: [
    {
      question: '用哪个方案实现?',
      header: '方案选择',
      options: [{ label: '方案 A' }, { label: '方案 B', description: '慢但稳' }],
    },
  ],
};


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('composeInteractionCard', () => {
  it('ask: 只渲染第一道问题, 按钮->answers 用 question 全文做 key', () => {
    const composed = composeInteractionCard(ASK)!;
    expect(composed.card.title).toContain('方案选择');
    expect(composed.card.body).toBe('用哪个方案实现?');
    expect(composed.card.buttons.map((b) => b.id)).toEqual(['ask:0', 'ask:1']);
    expect(composed.decisions.get('ask:1')).toEqual({
      kind: 'ask_user_question',
      answers: { '用哪个方案实现?': '方案 B' },
    });
    expect(composed.defaultDecision).toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
  });

  it('ask: 无选项降级为单个"继续"按钮(空答案); 无问题返回 null', () => {
    const noOptions = composeInteractionCard({
      kind: 'ask_user_question',
      requestId: 'int-2',
      questions: [{ question: '继续吗?' }],
    })!;
    expect(noOptions.card.buttons.map((b) => b.id)).toEqual(['ask:continue']);
    expect(noOptions.decisions.get('ask:continue')).toEqual({
      kind: 'ask_user_question',
      answers: { '继续吗?': '' },
    });
    expect(
      composeInteractionCard({ kind: 'ask_user_question', requestId: 'int-3', questions: [] }),
    ).toBeNull();
  });

  it('ask: 选项超过 6 个截断(与 IM MAX_OPTIONS 一致)', () => {
    const many = composeInteractionCard({
      kind: 'ask_user_question',
      requestId: 'int-4',
      questions: [
        { question: 'q', options: Array.from({ length: 9 }, (_, i) => ({ label: `选项${i}` })) },
      ],
    })!;
    expect(many.card.buttons).toHaveLength(6);
  });

  it('plan_review: 批准/打回按钮, 正文截断 1500, 超时默认 deny+dismissed', () => {
    const composed = composeInteractionCard({
      kind: 'plan_review',
      requestId: 'int-5',
      plan: 'x'.repeat(2000),
    })!;
    expect(composed.card.buttons.map((b) => b.id)).toEqual(['plan:approve', 'plan:reject']);
    expect(composed.card.body.length).toBeLessThanOrEqual(1501);
    expect(composed.decisions.get('plan:approve')).toEqual({
      kind: 'plan_review',
      behavior: 'allow',
    });
    expect(composed.defaultDecision).toMatchObject({
      kind: 'plan_review',
      behavior: 'deny',
      dismissed: true,
    });
  });

  it('permission: 三按钮卡(允许一次/本任务总是允许/拒绝), 超时默认拒绝', () => {
    const composed = composeInteractionCard({
      kind: 'permission',
      requestId: 'int-6',
      toolName: 'Bash',
      input: { command: 'rm -rf dist' },
      displayName: '运行命令',
      description: '在工作目录执行 shell 命令',
    })!;
    expect(composed.card.title).toContain('运行命令');
    expect(composed.card.body).toContain('Bash');
    expect(composed.card.body).toContain('rm -rf dist');
    expect(composed.card.buttons).toEqual([
      { id: 'perm:allow', label: '允许一次', style: 'primary' },
      { id: 'perm:always', label: '本任务总是允许', style: 'default' },
      { id: 'perm:deny', label: '拒绝', style: 'danger' },
    ]);
    expect(composed.decisions.get('perm:allow')).toEqual({ kind: 'permission', behavior: 'allow' });
    expect(composed.decisions.get('perm:always')).toEqual({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [
        { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' },
      ],
    });
    expect(composed.decisions.get('perm:deny')).toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'user_denied',
    });
    expect(composed.defaultDecision).toEqual({
      kind: 'permission',
      behavior: 'deny',
      reason: 'hook_interaction_timeout',
    });
  });

  it('permission: 一次性 ACP 权限请求只渲染允许一次和拒绝', () => {
    const composed = composeInteractionCard({
      kind: 'permission',
      requestId: 'int-acp-once',
      toolName: 'Run shell command',
      input: { command: 'ls' },
      metadata: {
        permissionScope: 'once',
        acpToolKind: 'execute',
        acpOptions: [
          { name: 'Allow once', kind: 'allow_once' },
          { name: 'Always allow', kind: 'allow_always' },
          { name: 'Reject', kind: 'reject_once' },
        ],
      },
    })!;
    expect(composed.card.buttons.map((b) => b.id)).toEqual(['perm:allow', 'perm:deny']);
    expect(composed.decisions.has('perm:always')).toBe(false);
    expect(composed.decisions.get('perm:allow')).toEqual({ kind: 'permission', behavior: 'allow' });
  });

  it('permission: 标题优先级 displayName > title > toolName; 入参摘要截断', () => {
    const byTitle = composeInteractionCard({
      kind: 'permission',
      requestId: 'int-7',
      toolName: 'Bash',
      input: {},
      title: '要跑命令',
    })!;
    expect(byTitle.card.title).toContain('要跑命令');
    const byTool = composeInteractionCard({
      kind: 'permission',
      requestId: 'int-8',
      toolName: 'Bash',
      input: {},
    })!;
    expect(byTool.card.title).toContain('Bash');
    expect(byTool.card.body).not.toContain('```');
    const huge = composeInteractionCard({
      kind: 'permission',
      requestId: 'int-9',
      toolName: 'Write',
      input: { content: 'x'.repeat(5000) },
    })!;
    expect(huge.card.body.length).toBeLessThan(750);
  });

  it('permission: 多文件改动先列全文件，并写明没显示的字数', () => {
    const { card } = composeInteractionCard({
      kind: 'permission',
      requestId: 'int-files',
      toolName: 'file_change',
      input: { changes: [
        { path: 'README.md', kind: { type: 'update' }, diff: '+x'.repeat(2000) },
        { path: '备份.sql', kind: { type: 'delete' }, diff: '-x' },
      ] },
    })!;
    expect(card.body).toContain('共 2 个文件：\n修改 README.md\n删除 备份.sql');
    expect(card.body).toMatch(/还有 \d+ 个字没有显示/);
  });

  it('permission: 超时按默认拒绝并回调 fallback', async () => {
    vi.useFakeTimers();
    try {
      const composed = composeInteractionCard({
        kind: 'permission',
        requestId: 'int-10',
        toolName: 'Bash',
        input: {},
      })!;
      const fallback = vi.fn();
      const p = registerHookInteraction({
        interactionId: 'int-perm-t',
        composed,
        onFallback: fallback,
        timeoutMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toEqual({
        kind: 'permission',
        behavior: 'deny',
        reason: 'hook_interaction_timeout',
      });
      expect(fallback).toHaveBeenCalledWith('等待授权超时，已拒绝该权限请求');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('permission 卡片完整、原样显示操作内容', () => {
  const compose = (command: string, extra: Partial<Extract<InteractionRequest, { kind: 'permission' }>> = {}) =>
    composeInteractionCard({ kind: 'permission', requestId: 'int-full', toolName: 'Bash', input: { command }, ...extra })!;
  const ids = (composed: ReturnType<typeof compose>) => composed.card.buttons.map((button) => button.id);

  it.each([
    ['多行', 'first-line arg\nsecond-line'],
    ['格式符号', 'echo `date` **a** _b_ [c](https://example.com) # d'],
    ['实体符号', 'cat <in.txt && echo "&amp;" > out.txt'],
    ['超过原预览上限', `${'printf line;\n'.repeat(120)}echo last`],
  ])('%s：整段放在代码块里，排版后与原文一致，可以批准', (_name, command) => {
    const composed = compose(command);
    expect(composed.card.body.endsWith(`\n\`\`\`\n${command}\n\`\`\``)).toBe(true);
    expect(ids(composed)).toEqual(['perm:allow', 'perm:always', 'perm:deny']);
    const { html } = layoutTelegramCard(composed.card);
    const shown = html.slice(html.indexOf('<pre><code>') + 11, html.lastIndexOf('</code></pre>'));
    expect(shown.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).toBe(command);
  });

  it.each([
    ['内容太长', 'x'.repeat(5000), {}],
    ['转义后太长', '&'.repeat(1500), {}],
    ['说明太长', 'ls', { description: '说明'.repeat(2500) }],
    ['说明排版后太长', 'ls', { description: '`a` '.repeat(400) }],
    ['自带代码块标记', 'cat <<EOF\n```\ntext\nEOF', {}],
  ])('%s：不能批准，提示去 Cindy 处理，仍可拒绝', async (_name, command, extra) => {
    const composed = compose(command, extra);
    expect(ids(composed)).toEqual(['perm:deny']);
    expect([...composed.decisions.keys()]).toEqual(['perm:deny']);
    expect(composed.card.body).toContain('请在 Cindy 中查看完整内容并处理');
    expect(composed.card.body.match(/```/g)).toHaveLength(2);

    const pending = registerHookInteraction({ interactionId: 'int-full', composed, onFallback: vi.fn() });
    expect(resolveHookInteraction('int-full', 'perm:allow')).toBe(false);
    expect(resolveHookInteraction('int-full', 'perm:always')).toBe(false);
    expect(resolveHookInteraction('int-full', 'perm:deny')).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: 'deny', reason: 'user_denied' });
  });

  it.each([
    ['说明本身很长', '说明'.repeat(2500), 'ls'],
    ['说明有大量行内代码', '`a` '.repeat(400), 'ls'],
    ['说明有大量引用行', '> a\n'.repeat(500), 'ls'],
    ['说明有大量实体符号', '&'.repeat(3000), 'x'.repeat(5000)],
    ['说明有大量代码块标记', '```\n'.repeat(800), 'x'.repeat(5000)],
    ['说明和操作内容排版后都很长', '&'.repeat(3000), '&'.repeat(5000)],
  ])('%s：不完整的卡片在各渠道上限内，提示和预览都看得到', (_name, description, command) => {
    const { card } = compose(command, { description, displayName: '&'.repeat(80) });
    const notice = '请在 Cindy 中查看完整内容并处理';
    const preview = command.slice(0, 600);
    const { html } = layoutTelegramCard(card);
    const shown = html.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(shown).toContain(notice);
    expect(shown.slice(shown.lastIndexOf('<pre><code>'))).toContain(preview);
    expect(html.endsWith('</code></pre>')).toBe(true);
    expect(html).not.toContain('…</code></pre>');

    const plain = `${card.title}\n\n${card.body}`;
    const slackEscaped = plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    expect(slackEscaped.length).toBeLessThanOrEqual(3900);
    expect(plain.length).toBeLessThanOrEqual(3700);
    expect(Buffer.byteLength(JSON.stringify(JSON.stringify(plain)))).toBeLessThan(28 * 1024);
    expect(card.body.startsWith('这里没有完整显示')).toBe(true);
    expect(card.buttons.map((button) => button.id)).toEqual(['perm:deny']);
  });

  it('不完整的卡片里，放得下的说明不裁短', () => {
    const { card } = compose('x'.repeat(5000), { description: '清理构建产物' });
    expect(card.body).toContain('\n清理构建产物\n工具：`Bash`\n```\n');
  });

  it.each([
    ['横线分隔线', '---\n'.repeat(100), 'x'.repeat(2900)],
    ['星号分隔线', ' *** \n'.repeat(100), 'x'.repeat(2700)],
    ['单列表格', '|\n|---\n\n'.repeat(150), 'x'.repeat(2000)],
    ['本机图片引用加实体符号', '![a](xdt-image://session/a.png)\n'.repeat(60), '&'.repeat(480)],
  ])('说明里有很多%s：Slack 排版后放不下时不能批准', (_name, description, command) => {
    const { card } = compose(command, { description });
    expect(card.buttons.map((button) => button.id)).toEqual(['perm:deny']);
    expect(card.body.startsWith('这里没有完整显示')).toBe(true);
    expect(card.body.endsWith('\n```')).toBe(true);
  });

  it('少量分隔线，以及操作内容自己的分隔线，不影响批准', () => {
    const command = `${'---\n'.repeat(800)}echo done`;
    expect(ids(compose(command, { description: '说明\n---' }))).toContain('perm:allow');
  });

  it('说明里的代码块标记不影响后面的操作内容', () => {
    const composed = compose('ls -la\npwd', { description: '说明\n```' });
    expect(composed.card.body.match(/```/g)).toHaveLength(2);
    expect(composed.card.body.endsWith('\n```\nls -la\npwd\n```')).toBe(true);
    expect(ids(composed)).toContain('perm:allow');
  });
});

describe('挂起注册表', () => {
  it('按钮回流: resolveHookInteraction 配对成功, 未知按钮保持挂起', async () => {
    const composed = composeInteractionCard(ASK)!;
    const fallback = vi.fn();
    const p = registerHookInteraction({
      interactionId: 'int-a',
      composed,
      onFallback: fallback,
    });
    expect(resolveHookInteraction('int-a', 'ask:nope')).toBe(false);
    expect(resolveHookInteraction('int-a', 'ask:0')).toBe(true);
    expect(resolveHookInteraction('int-a', 'ask:0')).toBe(false);
    await expect(p).resolves.toEqual({
      kind: 'ask_user_question',
      answers: { '用哪个方案实现?': '方案 A' },
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  it('超时: 按默认自决并回调 fallback(发 interaction.cancel 用)', async () => {
    vi.useFakeTimers();
    try {
      const composed = composeInteractionCard(ASK)!;
      const fallback = vi.fn();
      const p = registerHookInteraction({
        interactionId: 'int-b',
        composed,
        onFallback: fallback,
        timeoutMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(p).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
      expect(fallback).toHaveBeenCalledWith(composed.fallbackReason);
      expect(resolveHookInteraction('int-b', 'ask:0')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('收口取消: cancelHookInteraction 按默认自决, reason 用调用方文案', async () => {
    const composed = composeInteractionCard(ASK)!;
    const fallback = vi.fn();
    const p = registerHookInteraction({
      interactionId: 'int-c',
      composed,
      onFallback: fallback,
    });
    expect(cancelHookInteraction('int-c', '任务已结束')).toBe(true);
    expect(cancelHookInteraction('int-c', '任务已结束')).toBe(false);
    await expect(p).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
    expect(fallback).toHaveBeenCalledWith('任务已结束');
  });
});

it.each(['once', 'session'])('page scope %s controls the existing Hook answer choices', scope => {
  const result = composeInteractionCard({ kind: 'permission', requestId: 'page', toolName: 'Interactive view: edit', input: {},
    metadata: { mcpApp: { scope } }, suggestions: scope === 'session' ? [{ destination: 'session' }] : undefined })!;
  expect(result.card.buttons.some(button => button.id === 'perm:always')).toBe(scope === 'session');
  expect(result.decisions.has('perm:always')).toBe(scope === 'session');
});

describe('hook card copy follows the UI language', () => {
  beforeEach(() => setMainLocale('en'));

  it('English UI renders English buttons, reusing the in-app wording for the same actions', () => {
    const composed = composeInteractionCard({
      kind: 'permission',
      requestId: 'r-en',
      toolName: 'Bash',
      input: { command: 'ls' },
    } as InteractionRequest);
    expect(composed?.card.title).toBe('🔐 Permission request: Bash');
    expect(composed?.card.buttons.map((b) => b.label)).toEqual([
      'Allow once',
      'Always allow for this session',
      'Deny',
    ]);
    expect(composed?.fallbackReason).toBe('Timed out waiting for approval. The permission request was denied.');
  });
});
