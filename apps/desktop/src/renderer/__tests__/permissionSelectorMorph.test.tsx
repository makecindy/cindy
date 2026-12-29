// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string; label?: string }) =>
      opts?.defaultValue ?? (opts?.label ? String(opts.label) : _key),
  }),
}));

const PERMISSION_MODES = [
  { id: 'ask', displayName: '默认权限', description: 'ask desc' },
  { id: 'acceptEdits', displayName: '允许编辑', description: 'edits desc' },
  { id: 'auto', displayName: '自动审批', description: 'auto desc' },
  { id: 'bypassPermissions', displayName: '完全访问', description: 'bypass desc' },
];
let mockPermissionModes = PERMISSION_MODES;

vi.mock('@/hooks/useAgentCapabilities', () => ({
  useAgentCapabilities: () => ({ capabilities: { permissionModes: mockPermissionModes } }),
}));

import { PermissionSelector } from '../components/new-chat/PermissionSelector';

afterEach(() => {
  mockPermissionModes = PERMISSION_MODES;
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderSelector(overrides: Partial<Parameters<typeof PermissionSelector>[0]> = {}) {
  const onChange = vi.fn();
  const utils = render(
    <PermissionSelector permissionMode="ask" onPermissionModeChange={onChange} {...overrides} />,
  );
  return { onChange, ...utils };
}

function getTrigger(): HTMLElement {
  return screen.getByRole('button', { name: /默认权限|完全访问/ });
}

describe('PermissionSelector (MorphPopover pilot)', () => {
  it('点击 trigger 打开 listbox,四档选项齐全,aria-expanded 同步', async () => {
    renderSelector();
    const trigger = getTrigger();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);
    const listbox = await screen.findByRole('listbox');
    expect(listbox).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(4);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const selected = screen
      .getAllByRole('option')
      .find((o) => o.getAttribute('aria-selected') === 'true');
    expect(selected).toBeTruthy();
  });

  it('打开时聚焦当前选中权限，避免 focus tooltip 错指向首个选项', async () => {
    renderSelector({ permissionMode: 'bypassPermissions' });
    fireEvent.click(getTrigger());

    const selectedOption = await screen.findByRole('option', { name: '完全访问' });
    await waitFor(() => expect(document.activeElement).toBe(selectedOption));
  });

  it.each([
    ['chip', undefined],
    ['field', 'field' as const],
  ])('%s 形态在 capability 异步返回后聚焦当前选中权限', async (_name, triggerVariant) => {
    mockPermissionModes = [];
    const { onChange, rerender } = renderSelector({
      permissionMode: 'bypassPermissions',
      triggerVariant,
    });
    fireEvent.click(screen.getByRole('button', { name: /bypassPermissions/ }));
    await screen.findByRole('listbox');

    mockPermissionModes = PERMISSION_MODES;
    rerender(
      <PermissionSelector
        permissionMode="bypassPermissions"
        onPermissionModeChange={onChange}
        triggerVariant={triggerVariant}
      />,
    );

    const selectedOption = await screen.findByRole('option', { name: '完全访问' });
    await waitFor(() => expect(document.activeElement).toBe(selectedOption));
  });

  it('从当前权限支持方向键、Home、End 访问全部选项', async () => {
    renderSelector({ permissionMode: 'bypassPermissions' });
    fireEvent.click(getTrigger());

    const listbox = await screen.findByRole('listbox');
    const defaultOption = screen.getByRole('option', { name: '默认权限' });
    const bypassOption = screen.getByRole('option', { name: '完全访问' });
    await waitFor(() => expect(document.activeElement).toBe(bypassOption));
    expect(bypassOption.tabIndex).toBe(0);
    expect(defaultOption.tabIndex).toBe(-1);

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(defaultOption);
    expect(defaultOption.tabIndex).toBe(0);
    expect(bypassOption.tabIndex).toBe(-1);
    fireEvent.keyDown(listbox, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(bypassOption);
    expect(bypassOption.tabIndex).toBe(0);
    expect(defaultOption.tabIndex).toBe(-1);
    fireEvent.keyDown(listbox, { key: 'Home' });
    expect(document.activeElement).toBe(defaultOption);
    expect(defaultOption.tabIndex).toBe(0);
    expect(bypassOption.tabIndex).toBe(-1);
    fireEvent.keyDown(listbox, { key: 'End' });
    expect(document.activeElement).toBe(bypassOption);
    expect(bypassOption.tabIndex).toBe(0);
    expect(defaultOption.tabIndex).toBe(-1);
  });

  it('点击选项回调 onPermissionModeChange 并收合卸载', async () => {
    const { onChange } = renderSelector();
    fireEvent.click(getTrigger());
    await screen.findByRole('listbox');

    fireEvent.click(screen.getByText('完全访问'));
    expect(onChange).toHaveBeenCalledWith('bypassPermissions');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull(), { timeout: 1500 });
  });

  it('Esc 关闭;outside pointerdown 关闭', async () => {
    renderSelector();
    fireEvent.click(getTrigger());
    await screen.findByRole('listbox');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull(), { timeout: 1500 });

    fireEvent.click(getTrigger());
    await screen.findByRole('listbox');
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull(), { timeout: 1500 });
  });

  it('脱身上浮:trigger 全程可见,再点 trigger 即关闭(toggle)', async () => {
    renderSelector();
    const trigger = getTrigger();
    const wrap = trigger.closest('span.relative') as HTMLElement;
    expect(wrap).toBeTruthy();

    fireEvent.click(trigger);
    await screen.findByRole('listbox');
    expect(wrap.style.visibility).not.toBe('hidden');

    fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull(), { timeout: 1500 });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('disabled 时点击不打开', () => {
    renderSelector({ disabled: true });
    fireEvent.click(screen.getByRole('button', { name: /默认权限/ }));
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('PermissionSelector triggerVariant', () => {
  it('默认 chip 形态:composer 胶囊,无输入面边框', () => {
    renderSelector();
    const cls = getTrigger().className;
    expect(cls).toContain('rounded-full');
    expect(cls).toContain('border-transparent');
    expect(cls).not.toContain('settings-input-bg');
  });

  it('普通会话的超窄态也收成图标，field 形态不受影响', () => {
    const { unmount } = renderSelector({ iconOnly: true });
    const compactTrigger = getTrigger();
    expect(compactTrigger.textContent).toBe('');
    expect(compactTrigger.getAttribute('aria-label')).toContain('默认权限');

    unmount();
    renderSelector({ iconOnly: true, triggerVariant: 'field' });
    expect(getTrigger().textContent).toContain('默认权限');
  });

  it('field 形态:输入面样式,与 ModelSelector 的 field trigger 同规格(pill,§4 Select 触发器)', () => {
    renderSelector({ triggerVariant: 'field' });
    const cls = getTrigger().className;
    expect(cls).toContain('rounded-full');
    expect(cls).toContain('border-[var(--border-default)]');
    expect(cls).toContain('bg-[var(--settings-input-bg)]');
    expect(cls).toContain('hover:bg-[var(--surface-hover-soft)]');
    expect(cls).toContain('w-full');
    expect(cls).not.toContain('rounded-lg');
  });

  it('field 形态 dense 压一档高度(与同排模型字段等高)', () => {
    renderSelector({ triggerVariant: 'field', dense: true });
    expect(getTrigger().className).toContain('h-9');
  });

  it('chip 走 morph(向上);field 走 Radix Popover,不再是 morph', async () => {
    const { unmount } = renderSelector();
    fireEvent.click(getTrigger());
    const chipPanel = await screen.findByRole('listbox');
    expect(chipPanel.closest('[data-morph-side]')?.getAttribute('data-morph-side') ?? 'top').toBe(
      'top',
    );
    unmount();
    cleanup();

    renderSelector({ triggerVariant: 'field' });
    fireEvent.click(getTrigger());
    const fieldPanel = await screen.findByRole('listbox');
    expect(fieldPanel.closest('[data-morph-side]')).toBeNull();
    const popperWrapper = fieldPanel.closest('[data-radix-popper-content-wrapper]');
    expect(popperWrapper).not.toBeNull();
    const content = popperWrapper?.firstElementChild as HTMLElement;
    expect(content.className).toContain('shadow-[shadow:var(--shadow-menu)]');
    expect(content.className).not.toContain('shadow-none');
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });

  it('field 形态仍走同一份选项列表与危险档配色', async () => {
    const { onChange } = renderSelector({ triggerVariant: 'field' });
    fireEvent.click(getTrigger());
    await screen.findByRole('listbox');
    expect(screen.getAllByRole('option')).toHaveLength(4);

    fireEvent.click(screen.getByText('完全访问'));
    expect(onChange).toHaveBeenCalledWith('bypassPermissions');
  });

  it('field 形态打开时同样聚焦当前选中权限', async () => {
    renderSelector({ triggerVariant: 'field', permissionMode: 'bypassPermissions' });
    fireEvent.click(getTrigger());

    const selectedOption = await screen.findByRole('option', { name: '完全访问' });
    await waitFor(() => expect(document.activeElement).toBe(selectedOption));
  });

  it('field 形态可原生禁用渠道不支持的权限档', async () => {
    const { onChange } = renderSelector({
      triggerVariant: 'field',
      disabledModes: { bypassPermissions: '个人微信暂不支持' },
    });
    fireEvent.click(getTrigger());
    await screen.findByRole('listbox');

    const fullAccess = screen.getByRole('option', { name: '完全访问' });
    expect((fullAccess as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(fullAccess);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps the selected disabled mode focusable for keyboard navigation', async () => {
    const { onChange } = renderSelector({
      triggerVariant: 'field',
      permissionMode: 'bypassPermissions',
      disabledModes: { bypassPermissions: 'Personal WeChat is not supported' },
    });
    fireEvent.click(getTrigger());
    const listbox = await screen.findByRole('listbox');

    const selectedOption = screen.getByRole('option', { name: '完全访问' });
    const defaultOption = screen.getByRole('option', { name: '默认权限' });
    await waitFor(() => expect(document.activeElement).toBe(selectedOption));
    expect((selectedOption as HTMLButtonElement).disabled).toBe(false);
    expect(selectedOption.getAttribute('aria-disabled')).toBe('true');

    fireEvent.keyDown(listbox, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(defaultOption);
    fireEvent.click(selectedOption);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('ariaContext 前置到 trigger 可及名(多实例同屏读屏区分,不传则原样)', () => {
    renderSelector({ triggerVariant: 'field', ariaContext: '权限模式 · chat' });
    expect(screen.getByRole('button', { name: '权限模式 · chat:默认权限' })).toBeTruthy();
  });

  it('shows every mode description before selection', async () => {
    renderSelector({ triggerVariant: 'field' });
    fireEvent.click(getTrigger());
    await screen.findByRole('listbox');
    for (const mode of PERMISSION_MODES) {
      const option = screen.getByRole('option', { name: mode.displayName });
      expect(option.textContent).toContain(mode.description);
      expect(option.getAttribute('aria-description')).toBe(mode.description);
    }
  });
});

describe('PermissionSelector shortcut highlight', () => {
  it('briefly highlights the chip trigger on highlightSignal increments and resets timer on rapid presses', () => {
    vi.useFakeTimers();
    const { onChange, rerender } = renderSelector({ highlightSignal: 0 });
    const trigger = () => getTrigger();
    expect(trigger().getAttribute('data-shortcut-highlighted')).toBeNull();
    expect(trigger().className).not.toContain('ring-[var(--focus-ring)]');

    rerender(
      <PermissionSelector
        permissionMode="auto"
        onPermissionModeChange={onChange}
        highlightSignal={1}
      />,
    );
    const autoTrigger = () => screen.getByRole('button', { name: /自动审批|完全访问/ });
    expect(autoTrigger().getAttribute('data-shortcut-highlighted')).toBe('true');
    expect(autoTrigger().className).toContain('ring-inset');
    expect(autoTrigger().className).toContain('ring-[var(--focus-ring)]');

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(autoTrigger().getAttribute('data-shortcut-highlighted')).toBe('true');

    rerender(
      <PermissionSelector
        permissionMode="bypassPermissions"
        onPermissionModeChange={onChange}
        highlightSignal={2}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(autoTrigger().getAttribute('data-shortcut-highlighted')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(autoTrigger().getAttribute('data-shortcut-highlighted')).toBeNull();
    expect(autoTrigger().className).not.toContain('ring-[var(--focus-ring)]');
  });

  it('clears highlight immediately when highlightSignal resets and supports iconOnly pills', () => {
    vi.useFakeTimers();
    const { onChange, rerender } = renderSelector({ iconOnly: true, highlightSignal: 0 });
    rerender(
      <PermissionSelector
        permissionMode="bypassPermissions"
        onPermissionModeChange={onChange}
        iconOnly
        highlightSignal={1}
      />,
    );
    expect(getTrigger().getAttribute('data-shortcut-highlighted')).toBe('true');
    expect(getTrigger().className).toContain('ring-inset');

    rerender(
      <PermissionSelector
        permissionMode="bypassPermissions"
        onPermissionModeChange={onChange}
        iconOnly
        highlightSignal={0}
      />,
    );
    expect(getTrigger().getAttribute('data-shortcut-highlighted')).toBeNull();
    expect(getTrigger().className).not.toContain('ring-[var(--focus-ring)]');
  });

  it('does not apply shortcut highlight styling to the field trigger variant', () => {
    vi.useFakeTimers();
    const { onChange, rerender } = renderSelector({ triggerVariant: 'field', highlightSignal: 0 });
    rerender(
      <PermissionSelector
        permissionMode="bypassPermissions"
        onPermissionModeChange={onChange}
        triggerVariant="field"
        highlightSignal={1}
      />,
    );
    const trigger = getTrigger();
    expect(trigger.getAttribute('data-shortcut-highlighted')).toBeNull();
    expect(trigger.className).not.toContain('ring-[var(--focus-ring)]');
  });
});

it('shows the snapshot limits while allowing permission changes and clears them after checkout', async () => {
  const { onChange, rerender } = renderSelector({ permissionMode: 'bypassPermissions', readOnlySnapshot: true });
  const status = 'newChat.permissionSelector.readOnlySnapshot';
  const description = 'newChat.permissionSelector.readOnlySnapshotDescription';
  expect(screen.getByText(status)).toBeTruthy();

  fireEvent.click(getTrigger());
  await screen.findByRole('listbox');
  expect(screen.getByText(description)).toBeTruthy();
  fireEvent.click(screen.getByRole('option', { name: '默认权限' }));
  expect(onChange).toHaveBeenCalledWith('ask');
  expect(screen.getByText(status)).toBeTruthy();

  rerender(<PermissionSelector permissionMode="ask" onPermissionModeChange={onChange} />);
  expect(screen.queryByText(status)).toBeNull();
  fireEvent.click(getTrigger());
  await screen.findByRole('listbox');
  expect(screen.queryByText(description)).toBeNull();
});
