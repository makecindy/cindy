// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginReviewsSection } from '../PluginReviewsSection';
import { PluginSharedUsage } from '../PluginSharedUsage';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
const runtime = vi.hoisted(() => ({ generation: 0 }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => runtime.generation }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, values?: { count?: number; value?: string }) =>
  key.endsWith('.reviews.count') ? `ratings ${values?.count}` : values?.value ? `score ${values.value} (${values.count})` : values?.count ? `star ${values.count}` : key }) }));
const summary = { average: 3, count: 1, distribution: { '1': 0, '2': 0, '3': 1, '4': 0, '5': 0 } };
const emptySummary = { average: null, count: 0, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } };
const mine = { anonymous: true, id: 'review-1', stars: 3, text: '', version: '0.9.0', createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z', author: { label: 'Anonymous', avatarUrl: null } };
const target = { pluginId: 'plugin-1', serverRoot: 'https://plugins.invalid', ownerKey: 'owner', installedVersion: '1.0.0' };
const detail = { pluginId: target.pluginId, sourceType: 'server', scope: 'public', ratingStatistics: summary, reviewSource: target } as unknown as PluginMarketItem;
const reviewTarget = vi.fn(), myReview = vi.fn(), reviews = vi.fn(), putMyReview = vi.fn();
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  setDataOwnerGeneration('section-owner', ++runtime.generation);
  reviewTarget.mockReset().mockResolvedValue(target);
  myReview.mockReset().mockResolvedValue({ review: mine, authorPreview: { label: 'Example User', avatarUrl: null } });
  reviews.mockReset().mockResolvedValue({ items: [mine], nextCursor: null, summary });
  putMyReview.mockReset();
  Object.assign(window, { electronAPI: { pluginMarket: { reviewTarget, myReview, reviews, putMyReview } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function subject(onChanged?: () => void) { return <><PluginSharedUsage detail={detail} /><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" onChanged={onChanged} /></>; }

// 生产入口：详情评价区与共享指标。契约 §4.3：未装只读、已装可修改、覆盖共享同一事实、
// 异步旧页不能覆盖提交。已有详情测试只测配置/安装。最小输入：纯星评与在途旧页；unit。
describe('PluginReviewsSection', () => {
  it('opens an existing star-only review for editing without a withdrawal action', async () => {
    const onChanged = vi.fn();
    render(subject(onChanged));
    const edit = await screen.findByRole('button', { name: 'settings.ghosts.reviews.edit' });
    expect(onChanged).not.toHaveBeenCalled();
    expect(await screen.findByText('settings.ghosts.reviews.noText')).toBeTruthy();
    expect(screen.getAllByRole('progressbar')).toHaveLength(5);
    expect((screen.getByRole('progressbar', { name: 'star 3' }) as HTMLProgressElement).value).toBe(1);
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.withdraw' })).toBeNull();
    fireEvent.click(edit);
    await screen.findByRole('button', { name: 'settings.ghosts.reviews.update' });
    expect(myReview).toHaveBeenCalledOnce();
    expect(screen.getByRole('radio', { name: 'star 3' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.withdraw' })).toBeNull();
    expect(putMyReview).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });
  // 未安装的市场详情仍展示公开评分；私有评价入口不能触发无安装资格的本人请求。
  // 生产入口为详情评价区，最小失败输入是 installedVersion=null；unit。
  it('reads public reviews while uninstalled without requesting or showing my review', async () => {
    reviewTarget.mockResolvedValue({ ...target, installedVersion: null });
    myReview.mockRejectedValue(new Error('[PLUGIN_NOT_INSTALLED] no installation'));
    reviews.mockResolvedValue({ items: [{ ...mine, text: 'Public comment' }], nextCursor: null, summary });
    render(subject());
    await screen.findByText('settings.ghosts.reviews.anonymousAuthor');
    expect(screen.getByRole('group', { name: 'score 3.0 (1)' })).toBeTruthy();
    expect(myReview).not.toHaveBeenCalled();
    expect(screen.queryByText('settings.ghosts.reviews.mine')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.action' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.withdraw' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  // Unit: an account-free install can read public comments without a signed-in author.
  it('keeps an account-free installation read-only without a failed private review request', async () => {
    reviewTarget.mockResolvedValue({ ...target, canReadOwnReview: false });
    myReview.mockRejectedValue(new Error('[PERMISSION_DENIED] Sign in to review'));
    reviews.mockResolvedValue({ items: [{ ...mine, text: 'Public comment' }], nextCursor: null, summary });
    render(subject());
    expect(await screen.findByText('Public comment')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.reviews.signIn')).toBeTruthy();
    expect(myReview).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.action' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.remote.retry' })).toBeNull();
  });
  it.each(['pending', 'rejected'] as const)('shows the author’s %s review outside the public list and keeps its status while editing', async status => {
    const privateReview = { ...mine, text: 'Author-only comment', textModerationStatus: status };
    const label = `settings.ghosts.reviews.moderation${status === 'pending' ? 'Pending' : 'Rejected'}`;
    myReview.mockResolvedValue({ review: privateReview, authorPreview: { label: 'Example User', avatarUrl: null } });
    reviews.mockResolvedValue({ items: [], nextCursor: null, summary: emptySummary });
    render(subject());
    const card = await screen.findByRole('article', { name: 'settings.ghosts.reviews.mine' });
    expect(within(card).getByText(privateReview.text)).toBeTruthy();
    expect(within(card).getByText(label)).toBeTruthy();
    expect(await screen.findByText('settings.ghosts.reviews.noPublicReviews')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.edit' }));
    expect((await screen.findByRole('textbox') as HTMLTextAreaElement).value).toBe(privateReview.text);
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByRole('article', { name: 'settings.ghosts.reviews.mine' })).toBeNull();
  });
  it('shows a signed-in author their private review after uninstall in read-only mode', async () => {
    reviewTarget.mockResolvedValue({ ...target, installedVersion: null, canReadOwnReview: true });
    myReview.mockResolvedValue({ review: { ...mine, text: 'My uninstalled plugin review', textModerationStatus: 'pending' } });
    reviews.mockResolvedValue({ items: [], nextCursor: null, summary: emptySummary });
    render(subject());
    expect(await screen.findByText('My uninstalled plugin review')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.reviews.moderationPending')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.edit' })).toBeNull();
  });
  // The real detail observer can fire twice before React commits and pages can overlap after a review is updated.
  it('loads the visible next page once and merges reviews by id', async () => {
    const observed = vi.fn();
    let intersect!: () => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
        observed(options.root);
        intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    const next = deferred<unknown>();
    const newer = { ...mine, id: 'new-id', text: 'Next page', author: { label: '用户', avatarUrl: null } };
    const named = { ...newer, id: 'named-user', anonymous: false, text: 'Signed' };
    const multi = { ...summary, count: 3, distribution: { ...summary.distribution, '3': 3 } };
    reviews.mockResolvedValueOnce({ items: [mine], nextCursor: 'page-2', summary: multi }).mockImplementationOnce(() => next.promise);
    render(subject());
    const list = screen.getByRole('region', { name: 'settings.ghosts.reviews.all' });
    await waitFor(() => expect(observed).toHaveBeenCalledWith(list));
    act(() => { intersect(); intersect(); });
    expect(reviews.mock.calls.map(([, cursor]) => cursor)).toEqual([null, 'page-2']);
    expect(list.getAttribute('aria-busy')).toBe('true');
    await act(async () => next.resolve({ items: [mine, newer, newer, named], nextCursor: null, summary: multi }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
    expect(screen.getByText('Next page').closest('article')?.textContent).toContain('settings.ghosts.reviews.anonymousAuthor');
    expect(screen.getByText('Signed').closest('article')?.querySelector('header')?.textContent).toContain('用户');
    expect(screen.getByText('settings.ghosts.reviews.mine')).toBeTruthy();
    const distribution = screen.getByRole('group', { name: 'settings.ghosts.reviews.distribution' });
    expect(within(distribution).getAllByRole('progressbar')).toHaveLength(5);
    expect(list.getAttribute('aria-busy')).toBeNull();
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
    const editorToggle = await screen.findByRole('button', { name: 'settings.ghosts.reviews.edit' });
    fireEvent.click(editorToggle);
    await screen.findByRole('textbox');
    expect(screen.getByRole('button', { name: 'settings.ghosts.reviews.edit', expanded: true })).toBe(editorToggle);
    fireEvent.click(editorToggle);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(putMyReview).not.toHaveBeenCalled();
    fireEvent.click(editorToggle);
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
  // Unit: two open editors for the same review must not send competing writes.
  it('blocks a second editor while the same review is saving and keeps its draft', async () => {
    const firstWrite = deferred<unknown>();
    const latest = { ...mine, text: 'Second draft', textModerationStatus: 'pending' };
    putMyReview.mockImplementationOnce(() => firstWrite.promise)
      .mockResolvedValueOnce({ review: latest, summary });
    render(<>
      <section aria-label="First entry"><PluginReviewsSection request={target} name="Example" /></section>
      <section aria-label="Second entry"><PluginReviewsSection request={target} name="Example" /></section>
    </>);
    const first = within(screen.getByRole('region', { name: 'First entry' }));
    const second = within(screen.getByRole('region', { name: 'Second entry' }));
    for (const [entry, text] of [[first, 'First draft'], [second, latest.text]] as const) {
      fireEvent.click(await entry.findByRole('button', { name: 'settings.ghosts.reviews.edit' }));
      fireEvent.change(await entry.findByRole('textbox'), { target: { value: text } });
    }
    const update = 'settings.ghosts.reviews.update';
    fireEvent.click(first.getByRole('button', { name: update }));
    fireEvent.submit(second.getByRole('form'));
    expect(putMyReview).toHaveBeenCalledOnce();
    expect((second.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
    await act(async () => firstWrite.resolve({ review: { ...mine, text: 'First draft' }, summary }));
    expect((second.getByRole('textbox') as HTMLTextAreaElement).value).toBe(latest.text);
    fireEvent.click(second.getByRole('button', { name: update }));
    await waitFor(() => expect(first.getByText(latest.text)).toBeTruthy());
    expect(putMyReview).toHaveBeenCalledTimes(2);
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
    await screen.findByText('settings.ghosts.reviews.noReviews');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(await screen.findByRole('button', { name: 'settings.ghosts.reviews.action' })).toBeTruthy();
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
