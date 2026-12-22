// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as Dialog from '@radix-ui/react-dialog';
import { describe, expect, it, vi } from 'vitest';

import { AgentSelect } from '@/components/new-chat/AgentSelect';
import { AGENT_OPTIONS } from '@/components/new-chat/agentOptions';
import { SELECTABLE_VENDORS, isSelectableVendor } from '@/lib/agentVendors';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      if (key === 'newChat.agentSelect.label') return '引擎';
      if (key === 'newChat.agentSelect.trigger.aria') return `选择引擎：${options?.agent ?? ''}`;
      return key;
    },
  }),
}));

vi.mock('@/components/ui/morph-popover', async () => {
  const React = await vi.importActual<typeof import('react')>('react');
  return {
    MorphPopover: ({ open, trigger, children, side, panelWidth, panelWidthMode, wrapperClassName }: {
      open: boolean;
      trigger: React.ReactNode;
      children: React.ReactNode;
      side?: string;
      panelWidth?: number;
      panelWidthMode?: string;
      wrapperClassName?: string;
    }) => {
      const panelRef = React.useRef<HTMLDivElement>(null);
      React.useEffect(() => {
        if (!open) return;
        const panel = panelRef.current;
        if (!panel) return;
        const target =
          panel.querySelector<HTMLElement>('[data-morph-autofocus]:not([disabled])') ??
          panel.querySelector<HTMLElement>('input, textarea') ??
          panel.querySelector<HTMLElement>('button:not([disabled]), [role="option"]') ??
          panel;
        target.focus({ preventScroll: true });
      }, [open]);
      return (
        <div
          data-testid="agent-select-popover"
          data-side={side}
          data-panel-width={panelWidth === undefined ? '' : String(panelWidth)}
          data-panel-width-mode={panelWidthMode ?? ''}
          data-wrapper-class={wrapperClassName ?? ''}
        >
          {trigger}
          {open ? (
            <div ref={panelRef} data-testid="agent-select-panel">
              {children}
            </div>
          ) : null}
        </div>
      );
    },
  };
});

describe('AgentSelect', () => {
  it('trigger 显示当前引擎;展开后每个引擎一行,当前项打勾', () => {
    render(<AgentSelect value="codex" onChange={() => {}} />);

    const trigger = screen.getByRole('button', { name: '选择引擎：Codex' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(AGENT_OPTIONS.length);
    expect(options.map((o) => o.textContent)).toEqual(AGENT_OPTIONS.map((o) => o.label));

    const selected = options.filter((o) => o.getAttribute('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
    expect(selected[0].getAttribute('data-testid')).toBe('agent-select-option-codex');
  });

  it('选中另一个引擎 → onChange 带新 vendor;选中当前项不重复回调', () => {
    const onChange = vi.fn();
    render(<AgentSelect value="codex" onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Codex' }));
    fireEvent.click(screen.getByTestId('agent-select-option-cc'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('cc');

    onChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Codex' }));
    fireEvent.click(screen.getByTestId('agent-select-option-codex'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('ariaContext: 可及名前置上下文,多行同屏可区分;不传时保持原文案', () => {
    const { unmount } = render(<AgentSelect value="cc" onChange={() => {}} />);
    expect(screen.getByRole('button', { name: '选择引擎：Claude' })).toBeTruthy();
    unmount();

    render(<AgentSelect value="cc" onChange={() => {}} ariaContext="Agent · cindy" />);
    expect(screen.getByRole('button', { name: 'Agent · cindy · 选择引擎：Claude' })).toBeTruthy();
  });

  it('reselectEmitsChange: 重选当前项也回调(把继承值钉成显式偏好)', () => {
    const onChange = vi.fn();
    render(<AgentSelect value="cc" onChange={onChange} reselectEmitsChange />);

    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    fireEvent.click(screen.getByTestId('agent-select-option-cc'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('cc');
  });

  it('side: 默认 top(工具条在底部),显式传 bottom 透传给 MorphPopover', () => {
    const { unmount } = render(<AgentSelect value="cc" onChange={() => {}} />);
    expect(screen.getByTestId('agent-select-popover').getAttribute('data-side')).toBe('top');
    unmount();

    render(<AgentSelect value="cc" onChange={() => {}} side="bottom" />);
    expect(screen.getByTestId('agent-select-popover').getAttribute('data-side')).toBe('bottom');
  });

  it('Radix 模式: 高层级 Dialog 内保持展开并可选择', async () => {
    const onChange = vi.fn();
    render(
      <AgentSelect
        value="cc"
        onChange={onChange}
        useMorphPopover={false}
        overlayContentClassName="z-[10010]"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    const listbox = await screen.findByRole('listbox', { name: '引擎' });
    expect(listbox.parentElement?.className).toContain('z-[10010]');

    fireEvent.click(screen.getByTestId('agent-select-option-codex'));
    expect(onChange).toHaveBeenCalledWith('codex');
  });

  it('Radix 模式: 嵌套自动化 Dialog 内不会因焦点陷阱快速收起', async () => {
    const onChange = vi.fn();
    render(
      <Dialog.Root open>
        <Dialog.Portal>
          <Dialog.Overlay />
          <Dialog.Content>
            <Dialog.Title>Automation</Dialog.Title>
            <AgentSelect
              value="cc"
              onChange={onChange}
              useMorphPopover={false}
              overlayContentClassName="z-[10010]"
            />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>,
    );

    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    await waitFor(() => expect(screen.getByRole('listbox', { name: '引擎' })).toBeTruthy());
    fireEvent.click(screen.getByTestId('agent-select-option-codex'));
    expect(onChange).toHaveBeenCalledWith('codex');
  });

  it('field 形态: 面板宽度绑定 trigger 实测宽度, 不再用固定 196px', () => {
    const { unmount } = render(<AgentSelect value="cc" onChange={() => {}} />);
    const toolbar = screen.getByTestId('agent-select-popover');
    expect(toolbar.getAttribute('data-panel-width')).toBe('196');
    expect(toolbar.getAttribute('data-panel-width-mode')).toBe('');
    expect(screen.getByRole('button', { name: '选择引擎：Claude' }).className).toContain('shrink-0');
    unmount();

    render(<AgentSelect value="cc" onChange={() => {}} triggerVariant="field" />);
    const field = screen.getByTestId('agent-select-popover');
    expect(field.getAttribute('data-panel-width')).toBe('');
    expect(field.getAttribute('data-panel-width-mode')).toBe('trigger');
    const trigger = screen.getByRole('button', { name: '选择引擎：Claude' });
    expect(trigger.className).toContain('w-full');
    expect(trigger.className).not.toContain('shrink-0');
    expect(trigger.className).toContain('h-10');
    expect(field.getAttribute('data-wrapper-class')).toContain('w-full');
    expect(toolbarWrapperIsShrink()).toBe(true);
  });

  function toolbarWrapperIsShrink(): boolean {
    const { unmount } = render(<AgentSelect value="cc" onChange={() => {}} />);
    const ok = (screen.getAllByTestId('agent-select-popover').at(-1)?.getAttribute('data-wrapper-class') ?? '')
      .includes('shrink-0');
    unmount();
    return ok;
  }

  it('field 形态 dense 之外的默认: 工具条 wrapper 不受影响', () => {
    render(<AgentSelect value="cc" onChange={() => {}} />);
    expect(screen.getByTestId('agent-select-popover').getAttribute('data-wrapper-class')).toBe(
      'shrink-0',
    );
  });

  it('field 形态 dense: 与同排 ModelSelector 齐高(h-9)', () => {
    render(<AgentSelect value="cc" onChange={() => {}} triggerVariant="field" dense />);
    const trigger = screen.getByRole('button', { name: '选择引擎：Claude' });
    expect(trigger.className).toContain('h-9');
    expect(trigger.className).not.toContain('h-10');
  });

  it('field 形态: 朝下空间不足且上方更宽裕时翻转到 top', () => {
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({
        top: 712, bottom: 748, left: 0, right: 168, width: 168, height: 36, x: 0, y: 712,
        toJSON: () => ({}),
      } as DOMRect);
    try {
      render(<AgentSelect value="cc" onChange={() => {}} triggerVariant="field" side="bottom" />);
      fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
      expect(screen.getByTestId('agent-select-popover').getAttribute('data-side')).toBe('top');
    } finally {
      spy.mockRestore();
    }
  });

  it('field 形态: 朝下空间够就保持 bottom;工具条形态永不翻转', () => {
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({
        top: 100, bottom: 136, left: 0, right: 168, width: 168, height: 36, x: 0, y: 100,
        toJSON: () => ({}),
      } as DOMRect);
    try {
      const { unmount } = render(
        <AgentSelect value="cc" onChange={() => {}} triggerVariant="field" side="bottom" />,
      );
      fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
      expect(screen.getByTestId('agent-select-popover').getAttribute('data-side')).toBe('bottom');
      unmount();

      spy.mockReturnValue({
        top: 712, bottom: 748, left: 0, right: 90, width: 90, height: 30, x: 0, y: 712,
        toJSON: () => ({}),
      } as DOMRect);
      render(<AgentSelect value="cc" onChange={() => {}} side="top" />);
      fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
      expect(screen.getByTestId('agent-select-popover').getAttribute('data-side')).toBe('top');
    } finally {
      spy.mockRestore();
    }
  });

  it('field 形态: 祖先滚动或视口变化时收起面板(形变定位不会跟着滚)', () => {
    const { unmount } = render(
      <AgentSelect value="cc" onChange={() => {}} triggerVariant="field" side="bottom" />,
    );
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    expect(screen.getByTestId('agent-select-panel')).toBeTruthy();
    fireEvent.scroll(document);
    expect(screen.queryByTestId('agent-select-panel')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    expect(screen.getByTestId('agent-select-panel')).toBeTruthy();
    fireEvent(window, new Event('resize'));
    expect(screen.queryByTestId('agent-select-panel')).toBeNull();
    unmount();

    render(<AgentSelect value="cc" onChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    fireEvent.scroll(document);
    expect(screen.getByTestId('agent-select-panel')).toBeTruthy();
  });

  it('打开时初始焦点落在当前选中行,不是第一行(经 data-morph-autofocus)', async () => {
    render(<AgentSelect value="codex" onChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Codex' }));

    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('agent-select-option-codex'));
    });
    expect(document.activeElement).not.toBe(screen.getByTestId('agent-select-option-cc'));
    expect(
      screen.getByTestId('agent-select-option-codex').getAttribute('data-morph-autofocus'),
    ).toBe('true');
    expect(
      screen.getByTestId('agent-select-option-cc').getAttribute('data-morph-autofocus'),
    ).toBeNull();
  });

  it('中途 disabled 会收敛 open 状态,恢复可用后不会自己弹回来', () => {
    const { rerender } = render(<AgentSelect value="cc" onChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    expect(screen.getByTestId('agent-select-panel')).toBeTruthy();

    rerender(<AgentSelect value="cc" onChange={() => {}} disabled />);
    expect(screen.queryByTestId('agent-select-panel')).toBeNull();

    rerender(<AgentSelect value="cc" onChange={() => {}} />);
    expect(screen.queryByTestId('agent-select-panel')).toBeNull();
  });

  it('↑↓ 在选项间循环移动,末项回首项', async () => {
    render(<AgentSelect value={AGENT_OPTIONS[0].vendor} onChange={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: `选择引擎：${AGENT_OPTIONS[0].label}` }));

    const idOf = (i: number) => screen.getByTestId(`agent-select-option-${AGENT_OPTIONS[i].vendor}`);
    await waitFor(() => expect(document.activeElement).toBe(idOf(0)));

    for (let i = 1; i < AGENT_OPTIONS.length; i += 1) {
      fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowDown' });
      expect(document.activeElement).toBe(idOf(i));
    }
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(idOf(0));

    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(idOf(AGENT_OPTIONS.length - 1));
  });

  it('hiddenVendors 隐藏未注册的引擎,但当前选中值始终保留', () => {
    render(<AgentSelect value="cc" onChange={() => {}} hiddenVendors={['pi']} />);
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    expect(screen.queryByTestId('agent-select-option-pi')).toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(AGENT_OPTIONS.length - 1);
  });

  it('hiddenVendors 含当前值时不隐藏它(否则触发器显示列表里没有的引擎)', () => {
    render(<AgentSelect value="pi" onChange={() => {}} hiddenVendors={['pi']} />);
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Pi' }));
    expect(screen.getByTestId('agent-select-option-pi')).toBeTruthy();
  });

  it('disabled 时点击不展开', () => {
    render(<AgentSelect value="cc" onChange={() => {}} disabled />);
    fireEvent.click(screen.getByRole('button', { name: '选择引擎：Claude' }));
    expect(screen.queryByTestId('agent-select-panel')).toBeNull();
  });

  it('触发器不设内联定宽,名称也不 flex-1(两者都会让短名后面留空白)', () => {
    render(<AgentSelect value="pi" onChange={() => {}} />);
    const trigger = screen.getByRole('button', { name: '选择引擎：Pi' });
    expect(trigger.style.width).toBe('');
    const label = trigger.querySelector('span.truncate');
    expect(label).not.toBeNull();
    expect(label?.className).not.toContain('flex-1');
  });

  it('maxLabelWidth 只钳制名称,不给触发器定宽', () => {
    render(<AgentSelect value="cc" onChange={() => {}} maxLabelWidth={60} />);
    const trigger = screen.getByRole('button', { name: '选择引擎：Claude' });
    expect(trigger.style.width).toBe('');
    expect(trigger.querySelector<HTMLElement>('span.truncate')?.style.maxWidth).toBe('60px');
  });

  it('iconOnly 窄态不渲染名称,可访问名仍来自 aria-label', () => {
    render(<AgentSelect value="cc" onChange={() => {}} iconOnly />);
    const trigger = screen.getByRole('button', { name: '选择引擎：Claude' });
    expect(trigger.textContent).toBe('');
  });
});

describe('引擎选项表(单一来源)', () => {
  it('AGENT_OPTIONS 与 SELECTABLE_VENDORS 同序同长,且每项都有 label / Mark', () => {
    expect(AGENT_OPTIONS.map((o) => o.vendor)).toEqual([...SELECTABLE_VENDORS]);
    for (const opt of AGENT_OPTIONS) {
      expect(opt.label.length).toBeGreaterThan(0);
      expect(typeof opt.Mark).toBe('function');
    }
  });

  it('isSelectableVendor 只认表内的引擎', () => {
    for (const v of SELECTABLE_VENDORS) expect(isSelectableVendor(v)).toBe(true);
    for (const v of ['orca', '', 'claude-code', 42, null, undefined]) {
      expect(isSelectableVendor(v)).toBe(false);
    }
  });
});
