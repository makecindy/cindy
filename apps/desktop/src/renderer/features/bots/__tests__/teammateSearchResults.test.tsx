// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TeammateSearchResults, useTeammateSearchMatches } from '../TeammateSearchResults';
import { companionSnapshot } from '../../../../main/companion-cloud/homes';
import { writeHiddenRemoteBotKeys } from '../teammatesSectionPrefs';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const mocks = vi.hoisted(() => ({
  profiles: [] as unknown[],
  remoteBots: [] as unknown[],
  groups: [] as unknown[],
  navigate: vi.fn(),
  cloud: { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] } as import('../../../../shared/companionCloud').CompanionCloudSnapshot,
  verifiedCloud: null as import('../../../../shared/companionCloud').CompanionCloudSnapshot | null,
  devices: [] as Array<{ deviceId: string; controlEnabled: boolean; remoteControlEnabled: boolean; isSelf?: boolean }>,
  authoritativeDevices: true,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('../botStore', () => ({ useBotProfiles: () => mocks.profiles, hasLoadedBotProfiles: () => true }));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => mocks.remoteBots }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: (verifiedOnly?: boolean) => verifiedOnly ? mocks.verifiedCloud ?? mocks.cloud : mocks.cloud }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
  useDeviceLinkDeviceListAuthoritative: () => mocks.authoritativeDevices,
}));
vi.mock('../botGroupStore', () => ({ useBotGroupList: () => ({ groups: mocks.groups }) }));
vi.mock('../BotAvatar', () => ({ BotAvatar: () => <span data-testid="avatar" /> }));

function bot(id: string, name: string, extra: Record<string, unknown> = {}) {
  return { id, name, description: '', skills: [], status: 'active', sessions: [], createdAt: 1, ...extra };
}

beforeEach(() => {
  mocks.cloud = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] };
  mocks.devices = [];
  mocks.verifiedCloud = null;
  mocks.authoritativeDevices = true;
  mocks.profiles = [
    bot('steward', 'PR steward', { skills: ['web-research'] }),
    bot('hidden', 'Hidden release steward', { hiddenAt: 2 }),
    bot('stopped', 'Stopped release', { status: 'archived' }),
    bot('writer', 'Writer', { description: '写周报' }),
  ];
  mocks.remoteBots = [
    { id: 'cloud', deviceId: 'mac-mini', deviceName: 'Mac mini', name: 'Cloud helper', description: '', activityAt: 1 },
  ];
  mocks.groups = [
    { id: 'trip', name: '周末出游', members: [{ botId: 'mimi', name: '咪咪', avatar: '', avatarColor: '' }] },
  ];
});
afterEach(() => {
  cleanup();
  mocks.navigate.mockReset();
});

const names = (query: string) =>
  renderHook(() => useTeammateSearchMatches(query, null)).result.current.map((match) => match.name);

describe('teammates in the sidebar-wide search', () => {
  it.each(['visible', 'hidden', 'removed'])('finds legacy Cindy by its collapsed folder when the peer is %s', peerState => {
    const owner = 'cindy-search-owner';
    const key = 'sidebar.teammateOrganization.v1.owner.' + owner;
    setDataOwnerGeneration(owner);
    localStorage.setItem(key, JSON.stringify({
      folders: [{ id: 'work', name: 'Projects', parentId: null, collapsed: true },
        { id: 'docs', name: 'Documents', parentId: 'work', collapsed: true }],
      membership: { '["cindy"]': 'docs' }, pins: [], legacyUnpinned: [],
      ...(peerState === 'removed' ? { aggregateCindyMemberKeys: ['[null,"cindy-default"]', '["peer","cindy-default"]'] } : {}),
    }));
    mocks.profiles = [bot('cindy-default', 'Cindy')];
    mocks.remoteBots = peerState === 'removed' ? [] : [{ id: 'cindy-default', deviceId: 'peer', deviceName: 'Peer', name: 'Cindy' }];
    if (peerState === 'hidden') writeHiddenRemoteBotKeys(owner, ['peer:cindy-default']);
    try {
      const view = renderHook(({ query }) => useTeammateSearchMatches(query, null), { initialProps: { query: 'Documents' } });
      expect.soft(view.result.current.map(match => match.route)).toEqual(peerState === 'visible'
        ? ['/bots/cindy-default', '/bots/remote/peer/cindy-default'] : ['/bots/cindy-default']);
      view.rerender({ query: 'Cindy' });
      expect(view.result.current.map(match => match.detail)).toEqual(peerState === 'removed' ? ['Projects / Documents'] : [
        'bots.devicePicker.local · Projects / Documents', peerState === 'hidden' ? 'Peer' : 'Peer · Projects / Documents',
      ]);
    } finally {
      localStorage.removeItem(key);
      writeHiddenRemoteBotKeys(owner, []);
      setDataOwnerGeneration(null);
    }
  });

  it.each([false, true])('refreshes inherited folder matches with the search still open (starts hidden: %s)', initiallyHidden => {
    const owner = 'cindy-visibility-search';
    const otherOwner = 'cindy-visibility-other';
    const organization = JSON.stringify({
      folders: [{ id: 'docs', name: 'Documents', parentId: null, collapsed: true }],
      membership: { '[null,"cindy-default"]': 'docs' }, pins: [], legacyUnpinned: [],
    });
    const organizationKey = (id: string) => 'sidebar.teammateOrganization.v1.owner.' + id;
    const visibilityKey = (id: string) => 'sidebar.hiddenRemoteBots.v1.owner.' + id;
    const setVisibilityInAnotherWindow = (id: string, hidden: boolean) => {
      const key = visibilityKey(id);
      const newValue = JSON.stringify(hidden ? ['peer:cindy-default'] : []);
      act(() => {
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
      });
    };
    setDataOwnerGeneration(owner);
    localStorage.setItem(organizationKey(owner), organization);
    setVisibilityInAnotherWindow(owner, initiallyHidden);
    mocks.profiles = [bot('cindy-default', 'Cindy')];
    mocks.remoteBots = [{ id: 'cindy-default', deviceId: 'peer', deviceName: 'Peer', name: 'Cindy' }];
    const view = renderHook(() => useTeammateSearchMatches('Documents', null));
    const checkRoutes = (hidden: boolean) => expect.soft(view.result.current.map(match => match.route)).toEqual(hidden
      ? ['/bots/cindy-default'] : ['/bots/cindy-default', '/bots/remote/peer/cindy-default']);
    try {
      checkRoutes(initiallyHidden);
      setVisibilityInAnotherWindow(otherOwner, !initiallyHidden);
      checkRoutes(initiallyHidden);
      setVisibilityInAnotherWindow(owner, !initiallyHidden);
      checkRoutes(!initiallyHidden);
      setVisibilityInAnotherWindow(owner, initiallyHidden);
      checkRoutes(initiallyHidden);
      localStorage.setItem(organizationKey(otherOwner), organization);
      act(() => setDataOwnerGeneration(otherOwner));
      checkRoutes(!initiallyHidden);
      setVisibilityInAnotherWindow(owner, initiallyHidden);
      checkRoutes(!initiallyHidden);
    } finally {
      view.unmount();
      for (const id of [owner, otherOwner]) {
        localStorage.removeItem(organizationKey(id));
        localStorage.removeItem(visibilityKey(id));
      }
      setDataOwnerGeneration(null);
    }
  });

  it.each(['local-only', 'offline restart', 'capability loss', 'remote capability loss', 'remote offline restart', 'remote directory expiry'])('finds the verified Cindy and the legacy Cindy in their own folders (%s)', mode => {
    const owner = 'cindy-search-owner';
    const key = 'sidebar.teammateOrganization.v1.owner.' + owner;
    const remoteHome = mode.startsWith('remote ');
    setDataOwnerGeneration(owner);
    localStorage.setItem(key, JSON.stringify({
      folders: [{ id: 'work', name: 'Projects', parentId: null, collapsed: true },
        { id: 'docs', name: 'Documents', parentId: 'work', collapsed: true },
        { id: 'home', name: 'Personal', parentId: null, collapsed: true }],
      membership: { '["cloud","actor-cindy",null]': 'docs', [remoteHome ? '[null,"cindy-default"]' : '["peer","cindy-default"]']: 'home' }, pins: [], legacyUnpinned: [],
    }));
    mocks.profiles = [remoteHome ? bot('cindy-default', 'Local Legacy Cindy') : bot('cloud-cindy', 'Local Cloud Cindy', { templateId: 'cindy' })];
    mocks.remoteBots = [remoteHome
      ? { id: 'cloud-cindy', deviceId: 'peer', deviceName: 'Peer', name: 'Peer Cloud Cindy', templateId: 'cindy' }
      : { id: 'cindy-default', deviceId: 'peer', deviceName: 'Peer', name: 'Peer Legacy Cindy' }];
    mocks.devices = [{ deviceId: 'peer', controlEnabled: true, remoteControlEnabled: true }];
    const actor = { id: 'actor-cindy', kind: 'bot', externalId: 'cloud-cindy', name: 'Cloud Cindy', homeDeviceId: remoteHome ? 'peer' : 'desk' };
    const input = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human' };
    const enabled = companionSnapshot({ ...input, actors: [actor] });
    mocks.cloud = enabled;
    try {
      const renderSearch = () => renderHook(({ query }) => useTeammateSearchMatches(query, null), { initialProps: { query: 'Documents' } });
      let view = renderSearch();
      const checkLocal = () => expect.soft(view.result.current.map(match => [match.route, match.detail])).toEqual([
        remoteHome ? ['/bots/remote/peer/cloud-cindy', 'Peer · Projects / Documents'] : ['/bots/cloud-cindy', 'Projects / Documents'],
      ]);
      checkLocal();
      mocks.cloud = mode === 'capability loss' || remoteHome
        ? companionSnapshot({ ...input, enabled: false, actors: [] })
        : companionSnapshot({ ...input, actors: [{ ...actor, disabled: true }], localOnly: [{ botId: 'cloud-cindy' }] });
      view.rerender({ query: 'Documents' });
      checkLocal();
      if (mode === 'offline restart') {
        view.unmount();
        mocks.cloud = companionSnapshot({ enabled: false, selfDeviceId: null, humanActorId: null, actors: [] });
        view = renderSearch();
        checkLocal();
      }
      if (mode === 'remote offline restart') {
        view.unmount();
        mocks.verifiedCloud = companionSnapshot({ enabled: false, selfDeviceId: null, humanActorId: null, actors: [] });
        mocks.devices = [];
        mocks.authoritativeDevices = false;
        view = renderSearch();
        checkLocal();
      }
      if (mode === 'remote directory expiry') {
        const beforeExpiry = localStorage.getItem(key);
        mocks.devices = [];
        mocks.authoritativeDevices = false;
        view.rerender({ query: 'Documents' });
        checkLocal();
        expect(localStorage.getItem(key)).toBe(beforeExpiry);
      }
      view.rerender({ query: 'Personal' });
      expect.soft(view.result.current.map(match => [match.route, match.detail])).toEqual([
        remoteHome ? ['/bots/cindy-default', 'Personal'] : ['/bots/remote/peer/cindy-default', 'Peer · Personal'],
      ]);
      mocks.cloud = enabled;
      mocks.verifiedCloud = null;
      view.rerender({ query: 'Documents' });
      checkLocal();
    } finally {
      localStorage.removeItem(key);
      setDataOwnerGeneration(null);
    }
  });

  it('finds the cached same-home recovery row by its verified folder path', () => {
    const owner = 'recovery-search-owner';
    const key = 'sidebar.teammateOrganization.v1.owner.' + owner;
    const canonical = '["cloud","actor-writer",null]';
    const offline = mocks.cloud;
    setDataOwnerGeneration(owner);
    localStorage.setItem(key, JSON.stringify({
      folders: [{ id: 'work', name: 'Projects', parentId: null, collapsed: true }],
      membership: { [canonical]: 'work' }, pins: [], legacyUnpinned: [],
      verifiedAliases: { '[null,"writer"]': canonical, '["desk","writer"]': canonical },
    }));
    mocks.profiles = [bot('writer', 'Writer')];
    mocks.remoteBots = [];
    mocks.devices = [{ deviceId: 'desk', isSelf: true, controlEnabled: true, remoteControlEnabled: true }];
    mocks.cloud = { ...offline, enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['writer'], actors: [
      { id: 'actor-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'desk' },
    ] };
    mocks.verifiedCloud = offline;
    try {
      const view = renderHook(() => useTeammateSearchMatches('Projects', null));
      expect.soft(view.result.current.map(match => match.route)).toEqual(['/bots/remote/desk/writer']);
      mocks.cloud = { ...mocks.cloud, demotedBotIds: [] };
      mocks.verifiedCloud = null;
      view.rerender();
      expect(view.result.current.map(match => match.route)).toEqual(['/bots/writer']);
    } finally {
      localStorage.removeItem(key);
      setDataOwnerGeneration(null);
    }
  });

  it('finds a same-home shadow once and returns to its local route after recovery', () => {
    mocks.profiles = [bot('writer', 'Writer')];
    mocks.remoteBots = [];
    mocks.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['writer'], actors: [
      { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'desk' }] };
    const view = renderHook(() => useTeammateSearchMatches('writer', null));
    expect(view.result.current.map(match => match.route)).toEqual(['/bots/remote/desk/writer']);
    mocks.cloud = { ...mocks.cloud, demotedBotIds: [] };
    view.rerender();
    expect(view.result.current.map(match => match.route)).toEqual(['/bots/writer']);
  });
  it('excludes teammates and group chats while search is locked to a dialogue group', () => {
    mocks.profiles = [bot('local', 'Needle local')];
    mocks.remoteBots = [{ id: 'remote', deviceId: 'mac', deviceName: 'Mac', name: 'Needle remote', description: '' }];
    mocks.groups = [{ id: 'group', name: 'Needle group', members: [] }];
    function Results({ groupName }: { groupName: string | null }) {
      const matches = useTeammateSearchMatches('needle', groupName);
      return <TeammateSearchResults matches={matches} />;
    }
    const view = render(<Results groupName="Chat" />);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    view.rerender(<Results groupName={null} />);
    expect(screen.getAllByRole('button')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: /Needle remote/ }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/mac/remote');
    view.rerender(<Results groupName="Chat" />);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('matches nothing for an empty query', () => {
    expect(names('  ')).toEqual([]);
  });

  it('matches names, descriptions and skills, keeps hidden teammates and leaves stopped ones out', () => {
    expect(names('release')).toEqual(['Hidden release steward']);
    expect(names('WEB-RESEARCH')).toEqual(['PR steward']);
    expect(names('周报')).toEqual(['Writer']);
  });

  it('finds archived group chats, which the teammates section no longer lists, and marks them', () => {
    mocks.groups = [
      { id: 'trip', name: '周末出游', members: [] },
      { id: 'saved', name: '已完成的旅行', archived: true, members: [{ botId: 'lead', name: 'Trip Planner', avatar: '', avatarColor: '' }] },
    ];
    expect(names('旅行')).toEqual(['已完成的旅行']);
    expect(names('  PLANNER  ')).toEqual(['已完成的旅行']);
    const matches = renderHook(() => useTeammateSearchMatches('旅行', null)).result.current;
    render(<TeammateSearchResults matches={matches} />);
    expect(screen.getByText('bots.archived')).toBeTruthy();
    fireEvent.click(screen.getByText('已完成的旅行'));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/saved');
  });

  it('leaves out local copies handed to another computer, like the teammates section', () => {
    mocks.cloud = { ...mocks.cloud, demotedBotIds: ['writer'] };
    expect(names('周报')).toEqual([]);
  });

  it('finds dissolved history by group or member name and opens its read-only chat route', () => {
    mocks.groups = [{ id: 'dissolved', name: '周末出游', archived: true,
      dissolvedAt: '2026-10-15T12:00:00Z', members: [{ botId: 'lead', name: 'Trip Planner' }] }];
    expect(names('planner')).toEqual(['周末出游']);
    const matches = renderHook(() => useTeammateSearchMatches('出游', null)).result.current;
    render(<TeammateSearchResults matches={matches} />);
    fireEvent.click(screen.getByRole('button', { name: /周末出游/ }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/dissolved');
    expect(screen.queryByRole('menuitem')).toBeNull();
  });

  it('finds remote teammates by their computer and group chats by member names', () => {
    expect(names('mac mini')).toEqual(['Cloud helper']);
    expect(names('出游')).toEqual(['周末出游']);
    expect(names('咪咪')).toEqual(['周末出游']);
  });

  it('opens the chosen chat and lets the popover close itself', () => {
    const onSelected = vi.fn();
    const { result } = renderHook(() => useTeammateSearchMatches('e', null));
    render(<TeammateSearchResults matches={result.current} onSelected={onSelected} />);

    fireEvent.click(screen.getByRole('button', { name: /Cloud helper/ }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/bots/remote/mac-mini/cloud');
    fireEvent.click(screen.getByRole('button', { name: /Writer/ }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/bots/writer');
    expect(onSelected).toHaveBeenCalledTimes(2);
  });

  it('labels group chats apart from teammates', () => {
    const { result } = renderHook(() => useTeammateSearchMatches('出游', null));
    render(<TeammateSearchResults matches={result.current} />);
    fireEvent.click(screen.getByRole('button', { name: /周末出游/ }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/bots/groups/trip');
    expect(screen.getByText('bots.groupChat.sidebar.title')).toBeTruthy();
  });

  it('opens matched teammates and groups in a new window on primary-mod click and middle click', () => {
    const openSessionInNewWindow = vi.fn(async () => undefined);
    const prevApi = window.electronAPI;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'win32',
      maker: { openSessionInNewWindow },
    };
    try {
      const onSelected = vi.fn();
      const { result } = renderHook(() => useTeammateSearchMatches('e', null));
      render(<TeammateSearchResults matches={result.current} onSelected={onSelected} />);

      fireEvent.click(screen.getByRole('button', { name: /Writer/ }), { ctrlKey: true });
      fireEvent(screen.getByRole('button', { name: /Cloud helper/ }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
      expect(openSessionInNewWindow).toHaveBeenNthCalledWith(1, '/bots/writer', undefined, undefined);
      expect(openSessionInNewWindow).toHaveBeenNthCalledWith(2, '/bots/remote/mac-mini/cloud', undefined, undefined);
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(onSelected).toHaveBeenCalledTimes(2);
    } finally {
      (window as unknown as { electronAPI: unknown }).electronAPI = prevApi;
    }
  });

  it('still finds locally hidden remote companions by name, description, and device name', () => {
    localStorage.clear();
    mocks.remoteBots = [
      { id: 'cloud', deviceId: 'mac-mini', deviceName: 'Office Studio', name: 'Cloud helper', description: 'Nightly build monitor', activityAt: 1 },
    ];
    writeHiddenRemoteBotKeys('fixture-owner', ['mac-mini:cloud']);
    expect(names('cloud helper')).toEqual(['Cloud helper']);
    expect(names('nightly build')).toEqual(['Cloud helper']);
    expect(names('office studio')).toEqual(['Cloud helper']);
    const matches = renderHook(() => useTeammateSearchMatches('office studio', null)).result.current;
    render(<TeammateSearchResults matches={matches} />);
    fireEvent.click(screen.getByRole('button', { name: /Cloud helper/ }));
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/mac-mini/cloud');
    localStorage.clear();
  });
});
