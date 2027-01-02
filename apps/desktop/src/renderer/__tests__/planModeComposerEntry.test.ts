// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => true }),
}));

vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: () => null,
}));

import { ExtraDirsButton } from '@/components/new-chat/ExtraDirsButton';
import { AtMentionPanel } from '@/components/new-chat/AtMentionPanel';
import { PlanActionCard } from '@/components/new-chat/PlanActionCard';
import { collectUnsentWork } from '@/lib/unsentWork';
import { PlanModeIndicator } from '@/components/new-chat/PlanModeIndicator';
import { PlanViewerCard } from '@/components/new-chat/PlanViewerCard';
import {
  buildComposerSuggestionEntries,
  nextEnabledSuggestionIndex,
  type ComposerSuggestionAction,
  type ComposerSuggestionEntry,
  type ComposerPluginSuggestion,
} from '@/lib/composerSuggestion';

const iosSimulatorPluginSuggestion: ComposerPluginSuggestion = {
  item: {
    type: 'plugin-command',
    name: 'iOS Simulator',
    relPath: 'cindy://host-capability/ios-simulator',
    pluginId: 'ios-simulator',
  },
};

const disabledIOSSimulatorPluginSuggestion: ComposerPluginSuggestion = {
  ...iosSimulatorPluginSuggestion,
  disabled: true,
  disabledReason: 'extraDirs.pluginDisabled',
};

const skillOnlyPluginSuggestion: ComposerPluginSuggestion = {
  item: {
    type: 'plugin-command',
    name: 'Skill only',
    relPath: 'cindy://plugin/skill-only',
    pluginId: 'skill-only',
  },
  disabled: true,
  disabledReason: 'extraDirs.pluginAgentInvoked',
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('统一 composer 建议入口', () => {
  it('ExtraDirsButton 显示目录名并保留 MorphPopover 触发器与按下态', () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      createElement(ExtraDirsButton, {
        extraDirsCount: 2,
        extraDirs: ['/refs/design', 'D:\\work\\research'],
        hasReferenceDirs: true,
        open: false,
        onOpenChange,
        panel: createElement('div', {}, 'panel'),
      }),
    );
    expect(screen.getByText('design')).toBeTruthy();
    expect(screen.getByText('research')).toBeTruthy();
    const trigger = screen.getByLabelText('extraDirs.menuAria');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(onOpenChange).toHaveBeenCalledWith(true);

    rerender(
      createElement(ExtraDirsButton, {
        extraDirsCount: 2,
        extraDirs: ['/refs/design', 'D:\\work\\research'],
        hasReferenceDirs: true,
        open: true,
        onOpenChange,
        panel: createElement('div', {}, 'panel'),
      }),
    );
    expect(
      screen.getByRole('button', { name: 'extraDirs.menuAria' }).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  // #14959: unit regression through the real trigger; counts alone hid the selected folders.
  it('excludes system library slots, summarizes overflow and updates names after removal', () => {
    const props = {
      extraDirsCount: 4,
      extraDirs: ['cindy-library:system', '/refs/design', 'D:\\work\\research', String.raw`/refs/notes\archive` + '\\/', '/refs/assets'],
      hasReferenceDirs: true,
      open: false,
      onOpenChange: vi.fn(),
      panel: createElement('div', {}, 'directory list'),
    };
    const { rerender } = render(createElement(ExtraDirsButton, props));
    expect(screen.getByText('design').getAttribute('title')).toBe('/refs/design');
    expect(screen.getByText('research')).toBeTruthy();
    expect(screen.getByText(String.raw`notes\archive` + '\\')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.queryByText('assets')).toBeNull();
    expect(screen.queryByText('system')).toBeNull();
    fireEvent.click(screen.getByLabelText('extraDirs.menuAria'));
    expect(props.onOpenChange).toHaveBeenCalledWith(true);
    rerender(createElement(ExtraDirsButton, { ...props, extraDirsCount: 1, extraDirs: ['/refs/assets'] }));
    expect(screen.getByText('assets')).toBeTruthy();
    expect(screen.queryByText('design')).toBeNull();
    expect(screen.queryByText('+1')).toBeNull();
  });

  it('计划模式、协同与 Plugin 进入同一 AtMentionPanel', () => {
    const onPlanToggle = vi.fn();
    const actions: ComposerSuggestionAction[] = [
      {
        id: 'new-goal',
        label: 'goal.newGoalMenuItem',
        run: vi.fn(),
      },
      {
        id: 'plan-mode',
        label: 'planMode.menuItem',
        checked: true,
        run: () => onPlanToggle(false),
      },
      {
        id: 'collaboration',
        label: 'newChat.collaboration.modeLabel',
        checked: false,
        disabled: true,
        disabledReason: 'policy unavailable',
        run: vi.fn(),
      },
    ];
    const entries = buildComposerSuggestionEntries({
      query: '',
      actions,
      resources: [],
      plugins: [
        {
          item: {
            type: 'plugin-command',
            name: 'Cindy Art',
            relPath: 'art',
            pluginId: 'cindy-art',
          },
        },
      ],
    });
    const onSelect = (entry: ComposerSuggestionEntry) => {
      if (entry.kind === 'action') entry.action.run();
    };
    render(
      createElement(AtMentionPanel, {
        query: '',
        state: { kind: 'ready', items: [], truncated: false },
        entries,
        focusedIndex: 0,
        onFocusedIndexChange: vi.fn(),
        onSelect,
        onClose: vi.fn(),
        onRetry: vi.fn(),
      }),
    );

    expect(screen.getByText('goal.newGoalMenuItem')).toBeTruthy();
    expect(screen.getByText('Cindy Art')).toBeTruthy();
    const plan = screen.getByRole('menuitemcheckbox', { name: 'planMode.menuItem' });
    expect(plan.getAttribute('aria-checked')).toBe('true');
    expect(plan.className).toContain('rounded-lg');
    expect(plan.className).toContain('px-2.5');
    expect(plan.className).toContain('h-[36px]');
    expect(plan.className).not.toContain('hover:bg-');
    expect(plan.hasAttribute('data-menu-row')).toBe(true);
    expect(plan.getAttribute('data-state')).toBe('checked');
    fireEvent.click(plan);
    expect(onPlanToggle).toHaveBeenCalledWith(false);
    expect(
      (
        screen.getByRole('menuitemcheckbox', {
          name: 'newChat.collaboration.modeLabel: policy unavailable',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it('键盘导航跳过 disabled 条目', () => {
    const entries: ComposerSuggestionEntry[] = [
      {
        kind: 'action',
        action: { id: 'new-goal', label: 'goal', disabled: true, run: vi.fn() },
      },
      {
        kind: 'action',
        action: { id: 'plan-mode', label: 'plan', checked: false, run: vi.fn() },
      },
    ];
    expect(nextEnabledSuggestionIndex(entries, 1, 1)).toBe(1);
    expect(nextEnabledSuggestionIndex(entries, 0, 1)).toBe(1);
    expect(nextEnabledSuggestionIndex(entries, 1, -1)).toBe(1);
  });

  it('引用目录管理复用统一面板的独立 section，移除按钮支持键盘访问', async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn();
    const entries = buildComposerSuggestionEntries({
      query: '',
      actions: [{ id: 'add-extra-dir', label: 'extraDirs.add', run: vi.fn() }],
      resources: [],
      plugins: [],
    });
    render(
      createElement(AtMentionPanel, {
        query: '',
        state: { kind: 'ready', items: [], truncated: false },
        entries,
        focusedIndex: 0,
        onFocusedIndexChange: vi.fn(),
        onSelect: vi.fn(),
        onClose: vi.fn(),
        onRetry: vi.fn(),
        referenceDirs: { dirs: ['/repo-shared'], onRemove },
      }),
    );
    expect(screen.getByText('extraDirs.sectionTitle')).toBeTruthy();
    expect(screen.getByText('repo-shared')).toBeTruthy();
    const removeButton = screen.getByLabelText('extraDirs.remove');
    expect(removeButton.className).toContain('focus-visible:opacity-100');
    expect(removeButton.className).toContain('focus-visible:ring-2');
    removeButton.focus();
    expect(document.activeElement).toBe(removeButton);
    await user.keyboard('{Enter}');
    expect(onRemove).toHaveBeenCalledWith('/repo-shared');
  });

  it('空目录只显示一个添加入口，不显示重复标题或空状态', () => {
    const run = vi.fn();
    render(createElement(AtMentionPanel, {
      query: '',
      state: { kind: 'ready', items: [], truncated: false },
      entries: [{ kind: 'action', action: { id: 'add-extra-dir', label: 'extraDirs.add', run } }],
      focusedIndex: 0,
      onFocusedIndexChange: vi.fn(),
      onSelect: (entry) => { if (entry.kind === 'action') entry.action.run(); },
      onClose: vi.fn(),
      onRetry: vi.fn(),
      referenceDirs: { dirs: [], onRemove: vi.fn() },
      writableDirs: { dirs: [], onRemove: vi.fn() },
    }));
    expect(screen.queryByText('extraDirs.sectionTitle')).toBeNull();
    expect(screen.queryByText('extraDirs.empty')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'extraDirs.add' }));
    expect(run).toHaveBeenCalledOnce();
  });

  it('没有添加入口时仍能在统一列表移除旧授权，分别调用原来的撤销路径', () => {
    const removeReference = vi.fn();
    const removeWritable = vi.fn();
    render(createElement(AtMentionPanel, {
      query: '',
      state: { kind: 'ready', items: [], truncated: false },
      entries: [],
      focusedIndex: 0,
      onFocusedIndexChange: vi.fn(),
      onSelect: vi.fn(),
      onClose: vi.fn(),
      onRetry: vi.fn(),
      referenceDirs: { dirs: ['/reference'], onRemove: removeReference },
      writableDirs: { dirs: ['/output'], onRemove: removeWritable },
    }));
    expect(screen.getAllByRole('list')).toHaveLength(1);
    expect(screen.getByText('reference')).toBeTruthy();
    expect(screen.getByText('output')).toBeTruthy();
    const buttons = screen.getAllByLabelText('extraDirs.remove');
    fireEvent.click(buttons[1]!);
    expect(removeWritable).toHaveBeenCalledWith('/output');
    expect(removeReference).not.toHaveBeenCalled();
    fireEvent.click(buttons[0]!);
    expect(removeReference).toHaveBeenCalledWith('/reference');
  });

  it('已停用优先显示停用状态；可用但无直接入口的 Skill 标为 Agent 自动调用', () => {
    const disabledEntries = buildComposerSuggestionEntries({
      query: '',
      actions: [],
      resources: [],
      plugins: [disabledIOSSimulatorPluginSuggestion],
    });
    const { rerender } = render(
      createElement(AtMentionPanel, {
        query: '',
        state: { kind: 'ready', items: [], truncated: false },
        entries: disabledEntries,
        focusedIndex: 0,
        onFocusedIndexChange: vi.fn(),
        onSelect: vi.fn(),
        onClose: vi.fn(),
        onRetry: vi.fn(),
        embedded: true,
      }),
    );
    expect(screen.getByText('extraDirs.pluginDisabled')).toBeTruthy();

    const skillOnlyEntries = buildComposerSuggestionEntries({
      query: '',
      actions: [],
      resources: [],
      plugins: [skillOnlyPluginSuggestion],
    });
    rerender(
      createElement(AtMentionPanel, {
        query: '',
        state: { kind: 'ready', items: [], truncated: false },
        entries: skillOnlyEntries,
        focusedIndex: 0,
        onFocusedIndexChange: vi.fn(),
        onSelect: vi.fn(),
        onClose: vi.fn(),
        onRetry: vi.fn(),
        embedded: true,
      }),
    );
    expect(screen.getByText('extraDirs.pluginAgentInvoked')).toBeTruthy();
  });

  it('embedded 面板跟 Morph 壳等宽且锁死横向滚动;独立 @ 面板仍是 480',
    () => {
      const entries = buildComposerSuggestionEntries({
        query: '',
        actions: [{ id: 'new-goal', label: 'goal', run: vi.fn() }],
        resources: [],
        plugins: [],
      });
      const props = {
        query: '',
        state: { kind: 'ready' as const, items: [], truncated: false },
        entries,
        focusedIndex: 0,
        onFocusedIndexChange: vi.fn(),
        onSelect: vi.fn(),
        onClose: vi.fn(),
        onRetry: vi.fn(),
      };
      const { container, rerender } = render(
        createElement(AtMentionPanel, { ...props, embedded: true }),
      );
      const embeddedScroller = container.querySelector('.overflow-y-auto');
      expect(embeddedScroller).toBeTruthy();
      expect(embeddedScroller?.className).toContain('w-full');
      expect(embeddedScroller?.className).toContain('overflow-x-hidden');
      expect(embeddedScroller?.className).not.toContain('w-[480px]');

      rerender(createElement(AtMentionPanel, props));
      const standaloneScroller = container.querySelector('.overflow-y-auto');
      expect(standaloneScroller?.className).toContain('w-[480px]');
      expect(standaloneScroller?.className).toContain('overflow-x-hidden');
    });
});

describe('PlanModeIndicator 激活 chip', () => {
  it('渲染标题与提示, 点 X 触发退出', () => {
    const onExit = vi.fn();
    render(createElement(PlanModeIndicator, { onExit }));
    expect(screen.getByText('planMode.indicator.title')).toBeTruthy();
    expect(screen.getByText('planMode.indicator.hint')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('planMode.exit'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('disabled 时隐藏退出按钮', () => {
    render(createElement(PlanModeIndicator, { onExit: () => {}, disabled: true }));
    expect(screen.queryByLabelText('planMode.exit')).toBeNull();
  });
});

describe('PlanActionCard 取消(Esc)与 ⏎ 去重', () => {
  it('取消是次级动作:不渲染独立取消行, Esc(非编辑态)触发 onCancel', () => {
    const onCancel = vi.fn();
    render(createElement(PlanActionCard, { requestId: 'pr-2', onRespond: vi.fn(), onCancel }));
    expect(screen.queryByText('newChat.planReview.cancel')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledWith('pr-2');
  });

  it('编辑反馈时批准行 ⏎ 隐藏; 发送按钮常驻, 仅在有文字时可点击发送', async () => {
    const onRespond = vi.fn();
    const { container, rerender } = render(
      createElement(PlanActionCard, { requestId: 'pr-4', onRespond, onCancel: vi.fn() }),
    );
    const enterIcons = () => container.querySelectorAll('svg.lucide-corner-down-left');
    expect(enterIcons()).toHaveLength(1);

    rerender(
      createElement(PlanActionCard, { requestId: 'pr-4', onRespond, onCancel: vi.fn(), hasNewComment: true }),
    );
    expect(await collectUnsentWork()).toEqual(['question']);
    rerender(
      createElement(PlanActionCard, { requestId: 'pr-4', onRespond, onCancel: vi.fn(), hasNewComment: false }),
    );
    expect(await collectUnsentWork()).toEqual([]);

    fireEvent.click(screen.getByText('newChat.planReview.feedbackPlaceholder'));
    expect(enterIcons()).toHaveLength(0);
    const send = screen.getByLabelText('newChat.planReview.submitFeedbackAria') as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    const textarea = screen.getByPlaceholderText('newChat.planReview.feedbackPlaceholder');
    expect(await collectUnsentWork()).toEqual([]);
    fireEvent.change(textarea, { target: { value: '再加一步测试' } });
    expect(await collectUnsentWork()).toEqual(['question']);
    expect(enterIcons()).toHaveLength(0);
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(onRespond).toHaveBeenCalledWith('pr-4', false, '再加一步测试');
  });

  it.each(['expanded', 'half', 'minimized', 'edit'] as const)('计划卡在 %s 状态不提示未实现的行内评论', (viewerState) => {
    render(createElement(PlanViewerCard, {
      pending: { requestId: 'review', plan: '# Plan', planFilePath: '/repo/plan.md' },
      viewerState,
      workingDir: '/repo',
      lastExpandedState: 'expanded',
      onStateChange: vi.fn(),
    }));
    expect(screen.getByText('newChat.planReview.title')).toBeTruthy();
    expect(screen.queryByText('newChat.planReview.hintSelect')).toBeNull();
    expect(screen.queryByText('newChat.planReview.hintEditMode')).toBeNull();
  });

  it('编辑计划时将 @ 和后面的文字原样作为正文传递', () => {
    const pending = { requestId: 'review', plan: '# Plan', planFilePath: '/repo/plan.md' };
    const onPlanContentChange = vi.fn();
    render(
      createElement(PlanViewerCard, {
        pending,
        viewerState: 'edit',
        workingDir: '/repo',
        lastExpandedState: 'expanded',
        onStateChange: vi.fn(),
        onPlanContentChange,
      }),
    );

    const content = '# Plan @note';
    fireEvent.change(screen.getByLabelText('newChat.planReview.toolbar.edit'), {
      target: { value: content },
    });
    expect(onPlanContentChange).toHaveBeenCalledWith(
      pending.requestId,
      pending.planFilePath,
      content,
      expect.any(Function),
    );
  });

  it('工具条取消按钮聚焦时 Enter 触发取消, 不触发全局批准', () => {
    const onCancel = vi.fn();
    const onRespond = vi.fn();
    render(
      createElement(
        'div',
        {},
        createElement(PlanViewerCard, {
          pending: {
            requestId: 'pr-5',
            plan: '# Plan\n\n1. Do it',
            planFilePath: '/repo/plan.md',
          },
          viewerState: 'expanded',
          workingDir: '/repo',
          lastExpandedState: 'expanded',
          onStateChange: vi.fn(),
          onCancel,
        }),
        createElement(PlanActionCard, { requestId: 'pr-5', onRespond, onCancel }),
      ),
    );

    const cancelButton = screen.getByLabelText('newChat.planReview.cancel (Esc)');
    fireEvent.keyDown(cancelButton, { key: 'Enter' });
    fireEvent.click(cancelButton);

    expect(onRespond).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
