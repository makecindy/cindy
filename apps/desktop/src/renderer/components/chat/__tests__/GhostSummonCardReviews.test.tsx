// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GhostFulfillmentContext, GhostSummonCard } from '../GhostSummonCard';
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
  </GhostFulfillmentContext.Provider>);
  expect(reviewTarget).not.toHaveBeenCalled();
  expect(myReview).not.toHaveBeenCalled();
  expect(screen.queryByRole('form')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.open' }));
  await waitFor(() => expect(myReview).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('chat.ghostSummon.semanticNote')).toBeNull();
  expect(screen.getByText('v1.0')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'star 4' }));
  expect(putMyReview).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'two' }));
  await waitFor(() => expect(myReview).toHaveBeenCalledTimes(2));
  expect(screen.getByText('v2.0')).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'star 4' }).getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.cancel' }));
  expect(putMyReview).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'settings.ghosts.reviews.open' }).querySelector('svg')?.getAttribute('fill')).toBe('none');
});

it('never offers plugin reviews for Host capabilities', () => {
  render(<GhostSummonCard directive={{ kind: 'host-capability', capability: 'ios-simulator', route: 'cindy_ios_simulator', name: 'Simulator', ghostId: 'one', raw: '' }} />);
  expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.open' })).toBeNull();
  expect(reviewTarget).not.toHaveBeenCalled();
});
