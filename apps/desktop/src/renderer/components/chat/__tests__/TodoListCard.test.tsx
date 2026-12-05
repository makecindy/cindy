// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InlinePlanCard, TodoListCard } from '../TodoListCard';
import { registerComposerEscapeLayer } from '../composerEscapeLayers';
import { RailPanelShell } from '../../../features/cc-agent/CCAgentSidebarUpper';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, values?: { current: number; total: number }) =>
      key === 'chat.planPill.dismiss' ? 'Close Plan' : `Step ${values?.current} / ${values?.total}`,
  }),
}));

const TODOS = [
  { content: 'Inspect interaction state', status: 'in_progress' as const },
  { content: 'Verify toggle behavior', status: 'pending' as const },
];

afterEach(cleanup);

describe('TodoListCard flyout interaction', () => {
  it('uses a compact 28px pill inside the 32px plan slot', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    expect(trigger.classList.contains('py-1.5')).toBe(true);
    expect(trigger.classList.contains('py-2')).toBe(false);
  });

  it('shrinks to the plan pill width when it shares the centered row', () => {
    const { container } = render(<TodoListCard todos={TODOS} />);

    expect(container.firstElementChild?.classList.contains('w-auto')).toBe(true);
    expect(container.firstElementChild?.classList.contains('shrink-0')).toBe(true);
    expect(container.firstElementChild?.classList.contains('w-full')).toBe(false);
  });

  it('uses a static grayscale progress ring without spin or pulse', () => {
    const { container } = render(
      <TodoListCard todos={[{ content: 'Queued step', status: 'pending' }]} animated />,
    );

    const trigger = screen.getByRole('button', { name: 'Step 1 / 1' });

    expect(container.firstElementChild?.classList.contains('pointer-events-none')).toBe(true);
    expect(trigger.parentElement?.classList.contains('pointer-events-auto')).toBe(true);
    expect(trigger.querySelector('svg[data-plan-progress-ring="true"]')).not.toBeNull();
    expect(container.querySelector('.animate-spinner')).toBeNull();
    expect(container.querySelector('.animate-pulse')).toBeNull();
  });

  it('keeps the active row static when the session is idle', () => {
    // 计划因停止/失败/中断留在屏幕上时会话已空闲:继续转等于谎报"这步还在跑"。
    const { container } = render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.mouseEnter(trigger.parentElement as HTMLElement);

    const wrapper = container.querySelector('span[data-plan-step-active="true"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.classList.contains('animate-spinner')).toBe(false);
    expect(wrapper?.querySelector('svg')).not.toBeNull();
  });

  it('spins the active LoaderCircle on an HTML wrapper when the flyout is open', () => {
    const { container } = render(<TodoListCard todos={TODOS} animated />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.mouseEnter(trigger.parentElement as HTMLElement);

    // 正在执行的步骤与「正在工作…」同款圆弧 spinner。按 SVG 常驻动画红线,
    // 旋转必须挂 span wrapper,SVG 本体静态;不用 pulse,不用侧栏呼吸。
    const wrapper = container.querySelector('span[data-plan-step-active="true"]') as HTMLElement;
    expect(wrapper?.tagName).toBe('SPAN');
    expect(wrapper?.classList.contains('animate-spinner')).toBe(true);
    expect(wrapper?.classList.contains('animate-spin')).toBe(false);
    const arc = wrapper?.querySelector('svg[data-plan-loader-arc="true"]');
    expect(arc).not.toBeNull();
    expect(arc?.querySelector('path')?.getAttribute('d')).toContain('a10 10');
    expect(container.querySelector('svg.animate-spinner')).toBeNull();
    expect(container.querySelector('.session-status-breathing')).toBeNull();
    expect(container.querySelector('.animate-pulse')).toBeNull();
  });

  it('opens transiently on hover and closes when the pointer leaves', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseEnter(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.mouseLeave(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('pins the hover flyout on click and closes it immediately on the second click', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    fireEvent.mouseEnter(hoverRegion);
    fireEvent.click(trigger);
    fireEvent.mouseLeave(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.mouseEnter(hoverRegion);
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseLeave(hoverRegion);
    fireEvent.mouseEnter(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes a pinned flyout when the pointer goes outside the card', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.pointerDown(document.body);

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('claims Escape from a pinned plan before it reaches a lower layer', () => {
    render(<TodoListCard todos={TODOS} />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const closeLowerLayer = vi.fn();
    const handleLowerLayer = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) closeLowerLayer();
    };
    window.addEventListener('keydown', handleLowerLayer);
    try {
      fireEvent.click(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(closeLowerLayer).not.toHaveBeenCalled();

      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(closeLowerLayer).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('keydown', handleLowerLayer);
    }
  });

  // #12437: one Escape should close the newest keyboard-pinned card first.
  it('closes two keyboard-pinned plans in reverse opening order', () => {
    render(<><TodoListCard todos={TODOS} /><TodoListCard todos={TODOS} /></>);
    const [older, newer] = screen.getAllByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(older, { detail: 0 });
    fireEvent.click(newer, { detail: 0 });
    fireEvent.keyDown(newer, { key: 'Escape' });
    expect(newer.getAttribute('aria-expanded')).toBe('false');
    expect(older.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(older, { key: 'Escape' });
    expect(older.getAttribute('aria-expanded')).toBe('false');
  });

  // #12437 (unit): keyboard opening permits the rail and plan to coexist.
  it.each(['plan', 'rail'] as const)('closes the newer Escape layer when the %s opened first', (first) => {
    render(<><TodoListCard todos={TODOS} /><div data-rail-panel="true" role="menu" /></>);
    const plan = screen.getByRole('button', { name: 'Step 1 / 2' });
    const menu = screen.getByRole('menu');
    if (first === 'plan') fireEvent.click(plan, { detail: 0 });
    const unregister = registerComposerEscapeLayer(menu);
    if (first === 'rail') fireEvent.click(plan, { detail: 0 });

    try {
      expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(first === 'plan');
      expect(plan.getAttribute('aria-expanded')).toBe(first === 'plan' ? 'true' : 'false');
      if (first === 'plan') {
        unregister();
        menu.removeAttribute('data-rail-panel');
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(plan.getAttribute('aria-expanded')).toBe('false');
      }
    } finally {
      unregister();
    }
  });

  // #12437 (unit): the same primary rail stays mounted when its section changes.
  it('yields Escape to the rail after switching from Projects to Dialogues', () => {
    const view = (section: 'projects' | 'dialogues') => (
      <>
        <TodoListCard todos={TODOS} />
        <RailPanelShell anchorRight={0} anchorTop={0} level={1} section={section} onEnter={() => {}} onLeave={() => {}}>
          {section}
        </RailPanelShell>
      </>
    );
    const { rerender } = render(view('projects'));
    const plan = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(plan, { detail: 0 });
    rerender(view('dialogues'));

    expect(fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })).toBe(true);
    expect(plan.getAttribute('aria-expanded')).toBe('true');
  });

  // #12437 (unit): a real project subpanel opens after the plan without a pointer event.
  it('yields Escape to a project subpanel opened after the plan', () => {
    const view = (showProject: boolean) => (
      <>
        <TodoListCard todos={TODOS} />
        <RailPanelShell anchorRight={0} anchorTop={0} level={1} section="projects" onEnter={() => {}} onLeave={() => {}}>
          Projects
        </RailPanelShell>
        {showProject && (
          <RailPanelShell anchorRight={10} anchorTop={0} level={2} onEnter={() => {}} onLeave={() => {}}>
            Project tasks
          </RailPanelShell>
        )}
      </>
    );
    const { rerender } = render(view(false));
    const plan = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(plan, { detail: 0 });
    rerender(view(true));

    expect(fireEvent.keyDown(screen.getByText('Project tasks'), { key: 'Escape' })).toBe(true);
    expect(plan.getAttribute('aria-expanded')).toBe('true');
  });

  // #12437 (unit): a collapsed document rail remains mounted and is clipped.
  it('closes the visible plan when a newer plan is inside a collapsed document rail', () => {
    const plans = (collapsed: boolean) => (
      <>
        <TodoListCard todos={TODOS} />
        <div aria-hidden={collapsed || undefined} style={{ width: collapsed ? 0 : 320, contain: 'paint' }}>
          <TodoListCard todos={TODOS} />
        </div>
      </>
    );
    const { rerender } = render(plans(false));
    const [visible, rail] = screen.getAllByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(visible, { detail: 0 });
    fireEvent.click(rail, { detail: 0 });
    rerender(plans(true));

    fireEvent.keyDown(visible, { key: 'Escape' });
    expect(visible.getAttribute('aria-expanded')).toBe('false');
    expect(rail.getAttribute('aria-expanded')).toBe('true');

    rerender(plans(false));
    fireEvent.keyDown(rail, { key: 'Escape' });
    expect(rail.getAttribute('aria-expanded')).toBe('false');
  });

  // Chromium can report keyCode 229 while isComposing is false during IME cancellation.
  it('leaves legacy IME Escape unclaimed while the plan is pinned', () => {
    render(<TodoListCard todos={TODOS} />);
    const plan = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(plan);
    const escape = new KeyboardEvent('keydown', {
      key: 'Escape', keyCode: 229, isComposing: false, bubbles: true, cancelable: true,
    });
    fireEvent(plan, escape);
    expect(escape.defaultPrevented).toBe(false);
    expect(plan.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the plan pinned when another layer has handled Escape', () => {
    render(<TodoListCard todos={TODOS} />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    escape.preventDefault();

    fireEvent(document.body, escape);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('toggles the pinned flyout for keyboard-generated clicks', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });

    fireEvent.click(trigger, { detail: 0 });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(trigger, { detail: 0 });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('offers an accessible close action with a keyboard-visible shared tooltip', async () => {
    const onDismiss = vi.fn();
    render(<TodoListCard todos={TODOS} animated={false} onDismiss={onDismiss} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    const closeButton = screen.getByRole('button', { name: 'Close Plan' });

    expect(closeButton.classList.contains('hover:bg-[var(--model-item-hover)]')).toBe(true);
    expect(closeButton.classList.contains('hover:bg-[var(--surface-hover)]')).toBe(false);
    expect(closeButton.classList.contains('focus-visible:outline-none')).toBe(true);
    expect(closeButton.getAttribute('title')).toBeNull();

    fireEvent.focus(closeButton);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Close Plan');

    fireEvent.click(closeButton);

    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('keeps centering and entrance animation transforms on separate elements', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    fireEvent.mouseEnter(hoverRegion);

    const flyoutId = trigger.getAttribute('aria-controls') as string;
    const positioner = document.getElementById(flyoutId) as HTMLElement;
    const animatedContent = positioner.firstElementChild as HTMLElement;

    expect(positioner.classList.contains('-translate-x-1/2')).toBe(true);
    expect(positioner.className).not.toContain('animate-float-');
    expect(animatedContent.classList.contains('animate-float-in')).toBe(true);
    expect(animatedContent.classList.contains('-translate-x-1/2')).toBe(false);
  });

  it('positions the flyout outside the shifted plan pill anchor', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const pillAnchor = trigger.closest('[data-plan-pill-anchor="true"]') as HTMLElement;
    fireEvent.mouseEnter(pillAnchor);

    const flyoutId = trigger.getAttribute('aria-controls') as string;
    const positioner = document.getElementById(flyoutId) as HTMLElement;

    expect(positioner.dataset.planFlyoutPositioner).toBe('composer');
    expect(positioner.dataset.wallpaperOpaque).toBe('true');
    expect(positioner.parentElement).toBe(pillAnchor.parentElement);
    expect(positioner.parentElement).not.toBe(pillAnchor);
    expect(pillAnchor.querySelector('.h-3')).not.toBeNull();
    // 只有压在聊天正文上的浮层容器标不透明，胶囊按钮本身保持页面内抬高面材质。
    expect(trigger.closest('[data-wallpaper-opaque="true"]')).toBeNull();
  });

  it('hides the flyout from assistive technology while its exit animation remains mounted', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    fireEvent.mouseEnter(hoverRegion);

    const flyoutId = trigger.getAttribute('aria-controls') as string;
    const positioner = document.getElementById(flyoutId) as HTMLElement;
    const animatedContent = positioner.firstElementChild as HTMLElement;

    expect(animatedContent.getAttribute('aria-hidden')).toBe('false');

    fireEvent.mouseLeave(hoverRegion);

    expect(document.getElementById(flyoutId)).toBe(positioner);
    expect(animatedContent.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('InlinePlanCard', () => {
  it('shows the shared focus ring when the collapse control is keyboard-focused', () => {
    render(<InlinePlanCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button');
    expect(trigger.classList.contains('focus-visible:outline-none')).toBe(true);
    expect(trigger.classList.contains('focus-visible:ring-2')).toBe(true);
    expect(trigger.classList.contains('focus-visible:ring-[var(--focus-ring)]')).toBe(true);
  });

  it('starts expanded and can collapse back to a compact summary', () => {
    const { container } = render(<InlinePlanCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-inline-plan-step-active="true"]')).not.toBeNull();

    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-inline-plan-step-active="true"]')).toBeNull();
  });

  it('spins the active inline LoaderCircle only while the session is running', () => {
    const view = render(<InlinePlanCard todos={TODOS} animated />);
    const active = view.container.querySelector(
      '[data-inline-plan-step-active="true"]',
    ) as HTMLElement;

    expect(active?.classList.contains('animate-spinner')).toBe(true);
    expect(active?.classList.contains('animate-spin')).toBe(false);
    const arc = active?.querySelector('svg[data-plan-loader-arc="true"]');
    expect(arc).not.toBeNull();
    expect(arc?.querySelector('path')?.getAttribute('d')).toContain('a10 10');
    expect(active?.querySelector('svg.animate-spinner')).toBeNull();

    view.rerender(<InlinePlanCard todos={TODOS} animated={false} />);
    const idle = view.container.querySelector(
      '[data-inline-plan-step-active="true"]',
    ) as HTMLElement;
    expect(idle?.classList.contains('animate-spinner')).toBe(false);
  });
});
