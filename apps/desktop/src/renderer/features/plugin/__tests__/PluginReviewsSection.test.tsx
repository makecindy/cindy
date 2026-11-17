// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginReviewsSection } from '../PluginReviewsSection';
import { PluginSharedUsage } from '../PluginSharedUsage';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
const runtime = vi.hoisted(() => ({ generation: 0 }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => runtime.generation }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, values?: { count?: number; value?: string }) =>
  values?.value ? `score ${values.value} (${values.count})` : values?.count ? `star ${values.count}` : key }) }));
const summary = { average: 3, count: 1, distribution: { '1': 0, '2': 0, '3': 1, '4': 0, '5': 0 } };
const mine = { anonymous: true, id: 'review-1', stars: 3, text: '', version: '0.9.0', createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z', author: { label: 'Anonymous', avatarUrl: null } };
const target = { pluginId: 'plugin-1', serverRoot: 'https://plugins.invalid', ownerKey: 'owner', installedVersion: '1.0.0' };
const detail = { pluginId: target.pluginId, sourceType: 'server', scope: 'public', ratingStatistics: summary, reviewSource: target } as unknown as PluginMarketItem;
const reviewTarget = vi.fn(), myReview = vi.fn(), reviews = vi.fn(), putMyReview = vi.fn(), deleteMyReview = vi.fn();
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  setDataOwnerGeneration('section-owner', ++runtime.generation);
  reviewTarget.mockReset().mockResolvedValue(target);
  myReview.mockReset().mockResolvedValue({ review: mine, authorPreview: { label: 'Example User', avatarUrl: null } });
  reviews.mockReset().mockResolvedValue({ items: [mine], nextCursor: null, summary });
  putMyReview.mockReset(); deleteMyReview.mockReset().mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { pluginMarket: { reviewTarget, myReview, reviews, putMyReview, deleteMyReview } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function subject(onChanged?: () => void) { return <><PluginSharedUsage detail={detail} /><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" onChanged={onChanged} /></>; }

// 生产入口：详情评价区与共享指标。契约 §4.3：未装只读、已装可撤回、覆盖共享同一事实、
// 异步旧页不能覆盖提交。已有详情测试只测配置/安装。最小输入：纯星评与在途旧页；unit。
describe('PluginReviewsSection', () => {
  it('reads star-only reviews, allows withdrawal and refreshes the top score', async () => {
    const onChanged = vi.fn();
    render(subject(onChanged));
    await screen.findByRole('button', { name: 'settings.ghosts.reviews.withdraw' });
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'settings.ghosts.reviews.edit' })).toBeTruthy();
    expect(screen.getByText('Anonymous')).toBeTruthy();
    reviews.mockResolvedValue({ items: [], nextCursor: null, summary: { average: null, count: 0, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.withdraw' }));
    await screen.findByText('settings.ghosts.reviews.empty');
    expect(deleteMyReview).toHaveBeenCalledWith(target);
    expect(screen.queryByRole('group', { name: 'score 3.0 (1)' })).toBeNull();
    expect(putMyReview).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
  });
  // 未安装的市场详情仍展示公开评分；私有评价入口不能触发无安装资格的本人请求。
  // 生产入口为详情评价区，最小失败输入是 installedVersion=null；unit。
  it('reads public reviews while uninstalled without requesting or showing my review', async () => {
    reviewTarget.mockResolvedValue({ ...target, installedVersion: null });
    myReview.mockRejectedValue(new Error('[PLUGIN_NOT_INSTALLED] no installation'));
    render(subject());
    await screen.findByText('Anonymous');
    expect(screen.getByRole('group', { name: 'score 3.0 (1)' })).toBeTruthy();
    expect(myReview).not.toHaveBeenCalled();
    expect(screen.queryByText('settings.ghosts.reviews.mine')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.submit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.withdraw' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('keeps a real public-read failure visible while uninstalled', async () => {
    reviewTarget.mockResolvedValue({ ...target, installedVersion: null });
    reviews.mockRejectedValue(new Error('network unavailable'));
    render(subject());
    expect((await screen.findByRole('alert')).textContent).toContain('settings.ghosts.reviews.loadFailed');
    expect(myReview).not.toHaveBeenCalled();
  });
  it('shares an explicit overwrite with the top score and ignores a slower pre-write page', async () => {
    const onChanged = vi.fn();
    const oldPage = deferred<unknown>();
    reviews.mockImplementationOnce(() => oldPage.promise);
    const updated = { ...mine, stars: 5, text: 'Updated', updatedAt: '2026-11-17T01:00:00.000Z' };
    const updatedSummary = { ...summary, average: 5, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 1 } };
    putMyReview.mockResolvedValue({ review: updated, summary: updatedSummary });
    render(subject(onChanged));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.reviews.edit' }));
    const input = await screen.findByRole('textbox');
    await waitFor(() => expect((screen.getByRole('radio', { name: 'star 5' }) as HTMLButtonElement).disabled).toBe(false));
    reviews.mockResolvedValue({ items: [updated], nextCursor: null, summary: updatedSummary });
    fireEvent.click(screen.getByRole('radio', { name: 'star 5' }));
    fireEvent.change(input, { target: { value: 'Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }));
    await screen.findByRole('group', { name: 'score 5.0 (1)' });
    await act(async () => oldPage.resolve({ items: [mine], nextCursor: null, summary }));
    expect(screen.getByRole('group', { name: 'score 5.0 (1)' })).toBeTruthy();
    expect(putMyReview).toHaveBeenCalledWith(target, { anonymous: true, stars: 5, text: 'Updated' });
    expect(onChanged).toHaveBeenCalledOnce();
  });
  it('discards the old account’s response and reloads the new owner', async () => {
    const oldMine = deferred<unknown>();
    myReview.mockImplementationOnce(() => oldMine.promise);
    const view = render(subject());
    await waitFor(() => expect(myReview).toHaveBeenCalledOnce());
    setDataOwnerGeneration('new-owner', ++runtime.generation);
    myReview.mockResolvedValue({ review: null, authorPreview: { label: 'New user', avatarUrl: null } });
    reviews.mockResolvedValue({ items: [], nextCursor: null, summary: { average: null, count: 0, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } } });
    view.rerender(subject());
    await waitFor(() => expect(myReview).toHaveBeenCalledTimes(2));
    await act(async () => oldMine.resolve({ review: { ...mine, text: 'OLD ACCOUNT' }, authorPreview: { label: 'Old user', avatarUrl: null } }));
    expect(screen.queryByText('OLD ACCOUNT')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.withdraw' })).toBeNull();
  });
  it('lets a refreshed catalog replace an older visible review summary without extra HTTP', async () => {
    const view = render(subject());
    await screen.findByRole('button', { name: 'settings.ghosts.reviews.edit' });
    const reads = reviews.mock.calls.length;
    view.rerender(<><PluginSharedUsage detail={{ ...detail, ratingStatistics: { average: 4, count: 2 } }} />
      <PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" /></>);
    expect(screen.getByRole('group', { name: 'score 4.0 (2)' })).toBeTruthy();
    expect(reviews).toHaveBeenCalledTimes(reads);
  });
});
