// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BuiltinToolsSection } from '../BuiltinToolsSection';

const api = vi.hoisted(() => ({
  list: vi.fn(), setEnabled: vi.fn(), setProjectEnabled: vi.fn(),
  clearProjectEnabled: vi.fn(), error: vi.fn(), success: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: api.error, success: api.success } }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('react-i18next', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});

function tools(name: string, enabled = false) {
  return [{
    id: 'demo', name, description: 'Demo tool', effectiveEnabled: enabled,
    projectOverride: { enabled, workingDir: name },
  }];
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('electronAPI', { maker: { plugins: api } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps the scope picker, but no stale controls, while switching projects', async () => {
  const next = Promise.withResolvers<ReturnType<typeof tools>>();
  api.list.mockResolvedValueOnce(tools('First')).mockReturnValueOnce(next.promise);
  const { rerender } = render(<BuiltinToolsSection workingDir="/first" />);
  await screen.findByText('First');
  rerender(<BuiltinToolsSection workingDir="/next" />);
  expect(screen.getByLabelText('settings.builtinTools.scopePicker.ariaLabel')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.defaults.restore' })).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('ccAgent.common.loading');
  await act(async () => next.resolve(tools('Next', true)));
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByText('First')).toBeNull();
});

it('ignores a late first read even after switching from A to B and back to A', async () => {
  const first = Promise.withResolvers<ReturnType<typeof tools>>();
  const middle = Promise.withResolvers<ReturnType<typeof tools>>();
  api.list.mockReturnValueOnce(first.promise).mockReturnValueOnce(middle.promise)
    .mockResolvedValueOnce(tools('Latest', true));
  const { rerender } = render(<BuiltinToolsSection workingDir="/a" />);
  rerender(<BuiltinToolsSection workingDir="/b" />);
  rerender(<BuiltinToolsSection workingDir="/a" />);
  await screen.findByText('Latest');
  await act(async () => {
    middle.reject(new Error('late'));
    first.resolve(tools('Stale'));
  });
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(api.error).not.toHaveBeenCalled();
});

it('allows an inline retry for the requested scope and distinguishes an empty list', async () => {
  api.list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
  render(<BuiltinToolsSection workingDir="/project" />);
  expect((await screen.findByRole('alert')).textContent).toContain('settings.builtinTools.loadFailed');
  expect(screen.queryByText('settings.builtinTools.empty')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
  await screen.findByText('settings.builtinTools.empty');
  expect(api.list.mock.calls).toEqual([['/project'], ['/project']]);
});

it.each(['toggle', 'reset'])('keeps a delayed %s on its original target but reloads the visible scope', async action => {
  const saved = Promise.withResolvers<void>();
  api.list.mockImplementation(async (dir?: string) => tools(dir ?? 'Default'));
  api.setProjectEnabled.mockReturnValue(saved.promise);
  api.clearProjectEnabled.mockReturnValue(saved.promise);
  const { rerender } = render(<BuiltinToolsSection workingDir="/first" />);
  await screen.findByText('/first');
  fireEvent.click(action === 'toggle'
    ? screen.getByRole('switch')
    : screen.getByRole('button', { name: 'settings.defaults.restore' }));
  rerender(<BuiltinToolsSection workingDir="/next" />);
  await screen.findByText('/next');
  await act(async () => saved.resolve());
  await waitFor(() => expect(api.success).toHaveBeenCalledOnce());
  expect(api.list).toHaveBeenLastCalledWith('/next');
  expect(screen.queryByText('/first')).toBeNull();
  expect(api.setProjectEnabled.mock.calls).toEqual(action === 'toggle' ? [['/first', 'demo', true]] : []);
  expect(api.clearProjectEnabled.mock.calls).toEqual(action === 'reset' ? [['/first', 'demo']] : []);
});

it('targets user defaults only after the scope picker has loaded them', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView ??= () => {};
  const defaults = Promise.withResolvers<ReturnType<typeof tools>>();
  api.list.mockResolvedValueOnce(tools('Project', true))
    .mockReturnValueOnce(defaults.promise).mockResolvedValueOnce(tools('Default', true));
  render(<BuiltinToolsSection workingDir="/alpha" />);
  await screen.findByText('Project');
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
  fireEvent.keyDown(screen.getByRole('option', { name: /scopePicker.userDefault/ }), { key: 'Enter' });
  expect(api.list).toHaveBeenLastCalledWith(undefined);
  expect(screen.queryByRole('switch')).toBeNull();
  await act(async () => defaults.resolve(tools('Default')));
  fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(api.success).toHaveBeenCalledOnce());
  expect(api.setEnabled.mock.calls).toEqual([['demo', true]]);
  expect(api.setProjectEnabled).not.toHaveBeenCalled();
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
});
