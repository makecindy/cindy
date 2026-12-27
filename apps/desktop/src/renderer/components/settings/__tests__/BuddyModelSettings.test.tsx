// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ensureBotProfilesLoaded, getBotProfiles } from '@/features/bots/botStore';
import { useBotUnreadSync } from '@/features/bots/useBotUnreadSync';
import type { BotModelRoute } from '../../../../shared/botModelChain';
import { BuddyModelSettings } from '../BuddyModelSettings';

const route = (model: string): BotModelRoute => ({ harness: 'pi', providerId: 'xd', model, effort: 'high', fastMode: false });

vi.mock('react-router-dom', () => ({ useNavigate: () => () => {} }));
vi.mock('@/features/bots/botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBots: () => [] }));
vi.mock('@/features/bots/companionCloudStore', () => ({ useCompanionCloud: () => ({ enabled: false, actors: [], demotedBotIds: [] }) }));
vi.mock('@/features/bots/botGroupStore', () => ({ startBotGroupSync: () => () => {} }));
vi.mock('@/features/bots/localBotSettingsTarget', async () => {
  const { updateBotProfile } = await import('@/features/bots/botStore');
  return { localBotSettingsTarget: {
    profile: { update: updateBotProfile },
    useModelDefaults: () => ({ modelChain: [route('default-model')] }),
    useHiddenVendors: () => [],
  } };
});
vi.mock('../BuddyModelPanel', () => ({
  BuddyModelPanel: ({ onSetBuddy }: { onSetBuddy(id: string, chain: BotModelRoute[] | null): void }) => (
    <>
      <button type="button" onClick={() => onSetBuddy('buddy-1', [route('picked-model')])}>pick</button>
      <button type="button" onClick={() => onSetBuddy('buddy-1', null)}>follow</button>
    </>
  ),
}));

const saved = { permissions: 'trusted', memory: true, modelChain: [route('old-model')], modelChainOverride: [route('old-model')] as BotModelRoute[] | null };
let host = { ...saved };
let profileChanged = () => {};
const row = () => ({
  id: 'buddy-1', name: 'Buddy', description: '', avatar: '', avatarColor: 'violet', enabled: true, status: 'active',
  currentVersion: 1, skills: [], sessions: [], createdAt: 1, capabilities: { harness: 'pi', ...host },
});
const list = vi.fn(async () => [row()]);
const update = vi.fn(async ({ capabilities }: { capabilities: Partial<typeof saved> }) => {
  host = { ...host, ...capabilities };
  return row();
});
const permissions = () => getBotProfiles()[0]?.capabilities.permissions;

function App() {
  useBotUnreadSync();
  return <BuddyModelSettings />;
}
async function openSettings() {
  render(<App />);
  await act(async () => { await ensureBotProfilesLoaded(); });
  expect(permissions()).toBe('trusted');
}

beforeEach(() => {
  host = { ...saved };
  list.mockClear();
  update.mockClear();
  vi.stubGlobal('electronAPI', {
    localDb: { bots: { list, update, getModelChainSettings: async () => ({ modelChain: [route('default-model')], isCustomized: false }) } },
    maker: { onBotProfileChanged: (listener: () => void) => { profileChanged = listener; return () => {}; } },
  });
  setDataOwnerGeneration('fixture-owner');
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

it.each([
  ['选择模型', 'pick', [route('picked-model')]],
  ['改回跟随默认', 'follow', null],
])('给伙伴换模型时保留当前权限：名册未刷新时%s', async (_label, button, modelChainOverride) => {
  await openSettings();
  host = { ...host, permissions: 'ask', memory: false };
  fireEvent.click(screen.getByRole('button', { name: button }));
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(update.mock.calls[0]![0].capabilities).not.toHaveProperty('permissions');
  expect(host).toMatchObject({ permissions: 'ask', memory: false, modelChainOverride });
  await waitFor(() => expect(permissions()).toBe('ask'));
});

it('给伙伴换模型时保留当前权限：权限变更通知合并为一次名册读取', async () => {
  vi.useFakeTimers();
  try {
    await openSettings();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const before = list.mock.calls.length;
    host = { ...host, permissions: 'ask' };
    profileChanged();
    profileChanged();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(permissions()).toBe('ask');
    expect(list).toHaveBeenCalledTimes(before + 1);
  } finally {
    vi.useRealTimers();
  }
});
