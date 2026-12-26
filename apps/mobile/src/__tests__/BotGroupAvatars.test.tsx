// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => {
  vi.stubGlobal('require', (path: string) => { if (path.endsWith('.png')) return 1; throw new Error('Unexpected native asset'); });
  return { cacheAvatar: vi.fn(), setAvatarOwner: vi.fn(), remoteMedia: vi.fn<(media: unknown, deps: unknown, options: unknown) => Promise<{ url: string; previewable: boolean; mimeType: string }>>(async () => { throw new Error('Computer media only'); }), invoke: vi.fn(), avatars: new Map<string, string>(), store: false, saved: vi.fn(), failImage: null as null | (() => void),
    auth: { user: { id: 'owner' }, accountGeneration: 1, apiFetch: vi.fn() } };
});
vi.mock('../../modules/cindy-notification-state', () => ({ default: { cacheAvatar: h.cacheAvatar, setAvatarOwner: h.setAvatarOwner } }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return { View: ({ children, style }: any) => createElement('div', { style: Object.assign({}, ...[style].flat(Infinity).filter(Boolean)) }, children),
    Image: ({ source, onError }: any) => { h.failImage = onError; return createElement('img', { src: source.uri, onError, 'data-asset': typeof source === 'string' ? source : undefined }); },
    StyleSheet: { create: (value: any) => value } };
});
vi.mock('@/components/AppText', async () => {
  const { createElement } = await import('react');
  return { Text: ({ children }: any) => createElement('span', null, children) };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: h.invoke }) }));
vi.mock('@/device-link/mobileMakerTransport', () => ({ createMobileMakerTransport: () => ({ fetchRemoteMedia: vi.fn() }) }));
vi.mock('@/session/remoteMedia', () => ({ resolveMobileRemoteMedia: h.remoteMedia }));
vi.mock('@/config/env', () => ({ DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid', getActiveMobileSessionRealm: () => 'global' }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: (factory: any) => factory({}) }));
vi.mock('lucide-react-native', () => ({ Users: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/session/messageMarkdown', () => ({ parseMobileMarkdownInlines: () => [] }));
vi.mock('@/session/sessionList', () => ({ formatRemoteSessionSidebarTime: () => '' }));
vi.mock('@/session/CompanionListRow', () => ({ CompanionListRow: ({ avatar }: any) => avatar }));
vi.mock('@/session/CompanionPresenceRing', () => ({ CompanionPresenceRing: () => null }));
vi.mock('@/device-link/remoteResourceCache', () => ({ cachedBotItem: () => null, readRemoteResourceSnapshot: async () => ({}),
  remoteResourceCacheRevision: () => 0, subscribeRemoteResourceCache: () => () => {}, isRemoteResourceUnread: () => false }));
vi.mock('@/device-link/peerFileCache', () => ({ createPeerFileCache: async (owner: string) => ({
  lookupAvatar: async (id: string) => { const uri = h.avatars.get(owner + id); return uri ? { uri } : null; },
  storeAvatar: async (id: string, _uri: string, _mime: string, active: () => boolean) => { if (!h.store || !active()) return false; h.avatars.set(owner + id, 'file:///cached-avatar.png'); h.saved(); return true; },
}) }));
import { chatGroupView, chatRoomRow, type ChatSnapshot } from '@/chat/chatServerClient';
import { BotGroupAvatar, BotGroupDuoAvatar, useBotGroupIdentities } from '@/session/BotGroupAvatars';
import { ChatInviteAvatar } from '@/chat/ChatInviteAvatar';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { RemoteCompanionAvatar, clearRemoteCompanionAvatarMemoryCache } from '@/components/RemoteCompanionAvatar';
import { BotGroupListRow } from '@/session/BotGroupList';
import { parseBotGroupChatData } from '@/session/botGroupRemote';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
beforeEach(() => { h.cacheAvatar.mockClear(); h.setAvatarOwner.mockClear(); clearRemoteCompanionAvatarMemoryCache(); h.avatars.clear(); h.store = false; h.auth.user.id = 'owner'; h.auth.accountGeneration = 1; h.remoteMedia.mockClear(); h.invoke.mockClear(); });
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.unstubAllGlobals(); });

it('shares only stored managed portraits with notifications, including offline restores, and revokes on account changes', async () => {
  const host = document.createElement('div');
  root = createRoot(host);
  const owner = 'ddee530c8beccfc9cb9c2af16b2c86b2ad9e9d3c99c7e622f26d823cffb31ca6';
  const key = '7c3bf7e4583ec8c947f25845269f2b4d';
  const value = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const render = (url: string, online: boolean) => act(async () => root!.render(createElement(RemoteCompanionAvatar, {
    avatar: { kind: 'media', value: url, fallbackText: 'A' }, deviceId: 'host', name: 'Avatar', online,
  })));
  h.store = true;
  h.remoteMedia.mockResolvedValue({ url: 'data:image/png;base64,fixture', previewable: true, mimeType: 'image/png' });
  setMobileAuthOwner('owner');
  try {
    expect(h.setAvatarOwner).toHaveBeenLastCalledWith(owner);
    await render(value, true);
    expect(h.cacheAvatar).toHaveBeenCalledWith(owner, key, 'file:///cached-avatar.png');
    clearRemoteCompanionAvatarMemoryCache();
    await render(value, false);
    expect(h.remoteMedia).toHaveBeenCalledTimes(1);
    expect(h.cacheAvatar).toHaveBeenCalledTimes(2);
    await render('https://example.invalid/portrait.png', true);
    expect(h.cacheAvatar).toHaveBeenCalledTimes(2);
    await render(value.replace('aaa', 'bbb'), true);
    expect(h.cacheAvatar.mock.lastCall?.[1]).not.toBe(key);
    expect(h.cacheAvatar).toHaveBeenCalledTimes(3);
    setMobileAuthOwner('other');
    expect(h.setAvatarOwner.mock.lastCall?.[0]).not.toBe(owner);
    await render(value, false);
    expect(h.cacheAvatar).toHaveBeenCalledTimes(3);
  } finally {
    setMobileAuthOwner(null);
  }
  expect(h.setAvatarOwner).toHaveBeenLastCalledWith('');
});

it('replenishes an evicted notification portrait from memory once for simultaneous offline remounts', async () => {
  const host = document.createElement('div');
  const avatar = { kind: 'media' as const, value: `cindy-media://blobs/${'d'.repeat(64)}.png`, fallbackText: 'A' };
  const row = (online: boolean) => createElement(RemoteCompanionAvatar, { avatar, deviceId: 'host', name: 'Mika', online });
  h.store = true;
  h.remoteMedia.mockResolvedValueOnce({ url: 'data:image/png;base64,fixture', previewable: true, mimeType: 'image/png' });
  setMobileAuthOwner('owner');
  try {
    root = createRoot(host);
    await act(async () => root!.render(row(true)));
    expect(h.cacheAvatar).toHaveBeenCalledTimes(1);
    act(() => root!.unmount());
    h.avatars.clear();
    root = createRoot(host);
    await act(async () => root!.render(createElement(Fragment, null, row(false), row(false))));
    expect(host.querySelectorAll('img')).toHaveLength(2);
    expect(h.cacheAvatar).toHaveBeenCalledTimes(2);
    expect(h.cacheAvatar.mock.calls[1]).toEqual(h.cacheAvatar.mock.calls[0]);
    expect(h.remoteMedia).toHaveBeenCalledTimes(1);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('keeps account changes and local rendering independent of the optional notification bridge', async () => {
  const host = document.createElement('div');
  root = createRoot(host);
  h.store = true;
  h.remoteMedia.mockResolvedValueOnce({ url: 'data:image/png;base64,fixture', previewable: true, mimeType: 'image/png' });
  h.setAvatarOwner.mockImplementationOnce(() => { throw Error('Unavailable'); });
  h.cacheAvatar.mockImplementationOnce(() => { throw Error('Unavailable'); });
  try {
    setMobileAuthOwner('owner');
    await act(async () => root!.render(createElement(RemoteCompanionAvatar, {
      avatar: { kind: 'media', value: `cindy-media://blobs/${'b'.repeat(64)}.jpg`, fallbackText: 'A' },
      deviceId: 'host', name: 'Avatar', online: true,
    })));
    expect(host.querySelector('img')?.getAttribute('src')).toBe('file:///cached-avatar.png');
  } finally {
    setMobileAuthOwner(null);
  }
});

it.each(['image', 'emoji'])('loads a projected %s HTTPS companion avatar without contacting its offline Host', async (kind) => {
  const host = document.createElement('div'); root = createRoot(host);
  const render = (value: string) => act(async () => root!.render(createElement(RemoteCompanionAvatar, {
    avatar: { kind, value, fallbackText: 'S' }, deviceId: 'host', name: 'Sora', online: false,
  })));
  const url = 'https://avatars.example.invalid/companion.png';
  await render(url);
  expect(host.querySelector('img')?.getAttribute('src')).toBe(url);
  expect(h.remoteMedia).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  act(() => h.failImage!());
  expect(host.querySelector('img')).toBeNull(); expect(host.textContent).toBe('S');
  await render('https://avatars.example.invalid/replaced.png');
  expect(host.querySelector('img')?.getAttribute('src')).toBe('https://avatars.example.invalid/replaced.png');
});

it.each(['row', 'strip', 'header'] as const)('shows the group picture instead of the member collage in the %s mark', async (variant) => {
  const host = document.createElement('div'); root = createRoot(host);
  const members = [0, 1, 2].map((index) => ({ botId: String(index), name: `Member ${index}`, avatarUrl: `https://avatars.example.invalid/${index}.png` }));
  const url = 'https://avatars.example.invalid/group.png';
  await act(async () => root!.render(createElement(BotGroupDuoAvatar, { deviceId: '', members, online: true, variant, picture: { name: 'Crew', url } })));
  expect(Array.from(host.querySelectorAll('img'), (img) => img.getAttribute('src'))).toEqual([url]);
  await act(async () => root!.render(createElement(BotGroupDuoAvatar, { deviceId: '', members, online: true, variant, picture: { name: 'Crew', url: null } })));
  expect(host.querySelectorAll('img')).toHaveLength(3);
});

it.each(['row', 'header'] as const)('keeps the first members in front inside the %s mark as membership changes', async (variant) => {
  const host = document.createElement('div'); root = createRoot(host);
  const members = Array.from({ length: 6 }, (_, index) => ({ botId: String(index), name: `Member ${index}`, avatarUrl: `https://avatars.example.invalid/${index}.png` }));
  for (const count of [2, 3, 4, 5, 6, 1, 0]) {
    await act(async () => root!.render(createElement(BotGroupDuoAvatar, { deviceId: '', members: members.slice(0, count), online: true, variant })));
    const images = Array.from(host.querySelectorAll('img'));
    expect(images.map((img) => img.getAttribute('src'))).toEqual(members.slice(0, Math.min(count, 5)).reverse().map((member) => member.avatarUrl));
    if (count < 2) continue;
    const frame = host.firstElementChild as HTMLElement;
    const box = parseFloat(frame.style.width);
    const layers = images.map((img) => img.parentElement!);
    expect(layers.every((layer) => layer.parentElement === frame && layer.style.position === 'absolute' && !layer.style.zIndex)).toBe(true);
    if (count === 2) continue;
    const centers = layers.map((layer) => {
      const size = parseFloat(layer.style.width);
      const left = parseFloat(layer.style.left), top = parseFloat(layer.style.top);
      expect(left).toBeGreaterThanOrEqual(0); expect(top).toBeGreaterThanOrEqual(0);
      expect(left + size).toBeLessThanOrEqual(box + 0.001); expect(top + size).toBeLessThanOrEqual(box + 0.001);
      return { x: left + size / 2 - box / 2, y: top + size / 2 - box / 2, size };
    });
    const distances = centers.map((point, index) => {
      const next = centers[(index + 1) % centers.length];
      expect(Math.hypot(point.x, point.y)).toBeCloseTo(Math.hypot(centers[0].x, centers[0].y));
      const distance = Math.hypot(next.x - point.x, next.y - point.y);
      expect(distance).toBeLessThan(point.size);
      return distance;
    });
    distances.forEach((distance) => expect(distance).toBeCloseTo(distances[0]));
  }
});

it('renders a server member public avatar without computer resolution and recovers after a changed image', async () => {
  const snapshot: ChatSnapshot = { room: { id: 'group', name: 'Discussion', kind: 'group', archived: false, revision: 1,
    created_at: '', updated_at: '', response_mode: 'all', speaking_mode: 'auto' }, cursor: '1', messages: [], members: [
    { id: 'bot', kind: 'bot', name: 'Teammate', state: 'joined', ownerActorId: 'owner', ownerName: '', avatar: 'https://avatars.example.invalid/bot.png', role: 'member' },
  ] };
  const Probe = () => {
    const identityFor = useBotGroupIdentities('');
    const member = chatGroupView({ snapshot, messages: [], before: null }, 'owner').members[0];
    return createElement(BotGroupAvatar, { deviceId: '', identity: identityFor(member.botId, member.name, member), size: 28, online: true });
  };
  const host = document.createElement('div'); root = createRoot(host);
  await act(async () => root!.render(createElement(Probe)));
  expect(host.querySelector('img')?.getAttribute('src')).toBe(snapshot.members[0].avatar);
  expect(h.remoteMedia).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  act(() => h.failImage!());
  expect(host.querySelector('img')).toBeNull(); expect(host.textContent).toBe('T');
  snapshot.members[0].avatar = 'https://avatars.example.invalid/replaced.png';
  await act(async () => root!.render(createElement(Probe)));
  expect(host.querySelector('img')?.getAttribute('src')).toBe(snapshot.members[0].avatar);
});

it('renders the computer group avatar and its reset to the account avatar', async () => {
  let avatarUrl: string | null = 'https://avatars.example.invalid/group.png';
  const Probe = () => {
    const identityFor = useBotGroupIdentities('mac');
    const member = parseBotGroupChatData({ id: 'group', name: 'Group', messages: [], members: [
      { botId: 'person', name: 'Person', avatar: avatarUrl ? '' : '🙂', avatarUrl, status: 'active' },
    ] })!.members[0];
    return createElement(BotGroupAvatar, { deviceId: 'mac', identity: identityFor(member.botId, member.name, member), size: 28, online: true });
  };
  const host = document.createElement('div'); root = createRoot(host);
  for (const next of [avatarUrl, 'https://avatars.example.invalid/account.png', null]) {
    avatarUrl = next;
    await act(async () => root!.render(createElement(Probe)));
    if (next) expect(host.querySelector('img')?.getAttribute('src')).toBe(next);
    else { expect(host.querySelector('img')).toBeNull(); expect(host.textContent).toBe('🙂'); }
  }
  expect(h.remoteMedia).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it('keeps computer local media avatars on the existing resolver', async () => {
  h.remoteMedia.mockResolvedValueOnce({ url: 'https://media.example.invalid/thumbnail.png', previewable: true, mimeType: 'image/png' });
  const host = document.createElement('div'); root = createRoot(host);
  await act(async () => root!.render(createElement(BotGroupAvatar, {
    deviceId: 'mac', identity: { botId: 'bot', name: 'Teammate', avatar: { kind: 'media', value: 'cindy-media://avatar/a.png', fallbackText: 'T' } }, size: 28, online: true,
  })));
  expect(h.remoteMedia).toHaveBeenCalledExactlyOnceWith({ kind: 'image', url: 'cindy-media://avatar/a.png' }, expect.anything(), { thumbnail: true });
  expect(host.querySelector('img')?.getAttribute('src')).toBe('https://media.example.invalid/thumbnail.png');
});

it('can display the same avatar again after a decode failure and reconnect', async () => {
  const url = 'https://media.example.invalid/reconnected.png';
  h.remoteMedia.mockResolvedValue({ url, previewable: true, mimeType: 'image/png' });
  const host = document.createElement('div'); root = createRoot(host);
  const render = (online: boolean) => act(async () => root!.render(createElement(BotGroupAvatar, {
    deviceId: 'mac', identity: { botId: 'bot', name: 'Teammate', avatar: { kind: 'media', value: 'cindy-media://avatar/reconnect.png', fallbackText: 'T' } }, size: 28, online,
  })));
  await render(true);
  expect(host.querySelector('img')?.getAttribute('src')).toBe(url);
  await act(async () => h.failImage?.());
  expect(host.querySelector('img')).toBeNull();
  await render(false);
  await render(true);
  expect(host.querySelector('img')?.getAttribute('src')).toBe(url);
  expect(h.remoteMedia).toHaveBeenCalledTimes(2);
});

it.each(['https://avatars.example.invalid/bot.png', 'cindy://avatar/preset/cindy', '🦊'])('preserves %s in the actual direct group roster avatar', async (avatar) => {
  const snapshot: ChatSnapshot = { room: { id: 'group', name: 'Discussion', kind: 'group', archived: false, revision: 1,
    created_at: '', updated_at: '', response_mode: 'all', speaking_mode: 'auto' }, cursor: '1', messages: [], members: [
    { id: 'bot', kind: 'bot', name: 'Teammate', state: 'joined', ownerActorId: 'owner', ownerName: '', avatar, role: 'member' },
    { id: 'left', kind: 'bot', name: 'Former', state: 'left', ownerActorId: 'owner', ownerName: '', avatar: 'https://avatars.example.invalid/left.png', role: 'member' },
  ] };
  const host = document.createElement('div'); root = createRoot(host);
  await act(async () => root!.render(createElement(BotGroupListRow, {
    row: chatRoomRow(snapshot.room, snapshot, 'owner'), online: true, onPress: () => {},
  })));
  if (avatar.startsWith('https:')) expect(host.querySelector('img')?.getAttribute('src')).toBe(avatar);
  else if (avatar.startsWith('cindy:')) expect(host.querySelector('img')?.getAttribute('data-asset')).toMatch(/[\\/]bot-presets[\\/]cindy\.webp$/);
  else { expect(host.querySelector('img')).toBeNull(); expect(host.textContent).toBe(avatar); }
  expect(h.remoteMedia).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
  expect(host.querySelectorAll('img').length).toBe(avatar === '🦊' ? 0 : 1);
});

it.each(['media', 'public', 'projected'] as const)('restores a %s avatar before checking presence and isolates accounts', async (kind) => {
  h.store = true;
  h.remoteMedia.mockResolvedValue({ url: 'data:image/png;base64,fixture', previewable: true, mimeType: 'image/png' });
  const host = document.createElement('div'); root = createRoot(host);
  const identity = { botId: 'bot', name: 'Teammate', ...(kind === 'public' ? { avatarUrl: 'https://avatars.example.invalid/saved.png' }
    : kind === 'projected' ? { avatar: { kind: 'image', value: 'https://avatars.example.invalid/saved.png', fallbackText: 'T' } }
    : { avatar: { kind: 'media', value: 'cindy-media://blobs/saved.png', fallbackText: 'T' } }) };
  await act(async () => root!.render(createElement(BotGroupAvatar, { deviceId: 'mac', identity, size: 28, online: true })));
  expect(host.querySelector('img')?.getAttribute('src')).toBe('file:///cached-avatar.png');
  act(() => root!.unmount()); root = createRoot(host); h.remoteMedia.mockClear();
  await act(async () => root!.render(createElement(BotGroupAvatar, { deviceId: 'mac', identity, size: 28, online: false })));
  expect(host.querySelector('img')?.getAttribute('src')).toBe('file:///cached-avatar.png');
  expect(h.remoteMedia).not.toHaveBeenCalled();
  h.store = false; h.auth.user.id = 'other'; h.auth.accountGeneration++;
  await act(async () => root!.render(createElement(BotGroupAvatar, { deviceId: 'mac', identity, size: 28, online: false })));
  expect(host.querySelector('img')?.getAttribute('src')).not.toBe('file:///cached-avatar.png');
});

it.each(['computer', 'public'] as const)('shares %s avatar recovery after disk eviction and stops after a second failure', async (source) => {
  h.store = true;
  h.remoteMedia.mockResolvedValue({ url: 'data:image/png;base64,fixture', previewable: true, mimeType: 'image/png' });
  const host = document.createElement('div');
  root = createRoot(host);
  const avatarUrl = 'https://avatars.example.invalid/evicted.png';
  const identity = { botId: 'bot', name: 'Teammate', ...(source === 'public' ? { avatarUrl }
    : { avatar: { kind: 'media' as const, value: 'cindy-media://blobs/evicted.png', fallbackText: 'T' } }) };
  const companion = () => createElement(BotGroupAvatar, { deviceId: 'mac', identity, size: 28, online: true });
  const render = () => root!.render(createElement(Fragment, null, companion(),
    source === 'public' ? createElement(ChatInviteAvatar, { avatar: avatarUrl }) : companion()));
  const images = () => Array.from(host.querySelectorAll('img'), (image) => image.getAttribute('src'));
  const fail = () => host.querySelectorAll('img').forEach((image) => image.dispatchEvent(new Event('error')));
  const cachedUri = 'file:///cached-avatar.png';

  await act(async () => render());
  expect(images()).toEqual([cachedUri, cachedUri]);
  await act(async () => root!.render(null));
  h.avatars.clear();
  h.saved.mockClear();
  h.remoteMedia.mockClear();
  await act(async () => render());
  expect(images()).toEqual([cachedUri, cachedUri]);
  expect(h.remoteMedia).not.toHaveBeenCalled();

  await act(async () => fail());
  expect(images()).toEqual([cachedUri, cachedUri]);
  expect(h.avatars.size).toBe(1);
  expect(h.saved).toHaveBeenCalledTimes(1);
  expect(h.remoteMedia).toHaveBeenCalledTimes(source === 'computer' ? 1 : 0);

  await act(async () => fail());
  expect(images()).toEqual([]);
  expect(h.saved).toHaveBeenCalledTimes(1);
  expect(h.remoteMedia).toHaveBeenCalledTimes(source === 'computer' ? 1 : 0);
});

it('centers all 1–5 preview contours without changing their membership or first-member foreground', async () => {
  const host = document.createElement('div'); root = createRoot(host);
  const members = Array.from({ length: 6 }, (_, i) => ({ avatar: `https://avatars.example.invalid/${i}.png`, initial: String(i) }));
  for (const count of [1, 2, 3, 4, 5, 6, 0]) {
    await act(async () => root!.render(createElement(ChatInviteAvatar, { members: members.slice(0, count) })));
    const images = Array.from(host.querySelectorAll('img'));
    expect(images.map(img => img.getAttribute('src'))).toEqual(members.slice(0, Math.min(count, 5)).reverse().map(member => member.avatar));
    if (count < 2) continue;
    const layers = images.map(img => img.parentElement!);
    const extent = (axis: 'left' | 'top') => {
      const starts = layers.map(layer => parseFloat(layer.style[axis]));
      const ends = layers.map((layer, i) => starts[i] + parseFloat(layer.style.width));
      return [Math.min(...starts), Math.max(...ends)];
    };
    for (const axis of ['left', 'top'] as const) {
      const [min, max] = extent(axis);
      expect((min + max) / 2).toBeCloseTo(44);
      expect(min).toBeGreaterThanOrEqual(-0.001); expect(max).toBeLessThanOrEqual(88.001);
    }
  }
  expect(h.remoteMedia).not.toHaveBeenCalled(); expect(h.invoke).not.toHaveBeenCalled();
});
it('keeps a failed preview image in the same slot with its full Unicode initial', async () => {
  const host = document.createElement('div'); root = createRoot(host);
  await act(async () => root!.render(createElement(ChatInviteAvatar, { members: [{ avatar: 'https://avatars.example.invalid/failed.png', initial: '👩🏽‍💻' }, { avatar: null, initial: '林' }] })));
  const before = Array.from(host.firstElementChild!.children).map(node => (node as HTMLElement).style.cssText);
  act(() => h.failImage!());
  expect(host.querySelector('img')).toBeNull(); expect(host.textContent).toContain('👩🏽‍💻'); expect(host.textContent).toContain('林');
  expect(Array.from(host.firstElementChild!.children).map(node => (node as HTMLElement).style.cssText)).toEqual(before);
});
