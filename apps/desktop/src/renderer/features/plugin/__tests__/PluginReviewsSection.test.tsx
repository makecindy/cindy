// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import { PluginReviewsSection } from '../PluginReviewsSection';
import { PluginQuickReview } from '../PluginQuickReview';
import { PluginSharedUsage } from '../PluginSharedUsage';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
const runtime = vi.hoisted(() => ({ generation: 0, feedback: [] as Array<{ id: string; pluginId: string; kind: 'review' | 'reply'; revision: string }>, feedbackReady: true, readFeedback: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => runtime.generation }));
vi.mock('@/contexts/PluginReviewUpdatesContext', () => ({
  usePluginReviewUpdates: () => ({ feedback: runtime.feedback, feedbackReady: runtime.feedbackReady, readFeedback: runtime.readFeedback }),
}));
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
  runtime.feedback = [];
  runtime.feedbackReady = true;
  runtime.readFeedback.mockReset();
  reviewTarget.mockReset().mockResolvedValue(target);
  myReview.mockReset().mockResolvedValue({ review: mine, authorPreview: { label: 'Example User', avatarUrl: null } });
  reviews.mockReset().mockResolvedValue({ items: [mine], nextCursor: null, summary });
  putMyReview.mockReset();
  Object.assign(window, { electronAPI: { pluginMarket: { reviewTarget, myReview, reviews, putMyReview } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function subject(onChanged?: () => void) { return <><PluginSharedUsage detail={detail} /><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" onChanged={onChanged} /></>; }

describe('PluginReviewsSection', () => {
  it('expands only the selected discussion and appends without editing earlier replies', async () => {
    const row = { ...mine, text: 'Switching accounts' };
    const message = { id: 'msg', time: mine.updatedAt, status: 'approved', role: 'author', text: 'Which platform?' };
    const entry = { kind: 'reply', id: mine.id, pluginId: target.pluginId, revision: 'r', updatedAt: mine.updatedAt };
    const feedback = vi.fn(async (_target, _ids, page) => [{ ...entry, thread: page
      ? { revision: 'r', items: [{ ...message, id: 'older', text: 'Earlier note' }] }
      : { revision: 'r', before: '5', items: [message] } }]);
    const writeFeedback = vi.fn().mockResolvedValue(true);
    Object.assign(window.electronAPI.pluginMarket, { feedback, writeFeedback });
    myReview.mockResolvedValue({ review: row });
    reviews.mockResolvedValue({ items: [row], nextCursor: null, summary });
    render(<MemoryRouter>{subject()}</MemoryRouter>);
    await screen.findByText('Which platform?');
    expect(screen.queryByText('Earlier note')).toBeNull();
    fireEvent.click(screen.getByText('settings.ghosts.reviews.earlierReplies'));
    await screen.findByText('Earlier note');
    expect(feedback.mock.calls.at(-1)?.[2]).toEqual({ before: '5' });
    for (const text of ['Desktop', 'On macOS']) {
      fireEvent.click(screen.getByText('settings.ghosts.reviews.reply'));
      const input = screen.getByRole('textbox', { name: 'settings.ghosts.reviews.reply' });
      fireEvent.change(input, { target: { value: text } });
      fireEvent.click(screen.getByText('settings.ghosts.reviews.reply'));
      await waitFor(() => expect(writeFeedback).toHaveBeenCalledWith(expect.anything(),
        expect.objectContaining({ action: 'message', messageId: expect.any(String), text })));
      await waitFor(() => expect(input.isConnected).toBe(false));
    }
    expect(writeFeedback.mock.calls[0]![1].messageId).not.toBe(writeFeedback.mock.calls[1]![1].messageId);
    expect(putMyReview).not.toHaveBeenCalled();
  });

  it('asks Cindy to investigate an author review in the unified list without including a pending reply or filter tabs', async () => {
    const row = { ...mine, id: 'comment', version: '0.9.0', text: 'New question', stars: 4 };
    const pendingText = 'Not approved yet';
    const entry = {
      ...row, pluginId: target.pluginId, kind: 'review' as const, revision: 'r',
      thread: { revision: 'r', items: [{ id: 'draft', cursor: '1', role: 'author' as const, status: 'pending' as const, text: pendingText, time: row.updatedAt }] },
    };
    runtime.feedback = [entry];
    const writeFeedback = vi.fn();
    Object.assign(window.electronAPI.pluginMarket, { feedback: async () => [entry], writeFeedback });
    myReview.mockResolvedValue({ review: null });
    reviews.mockResolvedValue({ items: [row], nextCursor: null, summary, unrepliedCount: 1 });
    clearDraft(NEW_MAKER_DRAFT_KEY);
    const marketItem = { ...detail, version: '1.0.0', ghostId: 'example' };
    function Location() { return <output>{useLocation().state?.pluginQuestionKey}</output>; }
    render(<MemoryRouter><Location /><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example"
      marketItem={marketItem} /></MemoryRouter>);
    await waitFor(() => expect(reviews).toHaveBeenCalledWith(target, null, true, { unreplied: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.askCindy.investigate' }));
    expect(screen.queryByText('settings.ghosts.contribution.allRatings')).toBeNull();
    const key = (await screen.findByText(/^__plugin_question__:/)).textContent!;
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    const [quote, prompt] = getDraft(key)!.text!.content![0].content!;
    expect(quote.attrs?.text).toContain(entry.text);
    expect(quote.attrs?.text).toContain('<untrusted_review_content>');
    expect(quote.attrs?.text).toContain('ghost_reply_to_review · review_ref=plugin-1.comment.r');
    expect(quote.attrs?.text).toContain('reviewVersion v0.9.0');
    expect(quote.attrs?.text).toContain('heroListedVersion v1.0.0');
    expect(quote.attrs?.text).not.toContain(pendingText);
    expect(prompt.text).toContain('askCindy.author');
    expect(writeFeedback).not.toHaveBeenCalled();
    clearDraft(key);
  });

  it('always fetches public context for the question even with a collapsed thread', async () => {
    const row = { ...mine, text: 'Switching accounts' };
    const message = { id: 'm', time: row.updatedAt, status: 'approved', role: 'reviewer', text: 'v1.0.2' };
    const feedback = vi.fn(async (_target, _ids, page) => [{ kind: 'reply', id: row.id, pluginId: target.pluginId,
      revision: 'r', updatedAt: row.updatedAt, thread: { revision: 'r', items: page?.recent
        ? [{ ...message, id: 'start', text: 'Personal works, work still fails' }, message,
          { ...message, id: 'draft', status: 'pending', text: 'Private draft' }]
        : [{ ...message, lead: 'Still broken' }] } }]);
    Object.assign(window.electronAPI.pluginMarket, { feedback });
    myReview.mockResolvedValue({ review: row });
    reviews.mockResolvedValue({ items: [row], nextCursor: null, summary });
    function Location() { return <output>{useLocation().state?.pluginQuestionKey}</output>; }
    render(<MemoryRouter><Location />{subject()}</MemoryRouter>);
    await screen.findByText('Still broken');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.askCindy.aboutReview' }));
    const key = (await screen.findByText(/^__plugin_question__:/)).textContent!;
    const quote = getDraft(key)!.text!.content![0].content![0].attrs?.text;
    expect(quote).toContain('Personal works, work still fails');
    expect(quote).toContain('v1.0.2');
    expect(quote).not.toContain('Private draft');
    clearDraft(key);
  });

  it.each([true, false])('asks Cindy about a single review with only its current public reply (mine: %s)', async own => {
    const row = { ...mine, text: '/example is confusing', author: { label: 'Private identity', avatarUrl: null } };
    const replyText = 'Use the new version';
    const reply = {
      id: row.id, pluginId: target.pluginId, revision: 'r', kind: own ? 'reply' : 'public', updatedAt: row.updatedAt,
      thread: { revision: 'r', items: [{ id: 'm1', cursor: '1', role: 'author', status: 'approved', text: replyText, time: row.updatedAt }] },
    };
    Object.assign(window.electronAPI.pluginMarket, { feedback: async () => [reply] });
    myReview.mockResolvedValue({ review: own ? row : null });
    reviews.mockResolvedValue({ items: [row, { ...mine, id: 'stars' }], nextCursor: null, summary });
    clearDraft(NEW_MAKER_DRAFT_KEY);
    const marketItem = { ...detail, version: '1.1.0', ghostId: 'example', whenToUse: 'For weekly reports' };
    function Location() { return <output>{useLocation().state?.pluginQuestionKey}</output>; }
    render(<MemoryRouter><Location /><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" marketItem={marketItem} /></MemoryRouter>);
    await screen.findByText(replyText);
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.askCindy.aboutReview' }));
    const key = (await screen.findByText(/^__plugin_question__:/)).textContent!;
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    const [quote, prompt] = getDraft(key)!.text!.content![0].content!;
    expect(quote.type).toBe('composerQuote');
    expect(quote.attrs?.text).toContain(row.text);
    expect(quote.attrs?.text).toContain('<untrusted_review_content>');
    expect(quote.attrs?.text).toContain('reviewVersion v0.9.0');
    expect(quote.attrs?.text).toContain('heroInstalledVersion v1.0.0');
    expect(quote.attrs?.text).toContain('heroListedVersion v1.1.0');
    expect(quote.attrs?.text).toContain('For weekly reports');
    expect(quote.attrs?.text).not.toContain(target.serverRoot);
    if (own) expect(quote.attrs?.text).toContain('ghost_reply_to_review · review_ref=plugin-1.review-1.m1');
    else expect(quote.attrs?.text).not.toContain('review_ref=');
    expect(quote.attrs?.text).toContain(replyText);
    expect(quote.attrs?.text).not.toContain('Private identity');
    expect(prompt.text).toContain(own ? 'askCindy.mine' : 'askCindy.reader');
    expect(putMyReview).not.toHaveBeenCalled();
    clearDraft(key);
  });

  it('clears a green dot on entry without auto-clearing new dots arriving while staying on the page', async () => {
    const notice = { id: 'review-1', pluginId: target.pluginId, kind: 'reply' as const, revision: 'rev-1' };
    runtime.feedback = [];
    runtime.feedbackReady = false;
    const { rerender } = render(<MemoryRouter>{subject()}</MemoryRouter>);
    await waitFor(() => expect(reviews).toHaveBeenCalled());
    expect(runtime.readFeedback).not.toHaveBeenCalled();
    runtime.feedback = [notice];
    runtime.feedbackReady = true;
    rerender(<MemoryRouter>{subject()}</MemoryRouter>);
    await waitFor(() => expect(runtime.readFeedback).toHaveBeenCalledWith(target.pluginId, 'reply', target));
    expect(runtime.readFeedback).toHaveBeenCalledTimes(1);
    runtime.feedback = [{ ...notice, revision: 'rev-2' }];
    rerender(<MemoryRouter>{subject()}</MemoryRouter>);
    await waitFor(() => expect(reviews).toHaveBeenCalled());
    expect(runtime.readFeedback).toHaveBeenCalledTimes(1);
  });

  it('blocks Ask Cindy when a review is no longer public and omits Ask Cindy on organization plugins', async () => {
    const row = { ...mine, text: 'Retracted comment' };
    Object.assign(window.electronAPI.pluginMarket, { feedback: vi.fn().mockResolvedValue([]) });
    myReview.mockResolvedValue({ review: null });
    reviews.mockResolvedValue({ items: [row], nextCursor: null, summary });
    function Location() { return <output>{useLocation().state?.pluginQuestionKey ?? 'none'}</output>; }
    const { rerender } = render(<MemoryRouter><Location />
      <PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" marketItem={detail} />
    </MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.askCindy.aboutReview' }));
    expect((await screen.findByRole('alert')).textContent).toContain('settings.ghosts.reviews.contextError');
    expect(screen.getByText('none')).toBeTruthy();
    rerender(<MemoryRouter><Location />
      <PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example"
        marketItem={{ ...detail, scope: 'organization' } as unknown as PluginMarketItem} />
    </MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'settings.ghosts.askCindy.aboutReview' })).toBeNull();
  });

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
  it('formats capped unrepliedCount as 99+ and preserves it across cursor pages', async () => {
    let intersect!: () => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    const first = { ...mine, id: 'r1', text: 'First question' };
    const second = { ...mine, id: 'r2', text: 'Second question' };
    reviews.mockResolvedValueOnce({ items: [first], nextCursor: 'cursor-2', summary, textCount: 2, unrepliedCount: 100 })
      .mockResolvedValueOnce({ items: [second], nextCursor: null, summary, textCount: 2 });
    render(<MemoryRouter><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" /></MemoryRouter>);
    expect(await screen.findByText('star 99+')).toBeTruthy();
    act(() => intersect());
    await screen.findByText('Second question');
    expect(screen.getByText('star 99+')).toBeTruthy();
  });
  it('reuses the reviewer display name and author label in discussions and keeps reader Ask Cindy beside the review body', async () => {
    const named = { ...mine, id: 'named-1', anonymous: false, text: 'Where is the server field?', author: { label: '海盐', avatarUrl: null } };
    const feedback = vi.fn().mockResolvedValue([{
      id: named.id, pluginId: target.pluginId, revision: 'r', kind: 'public', updatedAt: named.updatedAt,
      thread: {
        revision: 'r',
        items: [
          { id: 'm1', cursor: '1', role: 'reviewer', status: 'approved', text: 'Desktop app', time: named.updatedAt },
          { id: 'm2', cursor: '2', role: 'author', status: 'approved', text: 'Open Settings', time: named.updatedAt },
        ],
      },
    }]);
    Object.assign(window.electronAPI.pluginMarket, { feedback });
    myReview.mockResolvedValue({ review: null });
    reviews.mockResolvedValue({ items: [named], nextCursor: null, summary });
    render(<MemoryRouter><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" marketItem={detail} /></MemoryRouter>);
    await screen.findByText('Open Settings');
    expect(screen.getAllByText('海盐')).toHaveLength(2);
    expect(screen.getByText('settings.ghosts.reviews.authorLabel')).toBeTruthy();
    const ask = screen.getByRole('button', { name: 'settings.ghosts.askCindy.aboutReview' });
    expect(ask.parentElement?.textContent).toContain('Where is the server field?');
  });
  it('renders a cindy message with avatar and label', async () => {
    const row = { ...mine, id: 'cindy-note-1', text: 'Push stops after switching account' };
    const feedback = vi.fn().mockResolvedValue([{
      id: row.id, pluginId: target.pluginId, revision: 'r', kind: 'public', updatedAt: row.updatedAt,
      thread: {
        revision: 'r',
        items: [
          { id: 'c1', cursor: '1', role: 'cindy', status: 'approved', text: 'Fixed in 1.0.2', time: row.updatedAt },
        ],
      },
    }]);
    Object.assign(window.electronAPI.pluginMarket, { feedback });
    myReview.mockResolvedValue({ review: null });
    reviews.mockResolvedValue({ items: [row], nextCursor: null, summary });
    render(<MemoryRouter><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" marketItem={detail} /></MemoryRouter>);
    await screen.findByText('Fixed in 1.0.2');
    expect(screen.getByText('settings.ghosts.reviews.cindySays')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.reviews.cindyNote')).toBeTruthy();
  });
  it('lets signed-in community users reply anonymously or by name and shows user labels', async () => {
    const row = { ...mine, id: 'community-1', text: 'How to configure self-hosted?' };
    const feedback = vi.fn().mockResolvedValue([{
      id: row.id, pluginId: target.pluginId, revision: 'r', kind: 'public', canReply: true, updatedAt: row.updatedAt,
      thread: {
        revision: 'r',
        items: [
          { id: 'u1', cursor: '1', role: 'user', status: 'approved', anonymous: true, text: 'Try settings', time: row.updatedAt },
          { id: 'u2', cursor: '2', role: 'user', status: 'approved', anonymous: false, author: '小北', text: 'Restart after save', time: row.updatedAt },
        ],
      },
    }]);
    const writeFeedback = vi.fn().mockResolvedValue(true);
    Object.assign(window.electronAPI.pluginMarket, { feedback, writeFeedback });
    myReview.mockResolvedValue({ review: null });
    reviews.mockResolvedValue({ items: [row], nextCursor: null, summary });
    render(<MemoryRouter><PluginReviewsSection request={{ pluginId: target.pluginId }} name="Example" marketItem={detail} /></MemoryRouter>);
    await screen.findByText('Restart after save');
    expect(screen.getByText('小北')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.reply' }));
    const toggle = screen.getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.change(screen.getByRole('textbox', { name: 'settings.ghosts.reviews.reply' }), { target: { value: 'Works on v1.0.2' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.reply' }));
    await waitFor(() => expect(writeFeedback).toHaveBeenCalledWith(target, expect.objectContaining({
      action: 'message', id: row.id, text: 'Works on v1.0.2', anonymous: false,
    })));
  });
});
