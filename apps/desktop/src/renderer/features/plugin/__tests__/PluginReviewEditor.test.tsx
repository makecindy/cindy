// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginReviewEditor } from '../PluginReviewEditor';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PluginReviewTarget } from '../../../../shared/pluginMarket';
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => 0 }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { count?: number; name?: string }) => values?.count ? `star ${values.count}` : values?.name ? `${key}: ${values.name}` : key }) }));
const target: PluginReviewTarget = { pluginId: 'plugin-1', serverRoot: 'https://plugins.invalid', ownerKey: 'owner', installedVersion: '1.0.0' };
const saved = { id: 'review-1', anonymous: true, stars: 3 as const, text: 'Old review', version: '0.9.0', createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z', author: { label: 'Anonymous', avatarUrl: null } };
const myReview = vi.fn();
const putMyReview = vi.fn();
let owner = 0;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  setDataOwnerGeneration(`owner-${++owner}`, owner);
  myReview.mockReset().mockResolvedValue({ review: saved, authorPreview: { label: 'Example User', avatarUrl: null } });
  putMyReview.mockReset().mockResolvedValue({ review: saved, summary: { average: 3, count: 1, distribution: { '1': 0, '2': 0, '3': 1, '4': 0, '5': 0 } } });
  Object.assign(window, { electronAPI: { pluginMarket: { myReview, putMyReview } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// 生产入口：真实编辑器，经 IPC fake 观察写请求。契约 §4.3 明确点星不保存、取消不写；
// 原详情测试未覆盖新评价状态。最小输入：已有3星、改5星、空文字；tier: unit。
describe('PluginReviewEditor', () => {
  it('defaults to anonymous, previews the server name and restores the previous choice when editing', async () => {
    myReview.mockResolvedValueOnce({ review: null, authorPreview: { label: 'Example User', avatarUrl: null } });
    const view = render(<PluginReviewEditor request={target} name="Example" onCancel={vi.fn()} />);
    await waitFor(() => expect((screen.getByRole('radio', { name: 'star 5' }) as HTMLButtonElement).disabled).toBe(false));
    const toggle = screen.getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('settings.ghosts.reviews.publicName: Example User')).toBeTruthy();
    expect(putMyReview).not.toHaveBeenCalled();
    view.unmount();
    myReview.mockResolvedValueOnce({ review: { ...saved, anonymous: false }, authorPreview: { label: 'Example User', avatarUrl: null } });
    render(<PluginReviewEditor request={target} name="Example" onCancel={vi.fn()} />);
    await screen.findByDisplayValue('Old review');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });
  it('loads the last review, edits only a draft and requires explicit submission', async () => {
    const onSaved = vi.fn();
    render(<PluginReviewEditor request={target} name="Example" onCancel={vi.fn()} onSaved={onSaved} />);
    const input = await screen.findByDisplayValue('Old review');
    expect(screen.getByRole('radio', { name: 'star 3' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'star 5' }));
    fireEvent.change(input, { target: { value: '' } });
    expect(putMyReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(putMyReview).toHaveBeenCalledWith(target, { anonymous: true, stars: 5, text: '' });
  });
  it('cancel never writes and a failed read is not treated as a new review', async () => {
    myReview.mockRejectedValueOnce(new Error('offline'));
    const onCancel = vi.fn();
    render(<PluginReviewEditor request={target} name="Example" onCancel={onCancel} />);
    await screen.findByRole('alert');
    expect((screen.getByRole('radio', { name: 'star 5' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.cancel' }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(putMyReview).not.toHaveBeenCalled();
  });
  it('keeps the draft after a failed write and ignores an old owner response', async () => {
    putMyReview.mockRejectedValueOnce(new Error('offline'));
    const view = render(<PluginReviewEditor request={target} name="Example" onCancel={vi.fn()} />);
    const input = await screen.findByDisplayValue('Old review');
    fireEvent.change(input, { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }));
    await screen.findByRole('alert');
    expect((input as HTMLTextAreaElement).value).toBe('Draft');
    view.unmount();
    let resolve!: (value: unknown) => void;
    myReview.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const onSaved = vi.fn();
    render(<PluginReviewEditor request={target} name="Example" onCancel={vi.fn()} onSaved={onSaved} />);
    await waitFor(() => expect(myReview).toHaveBeenCalledTimes(2));
    setDataOwnerGeneration('different-owner', ++owner);
    await act(async () => resolve({ review: saved, authorPreview: { label: 'Example User', avatarUrl: null } }));
    expect(screen.queryByDisplayValue('Old review')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });
});
