// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionCloudSnapshot, CompanionTransferTarget } from '../../../../shared/companionCloud';

const h = vi.hoisted(() => ({
  owner: { dataOwnerId: 'test-owner', generation: 0 },
  navigate: vi.fn(),
  toast: vi.fn(),
  ensureLoaded: vi.fn(async (): Promise<Array<{ id: string; status: string }>> => []),
  profiles: [] as Array<{ id: string; status: string }>,
  devices: [{ deviceId: 'tablet', name: 'Tablet', online: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }] as Array<{
    deviceId: string; name: string; online?: boolean; remoteControlEnabled?: boolean; controlEnabled?: boolean; isSelf: boolean;
  }>,
  deviceListAuthoritative: true,
  params: { deviceId: 'laptop', botId: 'mia', sessionId: undefined as string | undefined },
  remoteBots: [] as Array<{ id: string; deviceId: string; deviceName: string; name: string; avatar: string; avatarColor: string; sessionId: string | null; online: boolean; connectionKnown?: boolean }>,
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => h.owner,
  isDataOwnerGenerationCurrent: (owner: unknown) => owner === h.owner,
  isDataOwnerPushCurrent: () => true,
}));
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => h.navigate,
    useParams: () => h.params,
    useLocation: () => ({ search: '', state: null }),
    Navigate: () => null,
  };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => opts ? `${key}:${JSON.stringify(opts)}` : key }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({ CCAgentSessionView: () => <div>remote-conversation</div> }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    pinSessionOrigin: vi.fn(),
    getSessionDeviceId: () => undefined,
    mergeDeviceSessions: vi.fn(),
    getDeviceSessions: () => [],
    captureSessionRead: () => Object.assign(() => true, { mergeActivity: <T,>(detail: T) => detail }),
  },
}));
vi.mock('../useBotPluginFocusedSession', () => ({ useBotPluginFocusedSession: () => undefined }));
vi.mock('../useRemoteBots', () => ({ markRemoteBotRead: vi.fn(), retryRemoteBotRoster: vi.fn(), useRemoteBots: () => h.remoteBots }));
vi.mock('../BotSessionContentHeader', () => ({ BotSessionContentHeaderRegistration: () => null }));
vi.mock('../BotAvatar', () => ({ BotAvatar: () => <span /> }));
vi.mock('../BotGroupMessageAttachments', () => ({
  BotGroupMessageAttachments: ({ attachments }: { attachments: Array<{ name: string; state?: string; url?: string | null }> }) =>
    <ul>{attachments.map((file) => <li key={file.name}>{`${file.name}:${file.state ?? file.url}`}</li>)}</ul>,
}));
vi.mock('../botStore', () => ({ ensureBotProfilesLoaded: h.ensureLoaded, useBotProfiles: () => h.profiles, useBotProfilesLoadState: () => 'ready' }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  retryDeviceLinkDeviceList: vi.fn(),
  useDeviceLinkDeviceList: () => h.devices,
  useDeviceLinkDeviceListRequestState: () => ({ status: 'ready', error: null }),
  useDeviceLinkDeviceListAuthoritative: () => h.deviceListAuthoritative,
}));
vi.mock('@/features/device-link/deviceLinkFirstConnection', () => ({ useDeviceLinkFirstConnectionPending: () => false }));
vi.mock('@/lib/toast', () => ({ toast: { info: h.toast, error: h.toast } }));

import { CLOUD_ATTACHMENT_LOADS, CloudCompanionOfflineView } from '../CloudCompanionOfflineView';
import { BotHomeComputerSetting, companionArrivedHere, useCompanionHomeSwitch } from '../BotHomeComputerSetting';
import { resetCompanionCloudStoreForTests, useCompanionCloud } from '../companionCloudStore';
import { cloudOnlyRemoteBots, cloudRemoteBots, isCloudCompanionRemote, withoutCloudCompanions, withoutShadowedBots } from '../companionCloudPresentation';
import { BotConnectionStatus } from '../BotConnectionStatus';

const maker = {
  chatDisplayCache: vi.fn(),
  getCompanionCloudState: vi.fn(),
  onCompanionCloudChanged: vi.fn(() => () => undefined),
  getCompanionTranscript: vi.fn(),
  getCompanionAttachment: vi.fn(),
  takeOverCompanion: vi.fn(),
  repairCompanionProfile: vi.fn(),
  getCompanionHomeChoices: vi.fn(),
  switchCompanionHome: vi.fn(),
};

const snapshot = (home: string | null, enabled = true): CompanionCloudSnapshot => ({
  enabled, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
  actors: [{ id: 'a-mia', externalId: 'mia', name: 'Mia', avatar: null, homeDeviceId: home,
    homeDevice: home ? { deviceId: home, name: home === 'desk' ? 'Desk' : 'Laptop', online: false, isSelf: home === 'desk' } : null }],
});

beforeEach(() => {
  h.owner = { dataOwnerId: 'test-owner', generation: h.owner.generation + 1 };
  for (const fn of Object.values(maker)) fn.mockReset();
  maker.chatDisplayCache.mockResolvedValue(null);
  maker.onCompanionCloudChanged.mockImplementation(() => () => undefined);
  h.navigate.mockReset();
  h.toast.mockReset();
  h.ensureLoaded.mockReset().mockResolvedValue([{ id: 'local-orphan', status: 'active' }]);
  h.devices = [{ deviceId: 'tablet', name: 'Tablet', online: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }];
  h.deviceListAuthoritative = true;
  h.params = { deviceId: 'laptop', botId: 'mia', sessionId: undefined };
  h.remoteBots = [];
  Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: { maker } });
});
afterEach(() => { cleanup(); });

// Integration tier: slow/failing IPC must not obscure a locally saved transcript.
it('renders the saved cloud transcript before the remote read and preserves it on failure', async () => {
  maker.chatDisplayCache.mockResolvedValue({ messages: [{ id: 'saved', seq: '1', text: 'Saved cloud chat', role: 'user', createdAt: 1 }] });
  let fail!: (error: Error) => void;
  maker.getCompanionTranscript.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
  expect(await screen.findByText('Saved cloud chat')).toBeTruthy();
  await act(async () => fail(new Error('offline')));
  expect(screen.getByText('Saved cloud chat')).toBeTruthy();
});

describe('presentation helpers', () => {
  // #8585, unit: same-home installation demotion has no profileFailure. Keep a
  // cloud recovery row without exposing a runnable local copy or auto-taking it.
  it('retains same-home installation shadows as read-only recovery rows until restored', () => {
    const cloud = snapshot('desk');
    cloud.demotedBotIds = ['mia'];
    expect(withoutShadowedBots([{ id: 'mia' }], cloud)).toEqual([]);
    const rows = cloudRemoteBots(cloud, []);
    expect(rows).toMatchObject([{ id: 'mia', deviceId: 'desk', online: false, sessionId: null }]);
    expect(isCloudCompanionRemote(cloud, rows[0]!)).toBe(true);
    expect(cloudOnlyRemoteBots(cloud, rows)).toEqual([]);
    expect(cloudRemoteBots({ ...cloud, enabled: false }, [])).toEqual([]);
    cloud.demotedBotIds = [];
    expect(cloudRemoteBots(cloud, [])).toEqual([]);
    expect(withoutShadowedBots([{ id: 'mia' }], cloud)).toEqual([{ id: 'mia' }]);
  });
  // #10112, unit tier: a rejected shadow must have a recovery entry, never a runnable copy.
  it('retains a read-only entry for a rejected local restore, then removes it on recovery', () => {
    const cloud = snapshot('desk');
    cloud.demotedBotIds = ['mia'];
    cloud.actors[0]!.profileFailure = { field: 'identitySource', maxLength: 12000 };
    expect(withoutShadowedBots([{ id: 'mia' }], cloud)).toEqual([]);
    expect(cloudRemoteBots(cloud, [])).toMatchObject([{ id: 'mia', deviceId: 'desk', online: false, sessionId: null }]);
    delete cloud.actors[0]!.profileFailure;
    cloud.demotedBotIds = [];
    expect(cloudRemoteBots(cloud, [])).toEqual([]);
    expect(withoutShadowedBots([{ id: 'mia' }], cloud)).toEqual([{ id: 'mia' }]);
  });
  it('hides demoted copies and adds unseen cloud homes as offline rows', () => {
    const cloud = { ...snapshot('laptop'), demotedBotIds: ['mia'] };
    expect(withoutShadowedBots([{ id: 'mia' }, { id: 'ada' }], cloud)).toEqual([{ id: 'ada' }]);
    // Persisted demotion holds with the feature off or the server unreachable.
    expect(withoutShadowedBots([{ id: 'mia' }], { ...cloud, enabled: false })).toEqual([]);
    const extra = cloudOnlyRemoteBots(cloud, []);
    expect(extra).toMatchObject([{ id: 'mia', deviceId: 'laptop', deviceName: 'Laptop', online: false }]);
    expect(cloudOnlyRemoteBots(cloud, extra)).toEqual([]);
    expect(isCloudCompanionRemote(cloud, extra[0]!)).toBe(true);
    expect(isCloudCompanionRemote(cloud, { id: 'mia', deviceId: 'elsewhere' })).toBe(false);
    expect(isCloudCompanionRemote(snapshot('desk'), { id: 'mia', deviceId: 'desk' })).toBe(false);
  });

  it('hides a local copy as soon as its main computer is known to be elsewhere', () => {
    expect(withoutShadowedBots([{ id: 'mia' }, { id: 'ada' }], snapshot('laptop'))).toEqual([{ id: 'ada' }]);
    expect(withoutShadowedBots([{ id: 'mia' }], snapshot('desk'))).toEqual([{ id: 'mia' }]);
    expect(withoutShadowedBots([{ id: 'mia' }], snapshot(null))).toEqual([{ id: 'mia' }]);
    // Feature off: per-computer behaviour unchanged.
    expect(withoutShadowedBots([{ id: 'mia' }], snapshot('laptop', false))).toEqual([{ id: 'mia' }]);
  });

  it('keeps cloud companions out of the per-computer Cindy merge', () => {
    expect(withoutCloudCompanions([{ id: 'mia' }, { id: 'ada' }], snapshot('laptop'))).toEqual([{ id: 'ada' }]);
    expect(withoutCloudCompanions([{ id: 'mia' }], snapshot('laptop', false))).toEqual([{ id: 'mia' }]);
  });

  it('lists a companion once, on its main computer, dropping old computers\' cached copies', () => {
    const row = (deviceId: string, id = 'mia') => ({ id, deviceId, deviceName: deviceId, name: id, avatar: '', avatarColor: 'violet',
      description: '', preview: '', activityAt: 0, sessionId: null, online: false, connectionKnown: true }) as const;
    // The old computer is offline and only its cached row is left: replaced by the main computer's row.
    expect(cloudRemoteBots(snapshot('laptop'), [row('old-mac'), row('old-mac', 'ada')]).map((bot) => `${bot.deviceId}/${bot.id}`))
      .toEqual(['old-mac/ada', 'laptop/mia']);
    expect(cloudRemoteBots(snapshot('laptop'), [row('old-mac'), row('laptop')]).map((bot) => bot.deviceId)).toEqual(['laptop']);
    // Homed here: other computers' copies are not separate entries.
    expect(cloudRemoteBots(snapshot('desk'), [row('old-mac')])).toEqual([]);
    expect(cloudRemoteBots(snapshot('laptop', false), [row('old-mac')])).toHaveLength(1);
  });

  it('does not announce an unreachable main computer in the row status, like IM', () => {
    const { container } = render(<><BotConnectionStatus inline online={false} quiet deviceName="Laptop" /><BotConnectionStatus online={false} quiet /></>);
    expect(container.textContent).toBe('Laptop');
    expect(container.querySelector('[title]')?.getAttribute('title')).toBe('Laptop');
    expect(container.querySelectorAll('span')).toHaveLength(1);
  });
});

describe('CloudCompanionOfflineView', () => {
  // #8585, unit: the real cloud view exposes the existing shadow recovery action
  // for a same-home install conflict, without calling takeOver on mount. Existing
  // tests cover remote/offline homes and profile rejection, not this input.
  it('shows local shadow recovery without announcing an offline computer or taking over on mount', async () => {
    const cloud = snapshot('desk');
    cloud.demotedBotIds = ['mia'];
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    maker.getCompanionTranscript.mockResolvedValue({ messages: [{ id: 'old', role: 'user', text: 'Saved history', createdAt: 1 }] });
    maker.takeOverCompanion.mockResolvedValueOnce({ ok: false, code: 'FAILED' }).mockResolvedValueOnce({ ok: true });
    resetCompanionCloudStoreForTests(cloud);
    render(<CloudCompanionOfflineView botId="mia" deviceId="desk" name="Mia" deviceName="Desk" />);
    expect(await screen.findByText('Saved history')).toBeTruthy();
    expect(screen.getByTestId('companion-shadow-banner')).toBeTruthy();
    expect(screen.queryByText(/^bots.cloud.homeOffline/)).toBeNull();
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
    expect(await screen.findByText(/^bots.cloud.takeOverFailed/)).toBeTruthy();
    expect(screen.getByText('Saved history')).toBeTruthy();
    expect(h.ensureLoaded).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
    await waitFor(() => expect(h.ensureLoaded).toHaveBeenCalledWith(true));
    expect(maker.takeOverCompanion).toHaveBeenCalledTimes(2);
    expect(maker.takeOverCompanion).toHaveBeenLastCalledWith('mia');
  });
  // #10112, integration tier: enter through the failed companion, edit the complete
  // 12001-character source, retain edits on a failed save, then return to the recovered buddy.
  it('corrects the rejected profile through its real form and preserves edits when saving fails', async () => {
    maker.getCompanionTranscript.mockResolvedValue({ messages: [] });
    const source = 'x'.repeat(12001);
    maker.repairCompanionProfile.mockResolvedValueOnce({ ok: true, draft: { token: 'draft', fields: [
      { field: 'identitySource', source, maxLength: 12000 },
    ] } }).mockResolvedValueOnce({ ok: false, code: 'FAILED', profileRepairError: 'backup' }).mockResolvedValueOnce({ ok: true });
    render(<CloudCompanionOfflineView botId="mia" deviceId="desk" name="Mia" deviceName="Desk"
      profileFailure={{ field: 'identitySource', maxLength: 12000 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.action' }));
    const field = await screen.findByRole('textbox', { name: 'bots.profile.personality' });
    expect((field as HTMLTextAreaElement).value).toBe(source);
    const save = screen.getByRole('button', { name: 'bots.cloud.repair.save' });
    expect(save.hasAttribute('disabled')).toBe(true);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(field, { target: { value: 'y'.repeat(12000) } });
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText('bots.cloud.repair.backupFailed')).toBeTruthy();
    expect((field as HTMLTextAreaElement).value).toBe('y'.repeat(12000));
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(save);
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    expect(maker.repairCompanionProfile).toHaveBeenLastCalledWith('mia', { action: 'save', token: 'draft', values: { identitySource: 'y'.repeat(12000) } });
  });

  it('requires a new draft after the home changes and ignores a load from a previous account', async () => {
    maker.getCompanionTranscript.mockResolvedValue({ messages: [] });
    maker.repairCompanionProfile.mockResolvedValueOnce({ ok: true, draft: { token: 'old', fields: [
      { field: 'identitySource', source: 'x'.repeat(12001), maxLength: 12000 },
    ] } }).mockResolvedValueOnce({ ok: false, code: 'HOME_CONFLICT' });
    render(<CloudCompanionOfflineView botId="mia" deviceId="desk" name="Mia" deviceName="Desk"
      profileFailure={{ field: 'identitySource', maxLength: 12000 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.action' }));
    const field = await screen.findByRole('textbox');
    fireEvent.change(field, { target: { value: 'my edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.save' }));
    expect(await screen.findByText('bots.cloud.repair.changed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'bots.cloud.repair.save' }).hasAttribute('disabled')).toBe(true);
    let resolve!: (value: unknown) => void;
    maker.repairCompanionProfile.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.reload' }));
    h.owner = { dataOwnerId: 'other', generation: h.owner.generation + 1 };
    await act(async () => resolve({ ok: true, draft: { token: 'obsolete', fields: [{ field: 'identitySource', source: 'private old account text', maxLength: 12000 }] } }));
    expect(screen.queryByDisplayValue('private old account text')).toBeNull();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  // #10112, integration tier: actual error UI and retry API; an unchanged source
  // stays visible, a corrected source returns to the local companion.
  it('shows the permanent source rejection and retries without losing the cloud conversation', async () => {
    const failure = { field: 'identitySource' as const, maxLength: 12000 };
    const localCloud = snapshot('desk');
    localCloud.actors[0]!.profileFailure = failure;
    resetCompanionCloudStoreForTests(localCloud);
    maker.getCompanionCloudState.mockResolvedValue(localCloud);
    maker.getCompanionTranscript.mockResolvedValue({ messages: [{ id: 'kept', seq: '1', role: 'user', text: 'Keep this conversation', createdAt: 1 }] });
    maker.takeOverCompanion.mockResolvedValueOnce({ ok: false, code: 'FAILED', profileFailure: failure }).mockResolvedValueOnce({ ok: true });
    render(<CloudCompanionOfflineView botId="mia" deviceId="desk" name="Mia" deviceName="Desk" profileFailure={failure} />);
    expect(await screen.findByText('Keep this conversation')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('bots.cloud.profileIdentityTooLong');
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    await waitFor(() => expect(maker.takeOverCompanion).toHaveBeenCalledTimes(1));
    expect(h.navigate).not.toHaveBeenCalled();
    expect(screen.getByText('Keep this conversation')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'bots.retry' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
  });
  const page = { messages: [
    { id: 'm1', seq: '1', role: 'user', text: 'hello', createdAt: 1 },
    { id: 'm2', seq: '2', role: 'assistant', text: 'hi there', createdAt: 2 },
  ] };
  const renderView = () => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    return render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
  };

  it('shows the banner and the read-only cloud conversation, oldest first', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    renderView();
    expect(screen.getByText('bots.cloud.homeOffline:{"device":"Laptop"}')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('hi there')).toBeTruthy());
    const texts = [...document.querySelectorAll('article')].map((node) => node.textContent);
    expect(texts).toEqual(['hello', 'hi there']);
    expect(maker.getCompanionTranscript).toHaveBeenCalledWith('mia', undefined);
    expect(screen.getByText('bots.cloud.readOnlyNote')).toBeTruthy();
  });

  it('says the main computer is offline unless it is online with remote control off', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    const { rerender } = renderView();
    expect(screen.getByText('bots.cloud.homeOffline:{"device":"Laptop"}')).toBeTruthy();
    rerender(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" controlOff />);
    expect(screen.getByText('bots.cloud.homeControlOff:{"device":"Laptop"}')).toBeTruthy();
  });

  it('shows the files of a cloud message, brought from the room', async () => {
    maker.getCompanionTranscript.mockResolvedValue({ messages: [
      { id: 'm1', seq: '1', role: 'user', text: '', createdAt: 1, attachments: [{ mediaId: 'media-1', name: 'cat.png' }] }] });
    maker.getCompanionAttachment.mockResolvedValue({ id: 'media-1', name: 'cat.png', category: 'image', mimeType: 'image/png', size: 3,
      url: 'cindy-media://blobs/a.png', path: null });
    renderView();
    expect(await screen.findByText('cat.png:loading')).toBeTruthy();
    expect(await screen.findByText('cat.png:cindy-media://blobs/a.png')).toBeTruthy();
    expect(maker.getCompanionAttachment).toHaveBeenCalledWith('mia', 'media-1');
  });

  it('brings a long conversation\'s files down a few at a time, never all at once', async () => {
    const files = Array.from({ length: 5 }, (_, i) => ({ mediaId: `media-${i}`, name: `f${i}.txt` }));
    maker.getCompanionTranscript.mockResolvedValue({ messages: [{ id: 'm1', seq: '1', role: 'user', text: '', createdAt: 1, attachments: files }] });
    const pending: Array<() => void> = [];
    maker.getCompanionAttachment.mockImplementation((_bot: string, mediaId: string) => new Promise((resolve) => {
      pending.push(() => resolve({ id: mediaId, name: mediaId, category: 'file', mimeType: 'text/plain', size: 1, url: null, path: `/tmp/${mediaId}` }));
    }));
    renderView();
    await waitFor(() => expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(CLOUD_ATTACHMENT_LOADS));
    await act(async () => { pending.shift()!(); });
    await waitFor(() => expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(CLOUD_ATTACHMENT_LOADS + 1));
    while (pending.length) await act(async () => { pending.shift()!(); });
    await waitFor(() => expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(5));
    while (pending.length) await act(async () => { pending.shift()!(); });
  });

  it('loads older messages on request', async () => {
    maker.getCompanionTranscript.mockResolvedValueOnce({ ...page, nextBefore: '1' })
      .mockResolvedValueOnce({ messages: [{ id: 'm0', seq: '0', role: 'user', text: 'earlier', createdAt: 0 }] });
    renderView();
    await waitFor(() => expect(screen.getByText('bots.cloud.loadOlder')).toBeTruthy());
    fireEvent.click(screen.getByText('bots.cloud.loadOlder'));
    await waitFor(() => expect(screen.getByText('earlier')).toBeTruthy());
    expect(maker.getCompanionTranscript).toHaveBeenLastCalledWith('mia', '1');
    expect([...document.querySelectorAll('article')].map((node) => node.textContent)).toEqual(['earlier', 'hello', 'hi there']);
  });

  it('continues on this computer via switchCompanionHome and opens the local companion', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    let finish!: (value: unknown) => void;
    maker.switchCompanionHome.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(screen.getByText('bots.cloud.checkingHome:{"device":"Laptop"}')).toBeTruthy());
    await act(async () => { finish({ ok: true }); });
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', 'desk', undefined);
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    expect(h.ensureLoaded).toHaveBeenCalledWith(true);
  });

  it('follows the companion when another computer already continued', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'tablet' });
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/remote/tablet/mia'));
    expect(h.toast).toHaveBeenCalledWith('bots.cloud.takeOverConflict:{"name":"Mia","device":"Tablet"}');
  });

  it.each([false, true])('opens the absent local Cindy settings only when chosen (profile recovery: %s)', async recovering => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop"
      profileFailure={recovering ? { field: 'identitySource', maxLength: 12000 } : undefined} />);
    fireEvent.click(screen.getByText(recovering ? 'bots.retry' : 'bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.localCindyConflict:{"name":"Mia"}')).toBeTruthy();
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/local-orphan?settings=1'));
  });

  it.each([undefined, 'other-device'])('never opens a local same-ID copy for an unverified conflict source: %s', async conflictingDeviceId => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId });
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await screen.findByText('bots.cloud.localCindyConflict:{"name":"Mia"}');
    expect(screen.queryByRole('button', { name: 'bots.cloud.localCindyConflictAction' })).toBeNull();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  // #9960: a demoted copy can still reserve this computer's singleton, but its settings
  // are read-only in BotSettingsDrawer. Do not offer a route that cannot open that drawer.
  it.each(['already demoted', 'demoted during profile read'])('respects settings eligibility when the conflict is %s', async boundary => {
    const cloud = snapshot('laptop');
    if (boundary === 'already demoted') cloud.demotedBotIds = ['local-orphan'];
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    let finish!: (rows: Array<{ id: string; status: string }>) => void;
    h.ensureLoaded.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await screen.findByText('bots.cloud.localCindyConflict:{"name":"Mia"}');
    if (boundary === 'already demoted') {
      expect(screen.queryByRole('button', { name: 'bots.cloud.localCindyConflictAction' })).toBeNull();
      expect(h.ensureLoaded).not.toHaveBeenCalled();
    } else {
      fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
      resetCompanionCloudStoreForTests({ ...cloud, demotedBotIds: ['local-orphan'] });
      await act(async () => finish([{ id: 'local-orphan', status: 'active' }]));
      expect(h.toast).toHaveBeenCalledWith('bots.lifecycle.actionFailed');
    }
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it.each(['owner switch', 'unmount'])('ignores a delayed local profile read after %s', async boundary => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    let finish!: (rows: Array<{ id: string; status: string }>) => void;
    h.ensureLoaded.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
    if (boundary === 'unmount') view.unmount();
    else h.owner = { dataOwnerId: 'next-owner', generation: h.owner.generation + 1 };
    await act(async () => finish([{ id: 'local-orphan', status: 'active' }]));
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('explains a failed take-over inline and lets the user try again', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.switchCompanionHome.mockResolvedValueOnce({ ok: false, code: 'OFFLINE' }).mockResolvedValueOnce({ ok: true });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(screen.getByText('bots.cloud.takeOverOffline:{"name":"Mia"}')).toBeTruthy());
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
  });
});

describe('BotHomeComputerSetting', () => {
  const bot = { id: 'mia', name: 'Mia' };
  const openMenu = () => fireEvent.keyDown(screen.getByTestId('bot-home-computer-row'), { key: 'ArrowDown' });
  const laptop = { deviceId: 'laptop', name: 'Laptop', online: true };
  const cloud = { deviceId: 'cloud-device-0123456789abcdef01234567', name: 'Cloud Cindy', online: true };
  const local = (targets: CompanionTransferTarget[] = [laptop]) => ({ homeDeviceId: 'desk', mode: 'local', targets });
  const show = (cloud: CompanionCloudSnapshot, props: Partial<typeof bot & { status: string }> = {}) => {
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    return render(<BotHomeComputerSetting bot={{ ...bot, ...props }} />);
  };
  beforeEach(() => { h.profiles = []; h.ensureLoaded.mockReset(); h.ensureLoaded.mockResolvedValue([]); });

  it.each([
    ['the feature is off', snapshot('desk', false)],
    ['the companion has no main computer yet', snapshot(null)],
  ])('is hidden when %s', (_name, cloud) => {
    show(cloud);
    expect(screen.queryByTestId('bot-home-computer-row')).toBeNull();
  });

  it('confirms before moving the companion, then opens it on the new computer', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue(local());
    maker.switchCompanionHome.mockResolvedValue({ ok: true });
    show(snapshot('desk'));
    expect(screen.getByText('bots.cloud.thisComputer')).toBeTruthy();
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchTo:{"device":"Laptop"}'));
    await screen.findByText('bots.cloud.switchDescription:{"name":"Mia","device":"Laptop"}');
    expect(maker.switchCompanionHome).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.switchAction:{"device":"Laptop"}' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/remote/laptop/mia'));
    expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', 'laptop', undefined);
    expect(maker.getCompanionHomeChoices).toHaveBeenCalledWith('mia');
  });

  it.each([false, true])('ends the arrival wait on this computer (profile rejected: %s)', async rejected => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'remote',
      targets: [{ deviceId: 'desk', name: 'Desk', online: true, isSelf: true }, { deviceId: 'tablet', name: 'Tablet', online: true, isSelf: false }] });
    maker.switchCompanionHome.mockResolvedValue({ ok: true });
    const arrived = snapshot('desk');
    if (rejected) {
      arrived.demotedBotIds = ['mia'];
      arrived.actors[0]!.profileFailure = { field: 'identitySource', maxLength: 12000 };
    }
    show(snapshot('laptop'));
    expect(screen.getByText('Laptop')).toBeTruthy();
    openMenu();
    expect(await screen.findByText('bots.cloud.switchTo:{"device":"Tablet"}')).toBeTruthy();
    fireEvent.click(screen.getByText('bots.cloud.switchHere'));
    // The move reaches this computer, which builds the companion before it opens.
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(arrived);
      return [{ id: 'mia', status: 'active' }];
    });
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith(rejected ? '/bots/remote/desk/mia' : '/bots/mia'));
    if (rejected) expect(screen.getByRole('alert').textContent).toContain('bots.cloud.profileIdentityTooLong');
    expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', 'desk', undefined);
  });

  // cloud-companions.md §3.1 (2026-11-21): a main computer listed online that does not answer is never
  // taken over silently. Read so from the menu, or found at confirm time after the menu offered a normal
  // hand-over, the owner sees a separate warning and only an explicit force takes it over.
  // #11999 review (zqchris, 11-25): the warning names the computer whose id is submitted, both taken from the
  // same decision (choices or switch result), even when the rendered snapshot still shows another home (A vs C).
  // The texts never claim the home is «online» (HOME_UNRESPONSIVE also covers a failed, stale or partial
  // directory; zqchris 11-25): without a name in the decision they use the `_unnamed` variants instead of
  // putting a placeholder name in the sentence.
  it.each([
    ['menu', 'laptop', 'Laptop'], ['confirm', 'laptop', 'Laptop'],
    ['menu', 'carbon', 'Carbon'], ['confirm', 'carbon', 'Carbon'],
    ['menu', 'carbon', ''], ['confirm', 'carbon', ''],
  ] as const)('takes over a main computer whose state is not confirmed only when forced (found at %s, decided home %s, name "%s")', async (found, decided, decidedName) => {
    const named = decidedName ? { device: decidedName } : { context: 'unnamed' };
    const here = { deviceId: 'desk', name: 'Desk', online: true, isSelf: true };
    maker.getCompanionHomeChoices.mockResolvedValue(found === 'menu'
      ? { homeDeviceId: decided, homeName: decidedName, mode: 'takeOver', reason: 'HOME_UNRESPONSIVE', targets: [here] }
      : { homeDeviceId: 'laptop', homeName: 'Laptop', mode: 'remote', targets: [here] });
    maker.switchCompanionHome.mockImplementation(async (_bot: string, _target: string, options?: { force?: boolean }) =>
      options?.force ? { ok: true } : { ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: decided, homeName: decidedName });
    show(snapshot('laptop'));
    openMenu();
    if (found === 'menu') {
      expect(await screen.findByText(`bots.cloud.homeUnresponsive:${JSON.stringify({ name: 'Mia', ...named })}`)).toBeTruthy();
      expect(screen.queryByText('bots.cloud.switchHere')).toBeNull();
      fireEvent.click(screen.getByText('bots.cloud.forceHere'));
    } else {
      fireEvent.click(await screen.findByText('bots.cloud.switchHere'));
      fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' }));
    }
    await screen.findByText(`bots.cloud.forceDescription:${JSON.stringify({ name: 'Mia', ...named })}`);
    expect(screen.getByText(`bots.cloud.forceTitle:${JSON.stringify(named)}`)).toBeTruthy();
    expect(maker.switchCompanionHome).not.toHaveBeenCalledWith('mia', 'desk', { force: true, forceHomeDeviceId: decided });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.forceAction' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'desk', { force: true, forceHomeDeviceId: decided });
  });

  // cloud-companions.md §3.1 (author self-review, 11-25): opening the menu asks the main computer about its
  // state before any choice is shown (up to about half a minute when it does not answer). The menu opens at
  // once and says so, named from the snapshot or with the unnamed wording, never a placeholder name; when this
  // computer is the main one nothing is asked, so the plain loading text stays.
  it.each([
    ['laptop', 'Laptop', 'bots.cloud.checkingHome:{"device":"Laptop"}'],
    ['laptop', '', 'bots.cloud.checkingHome:{"context":"unnamed"}'],
    ['desk', 'Desk', 'bots.cloud.loadingDevices'],
  ] as const)('says what the menu waits for (main computer %s, name "%s")', async (home, name, text) => {
    let answer!: (value: unknown) => void;
    maker.getCompanionHomeChoices.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const cloud = snapshot(home);
    cloud.actors[0]!.homeDevice!.name = name;
    show(cloud);
    openMenu();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText(text === 'bots.cloud.loadingDevices' ? 'bots.cloud.checkingHome' : 'bots.cloud.loadingDevices')).toBeNull();
    answer(home === 'desk' ? local() : { homeDeviceId: 'laptop', homeName: name, mode: 'remote', targets: [{ deviceId: 'desk', name: 'Desk', online: true, isSelf: true }] });
    expect(await screen.findByText(home === 'desk' ? 'bots.cloud.switchTo:{"device":"Laptop"}' : 'bots.cloud.switchHere')).toBeTruthy();
    expect(screen.queryByText(text)).toBeNull();
  });

  // cloud-companions.md §3.1 「主力电脑行的显示」: the settings menu for each state of the table. The row itself only
  // names the main computer (no running label); a failed read keeps its failure line and never falls back to
  // a checking or loading line, and a paused companion is not asked.
  const answered = (homeDeviceId: string, extra: Record<string, unknown> = {}) =>
    ({ homeDeviceId, homeName: homeDeviceId === 'laptop' ? 'Laptop' : 'Carbon', mode: 'remote', targets: [{ deviceId: 'desk', name: 'Desk', online: true, isSelf: true }], ...extra });
  it.each([
    ['a local companion that is active', 'desk', undefined, local(), 'bots.cloud.switchTo:{"device":"Laptop"}'],
    ['a local companion that is paused', 'desk', 'paused', null, 'bots.cloud.resumeToMove:{"name":"Mia"}'],
    ['a remote home still being checked', 'laptop', undefined, 'pending', 'bots.cloud.checkingHome:{"device":"Laptop"}'],
    ['a remote home that answered, the same computer', 'laptop', undefined, answered('laptop'), 'bots.cloud.switchHere'],
    ['a remote answer about another home', 'laptop', undefined, answered('carbon'), 'bots.cloud.switchHere'],
    ['a remote home that cannot be confirmed', 'laptop', undefined, answered('laptop', { mode: 'takeOver', reason: 'HOME_UNRESPONSIVE' }), 'bots.cloud.forceHere'],
    ['a remote home explicitly offline or refusing', 'laptop', undefined, answered('laptop', { mode: 'takeOver' }), 'bots.cloud.switchHere'],
    ['a remote home running an older Cindy', 'laptop', undefined, answered('laptop', { mode: 'unavailable', reason: 'HOME_OUTDATED', targets: [] }), 'bots.cloud.homeOutdated:{"name":"Mia","device":"Laptop"}'],
    ['a read that failed', 'laptop', undefined, 'reject', 'bots.cloud.devicesFailed'],
  ] as const)('shows the menu for %s', async (_, home, status, read, text) => {
    if (read === 'pending') maker.getCompanionHomeChoices.mockReturnValue(new Promise(() => {}));
    else if (read === 'reject') maker.getCompanionHomeChoices.mockRejectedValue(new Error('directory read failed'));
    else if (read) maker.getCompanionHomeChoices.mockResolvedValue(read);
    show(snapshot(home), status ? { status } : {});
    openMenu();
    expect(await screen.findByText(text)).toBeTruthy();
    if (read !== 'pending') expect(screen.queryByText(/bots\.cloud\.(checkingHome|loadingDevices)/)).toBeNull();
    if (!read) expect(maker.getCompanionHomeChoices).not.toHaveBeenCalled();
  });

  // While a confirmation runs, the main computer is asked again: the dialog says so. A confirmed force asks it
  // once, briefly (its own wording); an ordinary confirmation asks in full.
  it.each([
    ['an ordinary confirmation', 'remote', 'bots.cloud.checkingHomeWait'],
    ['a confirmed force', 'unresponsive', 'bots.cloud.checkingHomeForced'],
  ] as const)('says the main computer is being checked during %s', async (_, menu, note) => {
    const here = { deviceId: 'desk', name: 'Desk', online: true, isSelf: true };
    maker.getCompanionHomeChoices.mockResolvedValue(menu === 'remote'
      ? { homeDeviceId: 'laptop', homeName: 'Laptop', mode: 'remote', targets: [here] }
      : { homeDeviceId: 'laptop', homeName: 'Laptop', mode: 'takeOver', reason: 'HOME_UNRESPONSIVE', targets: [here] });
    let settle!: (value: unknown) => void;
    maker.switchCompanionHome.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    show(snapshot('laptop'));
    openMenu();
    fireEvent.click(await screen.findByText(menu === 'remote' ? 'bots.cloud.switchHere' : 'bots.cloud.forceHere'));
    const confirm = await screen.findByRole('button', { name: menu === 'remote' ? 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' : 'bots.cloud.forceAction' });
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.click(confirm);
    expect(await screen.findByText(note)).toBeTruthy();
    expect(screen.queryByText(note === 'bots.cloud.checkingHomeWait' ? 'bots.cloud.checkingHomeForced' : 'bots.cloud.checkingHomeWait')).toBeNull();
    settle({ ok: false, code: 'OFFLINE' });
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
  });

  // Merge with the missing-profile confirmation (2026-11-25): a forced take-over that then meets a missing
  // profile snapshot keeps the force when that second confirmation is accepted. Without it the retry was
  // refused as HOME_UNRESPONSIVE and the owner was sent back to the force dialog.
  it('keeps the force through the missing-profile confirmation', async () => {
    const here = { deviceId: 'desk', name: 'Desk', online: true, isSelf: true };
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', homeName: 'Laptop', mode: 'takeOver', reason: 'HOME_UNRESPONSIVE', targets: [here] });
    maker.switchCompanionHome.mockImplementation(async (_bot: string, _target: string, options?: { force?: boolean; allowMissingProfile?: boolean }) =>
      !options?.force ? { ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop' }
        : !options.allowMissingProfile ? { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' } : { ok: true });
    show(snapshot('laptop'));
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.forceHere'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.forceAction' }));
    expect(await screen.findByText('bots.cloud.missingProfileTitle:{"name":"Mia"}')).toBeTruthy();
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.missingProfileConfirm' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    // Still bound to the home the force was confirmed for (the runtime refuses it if the home changed).
    expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'desk', { allowMissingProfile: true, force: true, forceHomeDeviceId: 'laptop' });
  });

  it('explains when the main computer runs an older Cindy', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'unavailable', reason: 'HOME_OUTDATED', targets: [] });
    show(snapshot('laptop'));
    openMenu();
    expect(await screen.findByText('bots.cloud.homeOutdated:{"name":"Mia","device":"Laptop"}')).toBeTruthy();
  });

  // #13976 follow-up, unit: the same outdated flag needs a different next step
  // for a cloud target and for a desktop that can be upgraded.
  it.each([
    { target: cloud, item: 'projectUnavailableItem', note: 'projectUnavailableNote' },
    { target: laptop, item: 'targetOutdatedItem', note: 'olderTargetNote' },
  ])('explains project support in the menu and confirmation for $target.name', async ({ target, item, note }) => {
    maker.getCompanionHomeChoices.mockResolvedValue(local([{ ...target, outdated: true }]));
    maker.switchCompanionHome.mockResolvedValue({ ok: true });
    show(snapshot('desk'));
    openMenu();
    const params = JSON.stringify({ device: target.name });
    fireEvent.click(await screen.findByText(`bots.cloud.${item}:${params}`));
    expect(await screen.findByText(`bots.cloud.${note}:${params}`)).toBeTruthy();
    expect(maker.switchCompanionHome).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: `bots.cloud.switchAction:${params}` }));
    await waitFor(() => expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', target.deviceId, undefined));
  });

  // #14006 follow-up (unit): a cloud destination alone does not imply that its
  // notification limit applies. The old confirmation always showed the caveat.
  it.each([
    { target: cloud, hasProjectAutomations: true, showNotice: true },
    { target: cloud, hasProjectAutomations: false, showNotice: false },
    { target: laptop, hasProjectAutomations: true, showNotice: false },
  ])('shows the project notification caveat when applicable ($target.name, $hasProjectAutomations)', async ({ target, hasProjectAutomations, showNotice }) => {
    maker.getCompanionHomeChoices.mockResolvedValue(local([
      { ...target, ...(hasProjectAutomations ? { projectAutomationNotice: true } : {}) },
    ]));
    show(snapshot('desk'));
    openMenu();
    fireEvent.click(await screen.findByText(`bots.cloud.switchTo:${JSON.stringify({ device: target.name })}`));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent?.includes('bots.cloud.projectDesktopNotificationUnavailable')).toBe(showNotice);
    expect(maker.switchCompanionHome).not.toHaveBeenCalled();
  });

  it('explains a local Cindy conflict when changing the main computer', async () => {
    h.ensureLoaded.mockResolvedValue([{ id: 'local-orphan', status: 'active' }]);
    maker.getCompanionHomeChoices.mockResolvedValue(local());
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    show(snapshot('desk'));
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchTo:{"device":"Laptop"}'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"Laptop"}' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'bots.cloud.localCindyConflict:{"name":"Mia","device":"Laptop"}');
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/local-orphan?settings=1'));
  });

  it('keeps the local settings action available in the glance popover’s failure toast', async () => {
    resetCompanionCloudStoreForTests(snapshot('desk'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('desk'));
    h.ensureLoaded.mockResolvedValue([{ id: 'local-orphan', status: 'active' }]);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    function GlanceSwitch() {
      const state = useCompanionHomeSwitch(bot, 'toast');
      return <button onClick={() => void state.confirm(laptop)}>Move Cindy</button>;
    }
    render(<GlanceSwitch />);
    fireEvent.click(screen.getByText('Move Cindy'));
    await waitFor(() => expect(h.toast).toHaveBeenCalled());
    const options = h.toast.mock.calls.at(-1)?.[1];
    expect(options.action.label).toBe('bots.cloud.localCindyConflictAction');
    options.action.onClick();
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/local-orphan?settings=1'));
  });

  // #12112 and #13976 follow-up, unit: preserve the refusal and skill detail,
  // and offer an update only for a desktop destination.
  const skill = { slug: 'research-paper-writing', bodyBytes: 71_560 };
  it.each([
    { target: laptop, code: 'OFFLINE', key: 'switchOffline' },
    { target: cloud, code: 'TARGET_OUTDATED', key: 'projectMoveRefused' },
    { target: laptop, code: 'TARGET_OUTDATED', key: 'targetOutdated' },
    { target: cloud, code: 'SKILL_TARGET_OUTDATED', key: 'skillTargetOutdated' },
    { target: laptop, code: 'SKILL_TARGET_OUTDATED', key: 'desktopSkillTargetOutdated' },
    { target: cloud, code: 'SKILL_TARGET_OUTDATED', key: 'skillTargetOutdated', oversizedSkill: skill },
    { target: laptop, code: 'SKILL_TARGET_OUTDATED', key: 'desktopSkillTargetOutdated', oversizedSkill: skill },
    // #11999 review (zqchris 11-25): a code is untrusted text; one named like an inherited object property is unknown.
    ...['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'].map(code => ({ target: laptop, code, key: 'switchFailed', oversizedSkill: undefined })),
  ])('shows why a move to $target.name did not happen ($code)', async ({ target, code, key, oversizedSkill }) => {
    maker.getCompanionHomeChoices.mockResolvedValue(local([target]));
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code, oversizedSkill });
    show(snapshot('desk'));
    openMenu();
    const deviceParams = JSON.stringify({ device: target.name });
    fireEvent.click(await screen.findByText(`bots.cloud.switchTo:${deviceParams}`));
    fireEvent.click(await screen.findByRole('button', { name: `bots.cloud.switchAction:${deviceParams}` }));
    const params = { name: 'Mia', device: target.name, ...(oversizedSkill && { context: 'skill', ...oversizedSkill }) };
    expect((await screen.findByRole('alert')).textContent).toBe(`bots.cloud.${key}:${JSON.stringify(params)}`);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it.each([['busyWait', 'wait'], ['busyStop', 'stop']])('offers to wait for or stop a reply in progress (%s)', async (button, whenBusy) => {
    maker.getCompanionHomeChoices.mockResolvedValue(local());
    maker.switchCompanionHome.mockResolvedValueOnce({ ok: false, code: 'BUSY', homeDeviceId: 'desk' }).mockResolvedValueOnce({ ok: true });
    show(snapshot('desk'));
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchTo:{"device":"Laptop"}'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"Laptop"}' }));
    await screen.findByText('bots.cloud.busyDescription:{"name":"Mia","device":"Laptop"}');
    fireEvent.click(screen.getByRole('button', { name: `bots.cloud.${button}` }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/remote/laptop/mia'));
    expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'laptop', { whenBusy, busyHomeDeviceId: 'desk' });
  });

  it('asks to resume a paused companion before moving it', async () => {
    show(snapshot('desk'), { status: 'paused' });
    openMenu();
    expect(await screen.findByText('bots.cloud.resumeToMove:{"name":"Mia"}')).toBeTruthy();
    expect(maker.getCompanionHomeChoices).not.toHaveBeenCalled();
  });

  it('says when no other computer can take over', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue(local([]));
    show(snapshot('desk'));
    openMenu();
    expect(await screen.findByText('bots.cloud.noTargets')).toBeTruthy();
  });

  it('explains why this computer is missing from the choices of a remote home', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'remote', thisComputer: 'REMOTE_CONTROL_OFF',
      targets: [{ deviceId: 'tablet', name: 'Tablet', online: true, isSelf: false }] });
    show(snapshot('laptop'));
    openMenu();
    expect(await screen.findByText('bots.cloud.hereControlOff')).toBeTruthy();
    expect(screen.getByText('bots.cloud.switchTo:{"device":"Tablet"}')).toBeTruthy();
  });

  it('counts a companion as arrived only once it is built here and no longer demoted', () => {
    const cloud = snapshot('desk');
    expect(companionArrivedHere(cloud, 'mia', [])).toBe(false);
    expect(companionArrivedHere({ ...cloud, demotedBotIds: ['mia'] }, 'mia', ['mia'])).toBe(false);
    expect(companionArrivedHere(snapshot('laptop'), 'mia', ['mia'])).toBe(false);
    expect(companionArrivedHere(cloud, 'mia', ['mia'])).toBe(true);
  });
});

describe('companionCloudStore', () => {
  it('keeps a newer push when an older refresh answers later', async () => {
    const { renderHook } = await import('@testing-library/react');
    resetCompanionCloudStoreForTests(snapshot('desk'));
    let answer: (value: CompanionCloudSnapshot) => void = () => undefined;
    maker.getCompanionCloudState.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    let push: (next: CompanionCloudSnapshot) => void = () => undefined;
    maker.onCompanionCloudChanged.mockImplementation(((listener: typeof push) => { push = listener; return () => undefined; }) as never);
    const { result, unmount } = renderHook(() => useCompanionCloud());
    await waitFor(() => expect(maker.getCompanionCloudState).toHaveBeenCalled());
    act(() => push(snapshot('laptop')));
    await act(async () => { answer(snapshot('desk')); await Promise.resolve(); });
    expect(result.current.actors[0]!.homeDeviceId).toBe('laptop');
    unmount();
  });
});

describe('CompanionShadowBanner', () => {
  // #13642, unit: a background model diagnosis arrives after an unsuccessful manual take-over.
  it('replaces the previous take-over error when the local home needs a model', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    const cloud = snapshot('desk');
    cloud.demotedBotIds = ['mia'];
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'OFFLINE' });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.takeOverOffline:{"name":"Mia"}')).toBeTruthy();
    act(() => resetCompanionCloudStoreForTests({ ...cloud, actors: cloud.actors.map(actor => ({ ...actor, needsModelSetup: true })) }));
    expect(screen.getByText('bots.cloud.modelSetupHint')).toBeTruthy();
    act(() => resetCompanionCloudStoreForTests(cloud));
    expect(screen.getByText('bots.cloud.shadowHint')).toBeTruthy();
  });

  it('explains the local Cindy conflict on the shadowed copy', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.localCindyConflict:{"name":"Mia"}')).toBeTruthy();
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/local-orphan?settings=1'));
  });

  it('opens the companion on its main computer or switches it here via switchCompanionHome', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.switchCompanionHome.mockResolvedValue({ ok: true });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    expect(screen.getByText('bots.cloud.shadowTitle:{"device":"Laptop"}')).toBeTruthy();
    fireEvent.click(screen.getByText('bots.cloud.openOnHome:{"device":"Laptop"}'));
    expect(h.navigate).toHaveBeenCalledWith('/bots/remote/laptop/mia');
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', 'desk', undefined));
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    await waitFor(() => expect(h.ensureLoaded).toHaveBeenCalledWith(true));
  });

  // #11999 review (zqchris, P1): shadowed copy whose home is another computer reuses switchHome's
  // bound force confirmation and keeps forceHomeDeviceId through missing-profile confirmation.
  it('requires bound force confirmation on CompanionShadowBanner when another home is unresponsive', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.switchCompanionHome
      .mockResolvedValueOnce({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'carbon', homeName: 'Carbon' })
      .mockResolvedValueOnce({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'carbon', homeName: 'Carbon' })
      .mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' })
      .mockResolvedValueOnce({ ok: true });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.forceTitle:{"device":"Carbon"}')).toBeTruthy();
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    // Cancelling writes nothing.
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.forceLater' }));
    await waitFor(() => expect(screen.queryByText('bots.cloud.forceTitle:{"device":"Carbon"}')).toBeNull());
    expect(maker.switchCompanionHome).toHaveBeenCalledTimes(1);
    // Confirming force binds forceHomeDeviceId and keeps it through missing-profile confirmation.
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.forceTitle:{"device":"Carbon"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.forceAction' }));
    expect(await screen.findByText('bots.cloud.missingProfileTitle:{"name":"Mia"}')).toBeTruthy();
    expect(maker.switchCompanionHome).toHaveBeenNthCalledWith(3, 'mia', 'desk', { force: true, forceHomeDeviceId: 'carbon' });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.missingProfileConfirm' }));
    await waitFor(() => expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'desk', {
      allowMissingProfile: true, force: true, forceHomeDeviceId: 'carbon',
    }));
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
  });

  // 2026-11-25 missing profile snapshot confirmation: another computer asks once before continuing with default profile.
  it('asks for confirmation on PROFILE_SNAPSHOT_MISSING and retries with allowMissingProfile', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.switchCompanionHome
      .mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' })
      .mockResolvedValueOnce({ ok: true });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.missingProfileTitle:{"name":"Mia"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.missingProfileConfirm' }));
    await waitFor(() => expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'desk', { allowMissingProfile: true }));
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    await waitFor(() => expect(h.ensureLoaded).toHaveBeenCalledWith(true));
  });

  it('asks for confirmation on PROFILE_SNAPSHOT_MISSING in CloudCompanionOfflineView and continues with allowMissingProfile', async () => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.getCompanionTranscript.mockResolvedValue({ messages: [] });
    maker.switchCompanionHome
      .mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' })
      .mockResolvedValueOnce({ ok: true });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.missingProfileTitle:{"name":"Mia"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.missingProfileConfirm' }));
    await waitFor(() => expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'desk', { allowMissingProfile: true }));
    expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
  });

  // #11999 review (zqchris, P1), integration tier: entering remote chat from a retained stale
  // offline device row must not bypass switchHome or force confirmation; ordinary click and
  // cancel write no ownership PATCH, and once home A answers again A syncs and hands over.
  it('never silently takes over from retained offline remote chat; cancels cleanly and lets home A hand over once reachable', async () => {
    const { RemoteBotSessionView } = await import('../RemoteBotSessionView');
    const { startCompanionCloud } = await import('../../../../main/companion-cloud/runtime');
    const { createCompanionHomeRegistry } = await import('../../../../main/companion-cloud/homes');
    const { fakeApi, fakeLocal, memoryState } = await import('../../../../main/companion-cloud/__tests__/fakes');
    const actor = { id: 'a-mia', kind: 'bot', externalId: 'mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop' as string | null };
    const { api, calls } = fakeApi((path, method, body) => {
      if (method === 'PATCH') {
        const next = (body as { homeDeviceId?: string | null })?.homeDeviceId;
        if (next !== undefined) actor.homeDeviceId = next;
        return { actor };
      }
      if (path.includes('/preferences')) {
        return [{ key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' }, revision: 1 }];
      }
      if (path === '/conversations') return { id: '10000000-0000-4000-8000-000000000001' };
      return [];
    });
    const patches = () => calls.filter((call) => call.method === 'PATCH');
    let homeReachable = false;
    const handOverCalls: Array<{ home: string; botId: string; target: string }> = [];
    const { state } = memoryState();
    const local = fakeLocal();
    const runtime = startCompanionCloud({
      api,
      endpoint: 'https://chat.example',
      humanActorId: 'human',
      selfDeviceId: 'desk',
      current: () => true,
      bots: () => [],
      actors: () => [actor],
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [],
        canonicalSession: async () => null,
        deliverToCanonical: async () => ({ ok: true as const }),
        readDeviceDirectory: async () => ({
          stale: true,
          devices: [
            { deviceId: 'laptop', name: 'Laptop', online: false, busy: false, appVersion: '1', lastSeenAt: null, remoteControlEnabled: true, controlEnabled: true, isSelf: false, platform: 'darwin' },
            { deviceId: 'desk', name: 'Desk', online: true, busy: false, appVersion: '1', lastSeenAt: null, remoteControlEnabled: true, controlEnabled: true, isSelf: true, platform: 'darwin' },
          ],
        }),
        homeLink: {
          version: async () => (homeReachable ? 2 : 0),
          homeStatus: async () => (homeReachable ? { kind: 'answered', version: 2 } : { kind: 'unconfirmed' }),
          targets: async () => (homeReachable ? [{ deviceId: 'desk', name: 'Desk', online: true }] : []),
          handOver: async (home, botId, target) => {
            handOverCalls.push({ home, botId, target });
            actor.homeDeviceId = target;
            resetCompanionCloudStoreForTests(snapshot('desk'));
            h.ensureLoaded.mockResolvedValue([{ id: 'mia', status: 'active' }]);
            return { ok: true };
          },
        },
        materializer: local.host,
      },
      initialKick: false,
    });
    try {
      const initialCloud = snapshot('laptop');
      resetCompanionCloudStoreForTests(initialCloud);
      maker.getCompanionCloudState.mockImplementation(async () => (actor.homeDeviceId === 'desk' ? snapshot('desk') : initialCloud));
      maker.getCompanionTranscript.mockResolvedValue({ messages: [{ id: 'm1', seq: '1', role: 'user', text: 'From Laptop', createdAt: 1 }] });
      maker.takeOverCompanion.mockImplementation((botId: string, opts?: unknown) => runtime.recoverHere(botId, opts as never));
      maker.switchCompanionHome.mockImplementation((botId: string, target: string, opts?: unknown) => runtime.switchHome(botId, target, opts as never));
      h.devices = [{ deviceId: 'laptop', name: 'Laptop', online: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }];
      h.deviceListAuthoritative = false;
      h.remoteBots = [{ id: 'mia', deviceId: 'laptop', deviceName: 'Laptop', name: 'Mia', avatar: '', avatarColor: '', sessionId: 'sess-a', online: false, connectionKnown: true }];

      render(<RemoteBotSessionView />);
      expect(await screen.findByTestId('cloud-companion-offline')).toBeTruthy();

      // Ordinary click while directory is stale and Laptop does not answer: no ownership write, opens bound force dialog.
      fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
      expect(await screen.findByText('bots.cloud.forceTitle:{"device":"Laptop"}')).toBeTruthy();
      expect(maker.takeOverCompanion).not.toHaveBeenCalled();
      expect(patches()).toEqual([]);
      expect(actor.homeDeviceId).toBe('laptop');

      // Cancelling the force dialog leaves ownership unchanged and writes nothing.
      fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.forceLater' }));
      await waitFor(() => expect(screen.queryByText('bots.cloud.forceTitle:{"device":"Laptop"}')).toBeNull());
      expect(patches()).toEqual([]);
      expect(actor.homeDeviceId).toBe('laptop');

      // Once Laptop answers again, clicking Continue Here asks Laptop to sync and hand over (no direct takeOver PATCH).
      homeReachable = true;
      fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
      await waitFor(() => expect(handOverCalls).toEqual([{ home: 'laptop', botId: 'mia', target: 'desk' }]));
      await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
      expect(maker.takeOverCompanion).not.toHaveBeenCalled();
      expect(patches()).toEqual([]);
    } finally {
      runtime.dispose();
    }
  });

  // #11999 review (zqchris, P1), unit tier: CompanionProfileRepairDialog must preserve edited text
  // when remote save returns HOME_UNRESPONSIVE, require bound force confirmation, and wait for
  // arrival when A hands over instead of writing directly.
  it('preserves edited draft on HOME_UNRESPONSIVE in CompanionProfileRepairDialog and binds force/arrival', async () => {
    const { CompanionProfileRepairDialog } = await import('../CompanionProfileRepairDialog');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.repairCompanionProfile
      .mockResolvedValueOnce({
        ok: true,
        draft: { token: 'tok-1', fields: [{ field: 'identitySource', source: 'x'.repeat(20), maxLength: 15 }] },
      })
      .mockResolvedValueOnce({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'Laptop' })
      .mockResolvedValueOnce({ ok: true, handedOver: true });
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(snapshot('desk'));
      return [{ id: 'mia', status: 'active' }];
    });
    const onOpenChange = vi.fn();
    render(<CompanionProfileRepairDialog botId="mia" name="Mia" open onOpenChange={onOpenChange} />);
    const textarea = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'short edit' } });

    // First save hits HOME_UNRESPONSIVE -> opens bound force dialog, keeping edited text intact.
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.save' }));
    expect(await screen.findByText('bots.cloud.forceTitle:{"device":"Laptop"}')).toBeTruthy();
    expect(textarea.value).toBe('short edit');

    // Cancelling the force dialog preserves the edited draft and sends no second save.
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.forceLater' }));
    await waitFor(() => expect(screen.queryByText('bots.cloud.forceTitle:{"device":"Laptop"}')).toBeNull());
    expect(textarea.value).toBe('short edit');
    expect(maker.repairCompanionProfile).toHaveBeenCalledTimes(2);

    // Confirming force binds forceHomeDeviceId and awaits arrival when A answered the short check and handed over.
    maker.repairCompanionProfile.mockReset();
    maker.repairCompanionProfile
      .mockResolvedValueOnce({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'Laptop' })
      .mockResolvedValueOnce({ ok: true, handedOver: true });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.save' }));
    expect(await screen.findByText('bots.cloud.forceTitle:{"device":"Laptop"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.forceAction' }));
    await waitFor(() => expect(maker.repairCompanionProfile).toHaveBeenLastCalledWith('mia', {
      action: 'save',
      token: 'tok-1',
      values: { identitySource: 'short edit' },
      force: true,
      forceHomeDeviceId: 'laptop',
    }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // #11999 review (zqchris, P2), unit tier: a local BUSY without homeDeviceId (e.g. concurrent
  // local repair mutex on B) must NOT synthesize A's deviceId from cache, must NOT show the
  // wait/stop dialog, and must NOT send any stop retry to A.
  it('never shows stop dialog or contacts A when CompanionProfileRepairDialog receives a local BUSY without homeDeviceId', async () => {
    const { CompanionProfileRepairDialog } = await import('../CompanionProfileRepairDialog');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.repairCompanionProfile
      .mockResolvedValueOnce({
        ok: true,
        draft: { token: 'tok-local-busy', fields: [{ field: 'identitySource', source: 'x'.repeat(20), maxLength: 15 }] },
      })
      .mockResolvedValueOnce({ ok: false, code: 'BUSY' });
    render(<CompanionProfileRepairDialog botId="mia" name="Mia" open onOpenChange={vi.fn()} />);
    const textarea = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'short edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.save' }));

    expect(await screen.findByText('bots.cloud.repair.localBusy')).toBeTruthy();
    expect(screen.queryByText('bots.cloud.busyTitle:{"name":"Mia"}')).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.cloud.busyStop' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.cloud.busyWait' })).toBeNull();
    expect(textarea.value).toBe('short edit');
    expect(maker.repairCompanionProfile).toHaveBeenCalledTimes(2);
    expect(maker.switchCompanionHome).not.toHaveBeenCalled();
  });

  // #11999 review (zqchris, P1), unit tier: when an older online home (< v6) returns
  // home_repair_required, CompanionProfileRepairDialog instructs repairing on A and keeps B's edits.
  it('instructs repairing on an older online home and preserves B draft on home_repair_required', async () => {
    const { CompanionProfileRepairDialog } = await import('../CompanionProfileRepairDialog');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.repairCompanionProfile
      .mockResolvedValueOnce({
        ok: true,
        draft: { token: 'tok-old-a', fields: [{ field: 'identitySource', source: 'x'.repeat(20), maxLength: 15 }] },
      })
      .mockResolvedValueOnce({
        ok: false,
        code: 'HOME_OUTDATED',
        profileRepairError: 'home_repair_required',
        homeDeviceId: 'laptop',
        homeName: 'Laptop',
      });
    render(<CompanionProfileRepairDialog botId="mia" name="Mia" open onOpenChange={vi.fn()} />);
    const textarea = await screen.findByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'short edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.repair.save' }));

    expect(await screen.findByText('bots.cloud.repair.repairOnHome:{"device":"Laptop"}')).toBeTruthy();
    expect(textarea.value).toBe('short edit');
    expect((screen.getByRole('button', { name: 'bots.cloud.repair.save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  // #11999 review (zqchris, P2), unit tier: CloudCompanionOfflineView carries the original
  // homeDeviceId from BUSY into wait/stop retries so a moved companion on another computer is never stopped.
  it('binds busyHomeDeviceId on BUSY retry from CloudCompanionOfflineView', async () => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.getCompanionTranscript.mockResolvedValue({ messages: [] });
    maker.switchCompanionHome
      .mockResolvedValueOnce({ ok: false, code: 'BUSY', homeDeviceId: 'laptop', homeName: 'Laptop' })
      .mockResolvedValueOnce({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'carbon', homeName: 'Carbon' });
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
    await screen.findByText('bots.cloud.busyTitle:{"name":"Mia"}');
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.busyStop' }));
    await waitFor(() => expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'desk', {
      whenBusy: 'stop',
      busyHomeDeviceId: 'laptop',
    }));
  });

  // #11999 review (zqchris, P2), unit tier: navigating to another task while waiting for arrival
  // must keep the new route instead of pulling the user back to the old companion, while staying on
  // the originating route still completes navigation even after hand-over unmounts the offline view.
  it('keeps the active route when the user navigates to another task during arrival wait, and still navigates if they stayed', async () => {
    const { RouterProvider, createMemoryRouter } = await import('react-router-dom');
    const runScenario = async (leaveDuringWait: boolean) => {
      h.navigate.mockClear();
      resetCompanionCloudStoreForTests(snapshot('laptop'));
      maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
      maker.getCompanionTranscript.mockResolvedValue({ messages: [] });
      maker.switchCompanionHome.mockResolvedValueOnce({ ok: true });
      let resolveArrival!: (profiles: Array<{ id: string; status: string }>) => void;
      h.ensureLoaded.mockImplementationOnce(() => new Promise((resolve) => { resolveArrival = resolve; }));

      let hideOfflineView: (() => void) | null = null;
      const React = await import('react');
      function Host() {
        const [visible, setVisible] = React.useState(true);
        hideOfflineView = () => setVisible(false);
        return visible
          ? <CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />
          : <div data-testid="handover-unmounted" />;
      }
      const router = createMemoryRouter([
        { path: '/bots/remote/:deviceId/:botId', element: <Host /> },
        { path: '/cc-agent/:sessionId', element: <div data-testid="other-task">Other Task</div> },
      ], { initialEntries: ['/bots/remote/laptop/mia'] });

      render(<RouterProvider router={router} />);
      fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
      await waitFor(() => expect(h.ensureLoaded).toHaveBeenCalledTimes(1));

      if (leaveDuringWait) {
        await act(async () => { await router.navigate('/cc-agent/other-task'); });
        expect(screen.getByTestId('other-task')).toBeTruthy();
      } else {
        // Hand-over flips home to self and unmounts CloudCompanionOfflineView while route stays unchanged.
        act(() => { hideOfflineView?.(); });
        expect(screen.getByTestId('handover-unmounted')).toBeTruthy();
      }

      await act(async () => {
        resetCompanionCloudStoreForTests(snapshot('desk'));
        resolveArrival([{ id: 'mia', status: 'active' }]);
        await Promise.resolve();
        await Promise.resolve();
      });

      if (leaveDuringWait) {
        expect(router.state.location.pathname).toBe('/cc-agent/other-task');
        expect(h.navigate).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
      }
      cleanup();
    };

    await runScenario(true);
    await runScenario(false);
  });
});
