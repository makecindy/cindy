// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatSessionFileProvider, type ChatSessionFileContextValue } from '../ChatSessionFileContext';
import { GhostFulfillmentContext, GhostSummonCard } from '../GhostSummonCard';
import { CARD_EXPAND_TOGGLE_EVENT } from '../GhostToolCard';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../../../shared/ghost';
const ghosts = vi.hoisted(() => ({ list: [] as InstalledGhost[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => ghosts.list }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => 0 }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { count?: number }) => args?.count ? `star ${args.count}` : key }) }));
const reviewTarget = vi.fn();
const myReview = vi.fn();
const putMyReview = vi.fn();
const localSession: ChatSessionFileContextValue = {
  sessionId: 'review-session', workingDir: '', origin: { kind: 'local' }, localConfirmed: true,
};

function LocalReviewSession({ children }: PropsWithChildren) {
  return <ChatSessionFileProvider value={localSession}>{children}</ChatSessionFileProvider>;
}

let generation = 0;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  setDataOwnerGeneration('review-owner', ++generation);
  ghosts.list = ['one', 'two'].map((id, index) => ({ manifest: { id, name: id, version: `${index + 1}.0` },
    namespace: null, instanceKey: `_root__${id}`, dir: `/tmp/_ns/_root/${id}`, enabled: false } as InstalledGhost));
  reviewTarget.mockReset().mockImplementation(async ({ instanceId }) => ({ pluginId: instanceId, serverRoot: 'https://plugins.invalid', ownerKey: 'owner', installedVersion: instanceId.includes('one') ? '1.0' : '2.0' }));
  myReview.mockReset().mockResolvedValue({ review: null, authorPreview: { label: 'Example User', avatarUrl: null } });
  putMyReview.mockReset();
  Object.assign(window, { electronAPI: { pluginMarket: { reviewTarget, myReview, putMyReview } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// 生产入口：真实 GhostSummonCard。契约 §4.3 的默认零请求、独立展开与多插件隔离。
// 旧 ghostSummonChip 覆盖调用状态，不覆盖评价。最小输入：停用但仍安装的两个插件；unit。
it.each([true, false])('opens reviews independently while running=%s, without mount-time requests', async running => {
  render(<GhostFulfillmentContext.Provider value={new Map([['message', { ghostIds: new Set(['_root__one', '_root__two']), pendingGhostIds: new Set(['_root__two']), running }]])}>
    <GhostSummonCard directive={{ kind: 'semantic', ghostIds: ['_root__one'] }} messageClientId="message" running={running} />
  </GhostFulfillmentContext.Provider>, { wrapper: LocalReviewSession });
  expect(reviewTarget).not.toHaveBeenCalled();
  expect(myReview).not.toHaveBeenCalled();
  expect(screen.queryByRole('form')).toBeNull();
  const entrance = screen.getByRole('button', { name: 'settings.ghosts.reviews.open' });
  // MessageStream's disclosure listener keeps the clicked entrance in place.
  expect(entrance.matches('button[aria-expanded][data-scroll-disclosure-header]')).toBe(true);
  fireEvent.click(entrance);
  await waitFor(() => expect(myReview).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('chat.ghostSummon.semanticNote')).toBeNull();
  expect(screen.getByText('v1.0')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'star 4' }));
  expect(putMyReview).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'two' }));
  await waitFor(() => expect(myReview).toHaveBeenCalledTimes(2));
  expect(screen.getByText('v2.0')).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'star 4' }).getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.collapse' }));
  expect(entrance.getAttribute('aria-expanded')).toBe('false');
  expect(putMyReview).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'settings.ghosts.reviews.open' }).querySelector('svg')?.getAttribute('fill')).toBe('none');
});

// A remote invocation can share an instance key with a locally installed plugin.
it.each([
  ['a linked device', { kind: 'device', deviceId: 'review-device' }],
  ['an SSH workspace', { kind: 'ssh', remoteHostId: 'review-host' }],
  ['unresolved session ownership', { kind: 'local' }],
] as const)('withholds local reviews for %s', (_state, origin) => {
  render(<ChatSessionFileProvider value={{ ...localSession, origin, localConfirmed: false }}>
    <GhostSummonCard directive={{ kind: 'semantic', ghostIds: ['_root__one'] }} messageClientId="message" />
  </ChatSessionFileProvider>);

  expect(screen.getByRole('button', { name: /one/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.open' })).toBeNull();
  expect(reviewTarget).not.toHaveBeenCalled();
});

it('never offers plugin reviews for Host capabilities', () => {
  render(<GhostSummonCard directive={{ kind: 'host-capability', capability: 'ios-simulator', route: 'cindy_ios_simulator', name: 'Simulator', ghostId: 'one', raw: '' }} />,
    { wrapper: LocalReviewSession });
  expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.open' })).toBeNull();
  expect(reviewTarget).not.toHaveBeenCalled();
});

// A delayed successful save must ask MessageStream to anchor the same button as a manual toggle.
it('uses the review entrance as the scroll anchor only after the save resolves', async () => {
  let finishSave!: (value: { review: null }) => void;
  putMyReview.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
  const { container } = render(<GhostFulfillmentContext.Provider value={new Map([['message', {
    ghostIds: new Set(['_root__one']), pendingGhostIds: new Set(), running: false,
  }]])}>
    <GhostSummonCard directive={{ kind: 'semantic', ghostIds: ['_root__one'] }} messageClientId="message" />
  </GhostFulfillmentContext.Provider>, { wrapper: LocalReviewSession });
  const entrance = screen.getByRole('button', { name: 'settings.ghosts.reviews.open' });
  const anchor = vi.fn((event: Event) => event.target);
  container.addEventListener(CARD_EXPAND_TOGGLE_EVENT, anchor);
  fireEvent.click(entrance);
  await waitFor(() => expect((screen.getByRole('radio', { name: 'star 4' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('radio', { name: 'star 4' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.submit' }));
  expect(anchor).not.toHaveBeenCalled();
  expect(entrance.getAttribute('aria-expanded')).toBe('true');
  finishSave({ review: null });
  await waitFor(() => expect(entrance.getAttribute('aria-expanded')).toBe('false'));
  expect(anchor).toHaveBeenCalledOnce();
  expect(anchor.mock.results[0]?.value).toBe(entrance);
});

it('keeps the second plugin draft open when the first plugin save finishes', async () => {
  let finishSave!: (value: { review: null }) => void;
  putMyReview.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
  render(<GhostFulfillmentContext.Provider value={new Map([['message', {
    ghostIds: new Set(['_root__one', '_root__two']), pendingGhostIds: new Set(), running: false,
  }]])}>
    <GhostSummonCard directive={{ kind: 'semantic', ghostIds: ['_root__one'] }} messageClientId="message" />
  </GhostFulfillmentContext.Provider>, { wrapper: LocalReviewSession });
  const entrance = screen.getByRole('button', { name: 'settings.ghosts.reviews.open' });
  fireEvent.click(entrance);
  const firstStar = await screen.findByRole('radio', { name: 'star 4' }) as HTMLButtonElement;
  await waitFor(() => expect(firstStar.disabled).toBe(false));
  fireEvent.click(firstStar);
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.submit' }));
  expect(putMyReview).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'two' }));
  await screen.findByText('v2.0');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Draft for the second plugin' } });
  await act(async () => finishSave({ review: null }));
  expect(entrance.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByDisplayValue('Draft for the second plugin')).toBeTruthy();
});

it('refreshes the displayed installed version on in-place update while keeping the draft', async () => {
  const ui = () => <GhostFulfillmentContext.Provider value={new Map([['message', {
    ghostIds: new Set(['_root__one']), pendingGhostIds: new Set(), running: false,
  }]])}>
    <GhostSummonCard directive={{ kind: 'semantic', ghostIds: ['_root__one'] }} messageClientId="message" />
  </GhostFulfillmentContext.Provider>;
  const { rerender } = render(ui(), { wrapper: LocalReviewSession });

  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.open' }));
  await screen.findByText('v1.0');
  const fourStars = screen.getByRole('radio', { name: 'star 4' }) as HTMLButtonElement;
  await waitFor(() => expect(fourStars.disabled).toBe(false));
  fireEvent.click(fourStars);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsaved review draft' } });

  ghosts.list = ghosts.list.map(ghost => ghost.manifest.id === 'one'
    ? { ...ghost, manifest: { ...ghost.manifest, version: '1.1' } } : ghost);
  reviewTarget.mockImplementation(async ({ instanceId }) => ({
    pluginId: instanceId, serverRoot: 'https://plugins.invalid', ownerKey: 'owner',
    installedVersion: instanceId.includes('one') ? '1.1' : '2.0',
  }));
  rerender(ui());

  await screen.findByText('v1.1');
  expect(reviewTarget).toHaveBeenCalledTimes(2);
  expect(myReview).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('radio', { name: 'star 4' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByDisplayValue('Unsaved review draft')).toBeTruthy();
});
