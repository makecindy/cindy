// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginReviewsSection } from '../PluginReviewsSection';
import { PluginQuickReview } from '../PluginQuickReview';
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

describe('PluginReviewsSection', () => {
  it.each(['share', 'uninstall'] as const)('retries the same %s draft without reloading the editor', async scene => {
    myReview.mockResolvedValue({ review: null });
    putMyReview.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ review: mine, summary });
    render(<PluginQuickReview pluginId={target.pluginId} scene={scene} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'star 3' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Kept draft' } });
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.submit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.remote.retry' }));
    await screen.findByText('settings.ghosts.reviews.sent');
    expect(putMyReview).toHaveBeenNthCalledWith(2, target, { anonymous: false, stars: 3, text: 'Kept draft' });
    expect(myReview).toHaveBeenCalledOnce();
  });
  it('keeps the private review retry available after switching the public list', async () => {
    myReview.mockRejectedValueOnce(new Error('offline'));
    reviews.mockResolvedValue({ items: [{ ...mine, id: 'other', text: 'Public' }], textCount: 1, nextCursor: null, summary: { ...summary, count: 2 } });
    render(subject());
    await screen.findByRole('alert');
    fireEvent.click(await screen.findByRole('checkbox'));
    await screen.findByText('Public');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.remote.retry' }));
    await screen.findByRole('button', { name: 'settings.ghosts.reviews.edit' });
    expect(myReview).toHaveBeenCalledTimes(2);
  });
  it('filters before paging, keeps my rating and ignores old pages after switching back', async () => {
    let intersect!: () => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    const written = { ...mine, id: 'written', text: 'First comment' };
    const stars = { ...mine, id: 'stars' };
    const page = { textCount: 2, summary: { ...summary, count: 4, distribution: { ...summary.distribution, '3': 4 } } };
    const late = deferred<unknown>();
    reviews.mockResolvedValueOnce({ ...page, items: [written], nextCursor: 'written-next' })
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValueOnce({ ...page, items: [stars, mine, written], nextCursor: null })
      .mockResolvedValueOnce({ ...page, items: [written], nextCursor: 'written-next' });
    render(subject());
    const filter = await screen.findByRole('checkbox') as HTMLInputElement;
    expect(filter.checked).toBe(true);
    expect(screen.getByText('ratings 4')).toBeTruthy();
    expect(screen.getAllByRole('article')).toHaveLength(2);
    act(() => intersect());
    fireEvent.click(filter);
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(3));
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(2));
    await act(async () => late.resolve({ ...page, items: [{ ...written, id: 'late', text: 'Late comment' }], nextCursor: null }));
    expect(screen.queryByText('Late comment')).toBeNull();
    expect(reviews.mock.calls.map(([, cursor, only]) => [cursor, only])).toEqual([
      [null, true], ['written-next', true], [null, false], [null, true],
    ]);
    expect(myReview).toHaveBeenCalledOnce();
  });
  it('loads text reviews after the first review target lookup fails', async () => {
    reviewTarget.mockRejectedValueOnce(new Error('offline'));
    reviews.mockResolvedValue({ items: [{ ...mine, id: 'written', text: 'Retried comment' }], textCount: 1, nextCursor: null, summary });
    render(subject());
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.remote.retry' }));
    expect(await screen.findByText('Retried comment')).toBeTruthy();
    expect(reviews).toHaveBeenCalledWith(target, null, true);
  });

  it('retries the selected all-ratings list without restoring the default filter', async () => {
    const page = { textCount: 1, summary: { ...summary, count: 2 }, nextCursor: null };
    const written = { ...mine, id: 'written', text: 'Public' };
    reviews.mockResolvedValueOnce({ ...page, items: [written] }).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...page, items: [written, mine] });
    render(subject());
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.remote.retry' }));
    await screen.findByText('Public');
    expect(reviews.mock.calls.map(([, , only]) => only)).toEqual([true, false, false]);
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false);
  });

  it('handles a filtered empty page with ratings and no text', async () => {
    reviews.mockResolvedValue({ items: [], nextCursor: null, summary, textCount: 0 });
    render(subject());
    expect(await screen.findByText('settings.ghosts.reviews.noText')).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('settings.ghosts.reviews.loadFailed')).toBeNull();
  });
  it('stops loading hidden pages when only ratings remain', async () => {
    const observe = vi.fn();
    vi.stubGlobal('IntersectionObserver', class { observe = observe; disconnect() {} });
    reviews.mockResolvedValueOnce({ items: [{ ...mine, id: 'other', text: 'Public' }], nextCursor: null,
      summary: { ...summary, count: 2 }, textCount: 1 })
      .mockResolvedValueOnce({ items: [mine], nextCursor: 'more-stars', summary: { ...summary, count: 2 }, textCount: 0 });
    render(subject());
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(await screen.findByText('settings.ghosts.reviews.noText')).toBeTruthy();
    expect(observe).not.toHaveBeenCalled();
  });
  it.each([1, 5])('starts a first review at %i stars without publishing or steering the comment', async stars => {
    myReview.mockResolvedValue({ review: null });
    reviews.mockResolvedValue({ items: [], nextCursor: null, summary: emptySummary });
    const pending = { ...mine, stars, text: 'Real task', textModerationStatus: 'pending' };
    putMyReview.mockResolvedValue({ review: pending, summary: emptySummary });
    render(subject());
    const choice = await screen.findByRole('radio', { name: `star ${stars}` });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(input.placeholder).toBe('settings.ghosts.reviews.howWasIt');
    fireEvent.click(choice);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
    expect(screen.getByRole('radio', { checked: true })).toBe(choice);
    expect(putMyReview).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: pending.text } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.submit' }));
    expect(await screen.findByText('settings.ghosts.reviews.moderationPending')).toBeTruthy();
    expect(putMyReview).toHaveBeenCalledExactlyOnceWith(target, { stars, anonymous: true, text: pending.text });
    expect(myReview).toHaveBeenCalledOnce();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });
  it('can start with words, retains the draft on a failed save and submits only after a deliberate rating', async () => {
    myReview.mockResolvedValue({ review: null });
    putMyReview.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ review: { ...mine, text: 'A task' }, summary });
    render(subject());
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.reviews.action' }));
    const input = await screen.findByRole('textbox') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'A task' } });
    const submit = screen.getByRole('button', { name: 'settings.ghosts.reviews.submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(putMyReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'star 3' }));
    fireEvent.click(submit);
    await screen.findByRole('alert');
    expect(input.value).toBe('A task');
    fireEvent.click(submit);
    await screen.findByRole('button', { name: 'settings.ghosts.reviews.edit' });
    expect(putMyReview).toHaveBeenCalledTimes(2);
    expect(putMyReview).toHaveBeenLastCalledWith(target, { stars: 3, anonymous: true, text: 'A task' });
  });
  it('waits for the private review before offering a new rating and keeps a read failure read-only', async () => {
    const response = deferred<unknown>();
    myReview.mockReturnValueOnce(response.promise);
    render(subject());
    await screen.findByText('ratings 1');
    expect(screen.queryByRole('radio')).toBeNull();
    await act(async () => response.resolve(Promise.reject(new Error('unavailable'))));
    await screen.findByRole('alert');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(putMyReview).not.toHaveBeenCalled();
  });
  it('keeps a personal star-only rating visible and can add words without reselecting a rating or identity', async () => {
    const previous = { ...mine, anonymous: false, author: { label: 'Example User', avatarUrl: null } };
    myReview.mockResolvedValue({ review: previous, authorPreview: previous.author });
    const updated = { ...previous, text: 'Used to check an order' };
    putMyReview.mockResolvedValue({ review: updated, summary });
    render(subject());
    const own = await screen.findByRole('article', { name: 'settings.ghosts.reviews.mine' });
    expect(within(own).getByRole('img', { name: 'star 3' })).toBeTruthy();
    fireEvent.click(within(own).getByRole('button', { name: 'settings.ghosts.reviews.action' }));
    const input = await screen.findByRole('textbox');
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('radio', { checked: true }).getAttribute('aria-label')).toBe('star 3');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(putMyReview).not.toHaveBeenCalled();
    reviews.mockResolvedValue({ items: [updated], summary, nextCursor: null });
    fireEvent.change(input, { target: { value: updated.text } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.update' }));
    expect(await screen.findByText(updated.text)).toBeTruthy();
    expect(putMyReview).toHaveBeenCalledExactlyOnceWith(target, { stars: 3, anonymous: false, text: updated.text });
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.action' })).toBeNull();
  });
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
    await act(async () => { render(<PluginQuickReview pluginId={target.pluginId} scene="share" />); });
    expect(myReview).toHaveBeenCalledOnce();
    expect(screen.getByText('My uninstalled plugin review')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.reviews.moderationPending')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.edit' })).toBeNull();
  });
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
    expect(screen.getByRole('button', { name: 'settings.ghosts.reviews.cancel', expanded: true })).toBe(editorToggle);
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
