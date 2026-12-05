// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginReviewEditor } from '../PluginReviewEditor';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PluginReviewTarget } from '../../../../shared/pluginMarket';
const motion = vi.hoisted(() => ({ reduced: false }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => motion.reduced }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => 0 }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { count?: number; name?: string }) => values?.count ? `star ${values.count}` : values?.name ? `${key}: ${values.name}` : key }) }));
const target: PluginReviewTarget = { pluginId: 'plugin-1', serverRoot: 'https://plugins.invalid', ownerKey: 'owner', installedVersion: '1.0.0' };
const saved = { id: 'review-1', anonymous: true, stars: 3 as const, text: 'Old review', version: '0.9.0', createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z', author: { label: 'Anonymous', avatarUrl: null } };
const myReview = vi.fn();
const putMyReview = vi.fn();
let owner = 0;
beforeEach(() => {
  motion.reduced = false;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  setDataOwnerGeneration(`owner-${++owner}`, owner);
  myReview.mockReset().mockResolvedValue({ review: saved, authorPreview: { label: 'Example User', avatarUrl: null } });
  putMyReview.mockReset().mockResolvedValue({ review: saved, summary: { average: 3, count: 1, distribution: { '1': 0, '2': 0, '3': 1, '4': 0, '5': 0 } } });
  Object.assign(window, { electronAPI: { pluginMarket: { myReview, putMyReview } } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

// 生产入口：真实编辑器，经 IPC fake 观察写请求。契约 §4.3 明确点星不保存、取消不写；
// 原详情测试未覆盖新评价状态。最小输入：已有3星、改5星、空文字；tier: unit。
describe('PluginReviewEditor', () => {
  it('selects the focused star on Enter and saves only from the submit button', async () => {
    const user = userEvent.setup();
    render(<PluginReviewEditor request={target} name="Example" />);
    await screen.findByDisplayValue('Old review');
    const submit = screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }) as HTMLButtonElement;
    const fourth = screen.getByRole('radio', { name: 'star 4' });
    expect(submit.disabled).toBe(true);
    fourth.focus();
    await user.keyboard('{Enter}');
    expect(fourth.getAttribute('aria-checked')).toBe('true');
    expect(submit.disabled).toBe(false);
    const fifth = screen.getByRole('radio', { name: 'star 5' });
    fifth.focus();
    await user.keyboard('{Enter}');
    expect(fifth.getAttribute('aria-checked')).toBe('true');
    expect(putMyReview).not.toHaveBeenCalled();
    await user.click(submit);
    await waitFor(() => expect(putMyReview).toHaveBeenCalledExactlyOnceWith(target, { anonymous: true, stars: 5, text: 'Old review' }));
  });

  it('submits on plain Enter only with a valid changed draft, leaving IME and Shift+Enter alone', async () => {
    render(<PluginReviewEditor request={target} name="Example" />);
    const input = await screen.findByDisplayValue('Old review');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(putMyReview).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'Changed' } });
    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(putMyReview).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(putMyReview).toHaveBeenCalledExactlyOnceWith(target, { anonymous: true, stars: 3, text: 'Changed' }));
  });

  it.each([false, true])('keeps five stars colored and animates only a new selection (reduced motion=%s)', async reduced => {
    motion.reduced = reduced;
    myReview.mockResolvedValueOnce({ review: { ...saved, stars: 5 }, authorPreview: { label: 'Example User', avatarUrl: null } });
    render(<PluginReviewEditor request={target} name="Example" />);
    await screen.findByDisplayValue('Old review');
    const row = screen.getByRole('radiogroup');
    const five = screen.getByRole('radio', { name: 'star 5' });
    expect(row.dataset.fiveStars).toBe('true');
    expect(row.dataset.fiveEntered).toBeUndefined();
    fireEvent.click(five);
    expect(row.dataset.fiveEntered).toBeUndefined();
    fireEvent.click(screen.getByRole('radio', { name: 'star 4' }));
    expect(row.dataset.fiveStars).toBeUndefined();
    fireEvent.click(five);
    const effects = [...row.querySelectorAll('.plugin-review-color')];
    expect(effects).toHaveLength(5);
    expect(row.dataset.fiveStars).toBe('true');
    expect(row.dataset.fiveEntered).toBe(reduced ? undefined : 'true');
    const echo = five.querySelector('.plugin-review-five-echo circle');
    expect(Boolean(echo)).toBe(!reduced);
    fireEvent.click(five);
    expect(five.querySelector('.plugin-review-five-echo circle')).toBe(echo);
    expect([...row.querySelectorAll('.plugin-review-color')]).toEqual(effects);
    expect(putMyReview).not.toHaveBeenCalled();
  });

  // 生产编辑器：延迟mine曾先展示空草稿/加载行再回填，产生闪烁和高度跳变。
  // 最小输入为在途读取；fake timers区分快/慢响应，不做真实等待；unit。
  it('reveals only the loaded draft and avoids a brief loading flash', async () => {
    vi.useFakeTimers();
    let resolve!: (value: unknown) => void;
    myReview.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await act(async () => { render(<PluginReviewEditor request={target} name="Example" />); });
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(screen.getByRole('status')).toBeTruthy();
    await act(async () => resolve({ review: saved, authorPreview: { label: 'Example User', avatarUrl: null } }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('radio', { name: 'star 3' }).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Old review');
    expect(putMyReview).not.toHaveBeenCalled();
  });
  it('defaults to anonymous, previews the server name and restores the previous choice when editing', async () => {
    myReview.mockResolvedValueOnce({ review: null, authorPreview: { label: 'Example User', avatarUrl: null } });
    const view = render(<PluginReviewEditor request={target} name="Example" />);
    await waitFor(() => expect((screen.getByRole('radio', { name: 'star 5' }) as HTMLButtonElement).disabled).toBe(false));
    const toggle = screen.getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('data-state')).toBe('checked');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.getAttribute('data-state')).toBe('unchecked');
    expect(screen.getByText('settings.ghosts.reviews.publicName: Example User')).toBeTruthy();
    expect(putMyReview).not.toHaveBeenCalled();
    view.unmount();
    myReview.mockResolvedValueOnce({ review: { ...saved, anonymous: false }, authorPreview: { label: 'Example User', avatarUrl: null } });
    render(<PluginReviewEditor request={target} name="Example" />);
    await screen.findByDisplayValue('Old review');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });
  it('loads the last review, edits only a draft and requires explicit submission', async () => {
    const onSaved = vi.fn();
    render(<PluginReviewEditor request={target} name="Example" onSaved={onSaved} />);
    const input = await screen.findByDisplayValue('Old review');
    expect(screen.getByRole('radio', { name: 'star 3' }).getAttribute('aria-checked')).toBe('true');
    const submit = screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'star 5' }));
    expect(submit.disabled).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: 'star 3' }));
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'star 5' }));
    fireEvent.change(input, { target: { value: '' } });
    expect(putMyReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(putMyReview).toHaveBeenCalledWith(target, { anonymous: true, stars: 5, text: '' });
  });
  it('does not allow submission when the saved review could not be loaded', async () => {
    myReview.mockRejectedValueOnce(new Error('offline'));
    render(<PluginReviewEditor request={target} name="Example" />);
    await screen.findByRole('alert');
    expect((screen.getByRole('radio', { name: 'star 5' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'settings.ghosts.reviews.submit' }) as HTMLButtonElement).disabled).toBe(true);
    expect(putMyReview).not.toHaveBeenCalled();
  });
  it('keeps the draft after a failed write and ignores an old owner response', async () => {
    putMyReview.mockRejectedValueOnce(new Error('offline'));
    const view = render(<PluginReviewEditor request={target} name="Example" />);
    const input = await screen.findByDisplayValue('Old review');
    fireEvent.change(input, { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }));
    await screen.findByRole('alert');
    expect((input as HTMLTextAreaElement).value).toBe('Draft');
    view.unmount();
    let resolve!: (value: unknown) => void;
    myReview.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const onSaved = vi.fn();
    render(<PluginReviewEditor request={target} name="Example" onSaved={onSaved} />);
    await waitFor(() => expect(myReview).toHaveBeenCalledTimes(2));
    setDataOwnerGeneration('different-owner', ++owner);
    await act(async () => resolve({ review: saved, authorPreview: { label: 'Example User', avatarUrl: null } }));
    expect(screen.queryByDisplayValue('Old review')).toBeNull();
    expect(myReview).toHaveBeenCalledTimes(2);
    expect(onSaved).not.toHaveBeenCalled();
  });
});
