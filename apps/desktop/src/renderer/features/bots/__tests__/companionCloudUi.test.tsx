// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Tooltip } from '@/components/ui/tooltip';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { CompanionCloudActionResult, CompanionCloudSnapshot, CompanionTransferTarget } from '../../../../shared/companionCloud';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  toast: vi.fn(),
  realAttachments: false,
  ensureLoaded: vi.fn(async (): Promise<Array<{ id: string; status: string }>> => []),
  profiles: [] as Array<{ id: string; status: string; sessions?: Array<{ id: string; role: string }> }>,
  devices: [{ deviceId: 'tablet', name: 'Tablet', isSelf: false }],
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }));
vi.mock('react-i18next', async original => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => opts ? `${key}:${JSON.stringify(opts)}` : key }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../BotSessionContentHeader', () => ({ BotSessionContentHeaderRegistration: () => null }));
vi.mock('../BotAvatar', () => ({ BotAvatar: () => <span /> }));
vi.mock('../BotGroupMessageAttachments', async (original) => {
  const actual = await original<typeof import('../BotGroupMessageAttachments')>();
  const { BotGroupMessageAttachments } = actual;
  return {
    ...actual,
    BotGroupMessageAttachments: (props: Parameters<typeof BotGroupMessageAttachments>[0]) => h.realAttachments
      ? <Tooltip.Provider><BotGroupMessageAttachments {...props} /></Tooltip.Provider>
      : <StubAttachments {...props} />,
  };
});

const StubAttachments = ({ attachments }: { attachments: ReadonlyArray<{ name: string; state?: string; url?: string | null }> }) =>
    <ul>{attachments.map((file) => <li key={file.name}>{`${file.name}:${file.state ?? file.url}`}</li>)}</ul>;
vi.mock('../botStore', () => ({ ensureBotProfilesLoaded: h.ensureLoaded, useBotProfiles: () => h.profiles }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => h.devices }));
vi.mock('@/lib/toast', () => ({ toast: { info: h.toast, error: h.toast, success: h.toast } }));

import { CLOUD_ATTACHMENT_LOADS, CloudCompanionOfflineView } from '../CloudCompanionOfflineView';
import { BotHomeComputerSetting, companionArrivedHere, useCompanionHomeSwitch } from '../BotHomeComputerSetting';
import { refreshCompanionCloudSettled, resetCompanionCloudStoreForTests, useCompanionCloud } from '../companionCloudStore';
import { cloudOnlyRemoteBots, cloudRemoteBots, isCloudCompanionRemote, withoutCloudCompanions, withoutShadowedBots } from '../companionCloudPresentation';
import { BotConnectionStatus } from '../BotConnectionStatus';

const maker = {
  chatDisplayCache: vi.fn(),
  getCompanionCloudState: vi.fn(),
  onCompanionCloudChanged: vi.fn((_listener: (payload: CompanionCloudSnapshot | null) => void): (() => void) => () => undefined),
  getCompanionTranscript: vi.fn(),
  getCompanionAttachment: vi.fn(),
  takeOverCompanion: vi.fn(),
  repairCompanionProfile: vi.fn(),
  deleteCompanion: vi.fn(),
  getCompanionHomeChoices: vi.fn(),
  switchCompanionHome: vi.fn(),
};

function expectHomeChange(device = 'bots.cloud.thisComputer') {
  expect(h.toast).toHaveBeenCalledWith('bots.cloud.taskListAfterSwitch', expect.objectContaining({
    title: `bots.cloud.switched:${JSON.stringify({ name: 'Mia', device })}`,
  }));
}

const snapshot = (home: string | null, enabled = true): CompanionCloudSnapshot => ({
  enabled, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
  actors: [{ id: 'a-mia', externalId: 'mia', name: 'Mia', avatar: null, homeDeviceId: home,
    homeDevice: home ? { deviceId: home, name: home === 'desk' ? 'Desk' : 'Laptop', online: false, isSelf: home === 'desk' } : null }],
});

beforeEach(() => {
  h.realAttachments = false;
  setDataOwnerGeneration('test-owner');
  for (const fn of Object.values(maker)) fn.mockReset();
  maker.chatDisplayCache.mockResolvedValue(null);
  maker.onCompanionCloudChanged.mockImplementation(() => () => undefined);
  h.navigate.mockReset();
  h.toast.mockReset();
  h.ensureLoaded.mockReset().mockResolvedValue([{ id: 'local-orphan', status: 'active' }]);
  Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: { maker } });
});
afterEach(() => { cleanup(); });

it('exposes cached homes to the roster before exposing live homes to migration', async () => {
  let publishLive!: (value: CompanionCloudSnapshot) => void;
  maker.chatDisplayCache.mockResolvedValue(snapshot('laptop'));
  maker.getCompanionCloudState.mockImplementation(() => new Promise(resolve => { publishLive = resolve; }));
  function Homes() {
    const roster = useCompanionCloud();
    const verified = useCompanionCloud(true);
    return <>
      <div>roster {roster.actors[0]?.homeDeviceId ?? 'pending'}</div>
      <div>verified {verified.actors[0]?.homeDeviceId ?? 'pending'}</div>
    </>;
  }
  render(<Homes />);
  expect(await screen.findByText('roster laptop')).toBeTruthy();
  expect(screen.getByText('verified pending')).toBeTruthy();
  await act(async () => publishLive(snapshot('desk')));
  expect(screen.getByText('roster desk')).toBeTruthy();
  expect(screen.getByText('verified desk')).toBeTruthy();
  expect(maker.getCompanionCloudState).toHaveBeenCalledTimes(1);
});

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
    expect(withoutShadowedBots([{ id: 'mia' }], snapshot('laptop', false))).toEqual([{ id: 'mia' }]);
  });

  it('keeps cloud companions out of the per-computer Cindy merge', () => {
    expect(withoutCloudCompanions([{ id: 'mia' }, { id: 'ada' }], snapshot('laptop'))).toEqual([{ id: 'ada' }]);
    expect(withoutCloudCompanions([{ id: 'mia' }], snapshot('laptop', false))).toEqual([{ id: 'mia' }]);
  });

  it('lists a companion once, on its main computer, dropping old computers\' cached copies', () => {
    const row = (deviceId: string, id = 'mia', extra: Partial<import('../remoteBotRoster').RemoteBot> = {}) => ({
      id, deviceId, deviceName: deviceId, name: id, avatar: '', avatarColor: 'violet',
      description: '', preview: '', activityAt: 0, sessionId: null, online: false, connectionKnown: true, ...extra,
    });
    expect(cloudRemoteBots(snapshot('laptop'), [row('old-mac'), row('old-mac', 'ada')]).map((bot) => `${bot.deviceId}/${bot.id}`))
      .toEqual(['old-mac/ada', 'laptop/mia']);
    expect(cloudRemoteBots(snapshot('laptop'), [row('old-mac'), row('laptop')]).map((bot) => bot.deviceId)).toEqual(['laptop']);
    expect(cloudRemoteBots(snapshot('desk'), [row('old-mac')])).toEqual([]);
    expect(cloudRemoteBots(snapshot('laptop', false), [row('old-mac')])).toHaveLength(1);
    const deduped = cloudRemoteBots(snapshot('laptop', false), [
      row('old-mac', 'tap', { sessionId: 'sess-shared', online: false, activityAt: 100 }),
      row('new-mini', 'tap', { sessionId: 'sess-shared', online: true, activityAt: 200 }),
      row('old-mac', 'cindy-default', { sessionId: 'sess-old', online: false, activityAt: 100 }),
      row('new-mini', 'cindy-default', { sessionId: 'sess-new', online: true, activityAt: 200 }),
    ]);
    expect(deduped.map((bot) => `${bot.deviceId}/${bot.id}`)).toEqual([
      'new-mini/tap',
      'old-mac/cindy-default',
      'new-mini/cindy-default',
    ]);
    const dualOnline = cloudRemoteBots(snapshot('laptop', false), [
      row('host-a', 'tap', { sessionId: 'sess-shared', online: true, activityAt: 100 }),
      row('host-b', 'tap', { sessionId: 'sess-shared', online: true, activityAt: 200 }),
    ]);
    expect(dualOnline.map((bot) => `${bot.deviceId}/${bot.id}`)).toEqual([
      'host-a/tap',
      'host-b/tap',
    ]);
  });

  it('does not announce an unreachable main computer in the row status, like IM', () => {
    const { container } = render(<><BotConnectionStatus inline online={false} quiet deviceName="Laptop" /><BotConnectionStatus online={false} quiet /></>);
    expect(container.textContent).toBe('Laptop');
    expect(container.querySelector('[title]')?.getAttribute('title')).toBe('Laptop');
    expect(container.querySelectorAll('span')).toHaveLength(1);
  });
});

describe('CloudCompanionOfflineView', () => {
  it('offers model settings after a model error before the local recovery snapshot arrives', async () => {
    const cloud = snapshot('laptop');
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    maker.getCompanionTranscript.mockResolvedValue({ messages: [] });
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'MODEL_UNAVAILABLE' });
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
    expect(await screen.findByText(/^bots.cloud.modelSetupHint/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.model.openSettings' }));
    expect(h.navigate).toHaveBeenCalledWith('/settings?tab=model-groups&section=buddies');
  });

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
    expect(h.toast).not.toHaveBeenCalled();
  });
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
    setDataOwnerGeneration('other');
    await act(async () => resolve({ ok: true, draft: { token: 'obsolete', fields: [{ field: 'identitySource', source: 'private old account text', maxLength: 12000 }] } }));
    expect(screen.queryByDisplayValue('private old account text')).toBeNull();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('shows the permanent source rejection and retries without losing the cloud conversation', async () => {
    const failure = { field: 'identitySource' as const, maxLength: 12000 };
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
  const renderView = () => render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);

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

  it('reopens an evicted file once on demand, but never for an old owner', async () => {
    h.realAttachments = true;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-companion-click-'));
    const filePath = path.join(directory, 'report.html');
    const reopened = path.join(directory, 'reopened.html');
    const descriptor = { id: 'media-1', name: 'report.html', category: 'file', mimeType: 'text/html', size: 6, url: null, path: filePath };
    const openFileInBrowser = vi.fn(async (file: string) => {
      await fs.access(file);
      return { success: true };
    });
    const statPath = vi.fn(async (file: string) => ({ kind: await fs.stat(file).then(() => 'file', () => 'missing') }));
    Object.assign(window.electronAPI, { openFileInBrowser, fsBrowse: { statPath } });
    maker.getCompanionTranscript.mockResolvedValue({ messages: [
      { id: 'old', seq: '1', role: 'user', text: 'old message', createdAt: 1, attachments: [{ mediaId: 'media-1', name: 'report.html' }] },
    ] });
    const fetchDone = Promise.withResolvers<void>();
    maker.getCompanionAttachment.mockResolvedValueOnce(descriptor).mockImplementationOnce(async () => {
      try {
        await fs.writeFile(reopened, 'report');
        return { ...descriptor, path: reopened };
      } finally { fetchDone.resolve(); }
    });
    try {
      await fs.writeFile(filePath, 'report');
      renderView();
      const button = await screen.findByRole('button', { name: 'report.html' });
      await fs.unlink(filePath);
      fireEvent.scroll(screen.getByText('old message').closest('article')!);
      expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(1);
      fireEvent.click(button);
      await waitFor(() => expect(openFileInBrowser).toHaveBeenCalledWith(reopened));
      expect(statPath).toHaveBeenCalledExactlyOnceWith(filePath);
      expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
      await fs.unlink(reopened);
      setDataOwnerGeneration(getDataOwnerGeneration().dataOwnerId);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'report.html' })); });
      expect(openFileInBrowser).toHaveBeenCalledTimes(1);
      expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      if (maker.getCompanionAttachment.mock.calls.length > 1) await fetchDone.promise;
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('recovers a failed local image once without looping on another load error', async () => {
    h.realAttachments = true;
    maker.getCompanionTranscript.mockResolvedValue({ messages: [
      { id: 'old', seq: '1', role: 'user', text: '', createdAt: 1, attachments: [{ mediaId: 'media-1', name: 'cat.png' }] },
    ] });
    maker.getCompanionAttachment.mockResolvedValue({ id: 'media-1', name: 'cat.png', category: 'image', mimeType: 'image/png',
      size: 3, url: 'xdt-file://local/?path=%2Ftmp%2Fcat.png', path: null });
    renderView();
    const initial = await screen.findByAltText('cat.png', {}, { timeout: 2000 });
    await act(async () => { fireEvent.error(initial); });
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
    const restored = await screen.findByAltText('cat.png');
    expect(restored).not.toBe(initial);
    await act(async () => { fireEvent.error(restored); });
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
  });

  const imageAttachment = { id: 'media-1', name: 'cat.png', category: 'image', mimeType: 'image/png',
    size: 3, url: 'xdt-file://local/?path=%2Ftmp%2Fcat.png', path: null };
  const restagedImage = { ...imageAttachment, url: 'xdt-file://local/?path=%2Ftmp%2Frestaged%2Fcat.png' };
  const showImageMessage = (attachment = imageAttachment, withSession = false) => {
    h.realAttachments = true;
    maker.getCompanionTranscript.mockResolvedValue({ messages: [
      { id: 'old', seq: '1', role: 'user', text: '', createdAt: 1, attachments: [{ mediaId: 'media-1', name: 'cat.png' }] },
    ] });
    maker.getCompanionAttachment.mockResolvedValueOnce(attachment);
    if (withSession) {
      render(<ChatSessionFileProvider value={{ sessionId: 'preview-attachment-fixture', workingDir: '/fixture', origin: { kind: 'local' } }}>
        <CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />
      </ChatSessionFileProvider>);
    } else renderView();
    return screen.findByAltText('cat.png');
  };

  it.each([
    ['chat.shareImage.download', 'saveMediaAs', { url: restagedImage.url }],
    ['chat.media.copyImage', 'copyMediaToClipboard', { filePath: '/tmp/restaged/cat.png' }],
    ['chat.media.revealImage', 'showItemInFolder', { filePath: '/tmp/restaged/cat.png' }],
  ])('recovers an evicted image for its %s menu action', async (label, method, params) => {
    const action = vi.fn(async () => ({ success: true, canceled: false }));
    const statPath = vi.fn(async () => ({ kind: 'missing' }));
    Object.assign(window.electronAPI, { [method]: action, fsBrowse: { statPath } });
    maker.getCompanionAttachment.mockResolvedValue(restagedImage);
    const image = await showImageMessage();
    fireEvent.load(image);
    fireEvent.contextMenu(image);
    const item = await screen.findByRole('menuitem', { name: label });
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(1);
    fireEvent.click(item);
    await waitFor(() => expect(action).toHaveBeenCalledWith(params));
    expect(statPath).toHaveBeenCalledExactlyOnceWith('/tmp/cat.png');
    expect(action).toHaveBeenCalledTimes(1);
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
  });

  it('allows a new user retry after temporarily failing to recover an evicted image', async () => {
    const image = await showImageMessage();
    maker.getCompanionAttachment.mockRejectedValueOnce(new Error('temporarily offline')).mockResolvedValue(restagedImage);
    await act(async () => { fireEvent.error(image); });
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    const remounted = await screen.findByAltText('cat.png');
    await act(async () => { fireEvent.error(remounted); });
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry: cat.png' }));
    expect((await screen.findByAltText('cat.png')).getAttribute('src')).toBe(restagedImage.url);
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['chat.media.copyImage', 'copyMediaToClipboard'],
    ['chat.media.revealImage', 'showItemInFolder'],
    ['chat.media.saveAs', 'saveMediaAs'],
    ['chat.media.openWithApp', 'openMediaWithDefaultApp'],
    ['chat.media.sendToChat', 'cacheMediaForSession'],
  ])('recovers an evicted companion image for its fullscreen %s action', async (label, method) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-companion-preview-'));
    const original = path.join(directory, 'original.png');
    const fresh = path.join(directory, 'fresh.png');
    const url = (filePath: string) => 'xdt-file://local/?path=' + encodeURIComponent(filePath);
    const statPath = vi.fn(async (filePath: string) => ({ kind: await fs.stat(filePath).then(() => 'file', () => 'missing') }));
    const action = vi.fn(async (params: { url?: string; filePath?: string }) => {
      const selected = params.filePath ?? new URL(params.url!).searchParams.get('path')!;
      return { path: selected, bytes: await fs.readFile(selected, 'utf8').catch(() => null), success: true, canceled: true,
        name: 'cat.png', ext: '.png', size: 15, mimeType: 'image/png', url: 'xdt-image://fixture/cat.png' };
    });
    Object.assign(window.electronAPI, { fsBrowse: { statPath }, [method]: action });
    try {
      await fs.writeFile(original, 'original pixels');
      const initial = await showImageMessage({ ...imageAttachment, url: url(original) }, method === 'cacheMediaForSession');
      maker.getCompanionAttachment.mockImplementation(async () => {
        await fs.writeFile(fresh, 'restaged pixels');
        return { ...imageAttachment, url: url(fresh) };
      });
      fireEvent.load(initial);
      fireEvent.click(initial);
      const preview = await waitFor(() => {
        const image = document.querySelector<HTMLImageElement>('[data-lightbox-layer] img');
        expect(image).not.toBeNull();
        return image!;
      });
      fireEvent.load(preview);
      expect(statPath).toHaveBeenCalledExactlyOnceWith(original);
      expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(1);
      await fs.unlink(original);

      fireEvent.contextMenu(preview, { clientX: 23, clientY: 25 });
      fireEvent.click(await screen.findByRole('menuitem', { name: label }));
      await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
      const result = await action.mock.results[0]!.value;
      expect(result).toMatchObject({ path: fresh, bytes: 'restaged pixels' });
      expect(statPath).toHaveBeenNthCalledWith(2, original);
      expect(statPath).toHaveBeenCalledTimes(2);
      expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      await Promise.allSettled([...maker.getCompanionAttachment.mock.results, ...action.mock.results].map(result => result.value));
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each(([
    ['chat.media.copyImage', 'copyMediaToClipboard'],
    ['chat.media.revealImage', 'showItemInFolder'],
    ['chat.media.saveAs', 'saveMediaAs'],
  ] as const).flatMap(([label, method]) => [
    [label, 'current', method],
    [label, 'changed', method],
  ] as const))('resolves the paged companion image for %s under a %s owner generation', async (label, owner, method) => {
    h.realAttachments = true;
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-companion-gallery-'));
    const firstPath = path.join(directory, 'cat.png');
    const secondPath = path.join(directory, 'dog.png');
    const freshPath = path.join(directory, 'restaged.png');
    const url = (filePath: string) => 'xdt-file://local/?path=' + encodeURIComponent(filePath);
    const first = { ...imageAttachment, url: url(firstPath) };
    const second = { ...imageAttachment, id: 'media-2', name: 'dog.png', url: url(secondPath) };
    const statPath = vi.fn(async (filePath: string) => ({ kind: await fs.stat(filePath).then(() => 'file', () => 'missing') }));
    const action = vi.fn(async (_params: { url?: string; filePath?: string }) => ({ success: true, canceled: true }));
    Object.assign(window.electronAPI, { fsBrowse: { statPath }, [method]: action });
    maker.getCompanionTranscript.mockResolvedValue({ messages: [{
      id: 'gallery', seq: '1', role: 'user', text: '', createdAt: 1,
      attachments: [first, second].map(({ id, name }) => ({ mediaId: id, name })),
    }] });
    maker.getCompanionAttachment.mockImplementation(async (_bot: string, mediaId: string) => mediaId === first.id ? first : second);
    const previewImage = (src: string) => waitFor(() => {
      const image = document.querySelector<HTMLImageElement>('[data-lightbox-layer] img');
      expect(image?.getAttribute('src')).toContain(src);
      return image!;
    });
    try {
      await Promise.all([fs.writeFile(firstPath, 'cat'), fs.writeFile(secondPath, 'dog')]);
      renderView();
      const thumbnail = await screen.findByAltText(first.name);
      await screen.findByAltText(second.name);
      fireEvent.load(thumbnail);
      fireEvent.click(thumbnail);
      fireEvent.load(await previewImage(first.url));
      fireEvent.keyDown(document, { key: 'ArrowRight' });
      const preview = await previewImage(second.url);
      fireEvent.load(preview);
      expect(statPath).toHaveBeenCalledExactlyOnceWith(firstPath);
      expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
      statPath.mockClear();
      maker.getCompanionAttachment.mockClear();
      await fs.unlink(secondPath);
      maker.getCompanionAttachment.mockImplementation(async (_bot: string, mediaId: string) => {
        if (mediaId !== second.id) throw new Error('Wrong gallery attachment');
        await fs.writeFile(freshPath, 'restaged dog');
        return { ...second, url: url(freshPath) };
      });

      if (owner === 'changed') setDataOwnerGeneration(getDataOwnerGeneration().dataOwnerId);
      expect(preview.isConnected).toBe(true);
      fireEvent.contextMenu(preview, { clientX: 23, clientY: 25 });
      const item = await screen.findByRole('menuitem', { name: label });
      await act(async () => { fireEvent.click(item); });
      if (owner === 'changed') {
        expect(action).not.toHaveBeenCalled();
        expect(statPath).not.toHaveBeenCalled();
        expect(maker.getCompanionAttachment).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(action).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(
          method === 'saveMediaAs' ? { url: url(freshPath) } : { filePath: freshPath },
        )));
        expect(statPath).toHaveBeenCalledExactlyOnceWith(secondPath);
        expect(maker.getCompanionAttachment).toHaveBeenCalledExactlyOnceWith('mia', second.id);
      }
    } finally {
      cleanup();
      await Promise.allSettled([...statPath.mock.results, ...maker.getCompanionAttachment.mock.results, ...action.mock.results].map(result => result.value));
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['current', 'paged', 'paged back', 'closed', 'unmounted', 'owner changed'] as const)(
    'recovers a gallery image only on explicit retry and discards late results when %s', async (outcome) => {
      h.realAttachments = true;
      const first = imageAttachment;
      const second = { ...imageAttachment, id: 'media-2', name: 'dog.png', url: 'xdt-file://local/?path=%2Ftmp%2Fdog.png' };
      const recovered = { ...second, url: 'xdt-file://local/?path=%2Ftmp%2Frestaged%2Fdog.png' };
      const statPath = vi.fn().mockResolvedValue({ kind: 'file' });
      Object.assign(window.electronAPI, { fsBrowse: { statPath } });
      maker.getCompanionTranscript.mockResolvedValue({ messages: [{
        id: 'gallery', seq: '1', role: 'user', text: '', createdAt: 1,
        attachments: [first, second].map(({ id, name }) => ({ mediaId: id, name })),
      }] });
      maker.getCompanionAttachment.mockImplementation(async (_bot: string, mediaId: string) => mediaId === first.id ? first : second);
      const pending = Promise.withResolvers<typeof recovered>();
      const getPreview = () => document.querySelector<HTMLImageElement>('[data-lightbox-layer] img');
      const expectPreview = (url: string) => expect(getPreview()?.getAttribute('src')).toBe(url);
      try {
        const view = renderView();
        const thumbnail = await screen.findByAltText(first.name);
        await screen.findByAltText(second.name);
        fireEvent.load(thumbnail);
        fireEvent.click(thumbnail);
        await waitFor(() => expectPreview(first.url));
        fireEvent.load(getPreview()!);
        expect(statPath).toHaveBeenCalledTimes(1);
        expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2);
        statPath.mockReset().mockResolvedValue({ kind: 'missing' });
        maker.getCompanionAttachment.mockReset().mockReturnValue(pending.promise);

        fireEvent.keyDown(document, { key: 'ArrowRight' });
        expectPreview(second.url);
        fireEvent.error(getPreview()!);
        const retry = screen.getByRole('button', { name: 'attachmentPreview.retry' });
        expect(statPath).not.toHaveBeenCalled();
        expect(maker.getCompanionAttachment).not.toHaveBeenCalled();
        fireEvent.click(retry);
        await waitFor(() => expect(maker.getCompanionAttachment).toHaveBeenCalledExactlyOnceWith('mia', second.id));
        expect(statPath).toHaveBeenCalledExactlyOnceWith('/tmp/dog.png');

        if (outcome === 'paged' || outcome === 'paged back') fireEvent.keyDown(document, { key: 'ArrowLeft' });
        if (outcome === 'paged back') fireEvent.keyDown(document, { key: 'ArrowRight' });
        if (outcome === 'unmounted') view.unmount();
        if (outcome === 'owner changed') setDataOwnerGeneration(getDataOwnerGeneration().dataOwnerId);
        await act(async () => {
          if (outcome === 'closed') fireEvent.keyDown(document, { key: 'Escape' });
          pending.resolve(recovered);
        });

        if (outcome === 'current') {
          expectPreview(recovered.url);
          expect(screen.queryByRole('button', { name: 'attachmentPreview.retry' })).toBeNull();
        } else if (outcome === 'unmounted') {
          expect(getPreview()).toBeNull();
        } else if (outcome === 'closed') {
          expectPreview(second.url);
          await waitFor(() => expect(getPreview()).toBeNull());
        } else {
          expectPreview(outcome === 'paged' ? first.url : second.url);
        }
        expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(1);
        expect(h.toast).not.toHaveBeenCalled();
      } finally {
        pending.resolve(recovered);
        await Promise.allSettled(maker.getCompanionAttachment.mock.results.map(result => result.value));
      }
    },
  );

  it.each(['resolves', 'rejects'])('silently drops an image action when recovery %s after unmount', async (outcome) => {
    const open = vi.fn();
    const statPath = vi.fn().mockResolvedValueOnce({ kind: 'file' }).mockResolvedValue({ kind: 'missing' });
    Object.assign(window.electronAPI, { fsBrowse: { statPath }, saveMediaAs: open });
    const image = await showImageMessage();
    const pending = Promise.withResolvers<typeof restagedImage>();
    maker.getCompanionAttachment.mockReturnValueOnce(pending.promise);
    fireEvent.click(image);
    const preview = await waitFor(() => {
      const element = document.querySelector<HTMLImageElement>('[data-lightbox-layer] img');
      expect(element).not.toBeNull();
      return element!;
    });
    fireEvent.load(preview);
    fireEvent.contextMenu(preview, { clientX: 23, clientY: 25 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.media.saveAs' }));
    await waitFor(() => expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(2));
    cleanup();
    await act(async () => {
      if (outcome === 'resolves') pending.resolve(restagedImage);
      else pending.reject(new Error('fixture temporarily offline'));
    });
    expect(open).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('remounts a readable embedded companion image when its display is retried', async () => {
    h.realAttachments = true;
    const url = 'cindy-media://blobs/embedded-cat.png';
    const readCachedImageAsBase64 = vi.fn(async () => ({ base64: 'YWJj', mimeType: 'image/png' }));
    Object.assign(window.electronAPI, { readCachedImageAsBase64 });
    maker.getCompanionTranscript.mockResolvedValue({ messages: [
      { id: 'old', seq: '1', role: 'user', text: '', createdAt: 1, attachments: [{ mediaId: 'media-1', name: 'cat.png' }] },
    ] });
    maker.getCompanionAttachment.mockResolvedValue({ id: 'media-1', name: 'cat.png', category: 'image',
      mimeType: 'image/png', size: 3, url, path: null });
    renderView();
    const initial = await screen.findByAltText('cat.png');
    fireEvent.error(initial);
    const retry = await screen.findByRole('button', { name: 'commonUi.retry: cat.png' });
    expect(readCachedImageAsBase64).toHaveBeenCalledExactlyOnceWith({ url });
    fireEvent.click(retry);
    const remounted = await screen.findByAltText('cat.png');
    expect(remounted).not.toBe(initial);
    expect(remounted.getAttribute('src')).toBe(url);
    expect(maker.getCompanionAttachment).toHaveBeenCalledTimes(1);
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

  it('continues on this computer and opens the local companion', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    let finish!: (value: unknown) => void;
    maker.takeOverCompanion.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(screen.getByText('bots.cloud.takingOver:{"name":"Mia"}')).toBeTruthy());
    expect(h.toast).not.toHaveBeenCalled();
    await act(async () => { finish({ ok: true }); });
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    expectHomeChange();
    expect(maker.takeOverCompanion).toHaveBeenCalledWith('mia');
    expect(h.ensureLoaded).toHaveBeenCalledWith(true);
  });

  it('follows the companion when another computer already continued', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'tablet' });
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/remote/tablet/mia'));
    expect(h.toast).toHaveBeenCalledWith('bots.cloud.takeOverConflict:{"name":"Mia","device":"Tablet"}');
  });

  it.each([false, true])('opens the absent local Cindy settings only when chosen (profile recovery: %s)', async recovering => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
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
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId });
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await screen.findByText('bots.cloud.localCindyConflict:{"name":"Mia"}');
    expect(screen.queryByRole('button', { name: 'bots.cloud.localCindyConflictAction' })).toBeNull();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it.each(['already demoted', 'demoted during profile read'])('respects settings eligibility when the conflict is %s', async boundary => {
    const cloud = snapshot('laptop');
    if (boundary === 'already demoted') cloud.demotedBotIds = ['local-orphan'];
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    let finish!: (rows: Array<{ id: string; status: string }>) => void;
    h.ensureLoaded.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderView();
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
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    let finish!: (rows: Array<{ id: string; status: string }>) => void;
    h.ensureLoaded.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
    if (boundary === 'unmount') view.unmount();
    else setDataOwnerGeneration('next-owner');
    await act(async () => finish([{ id: 'local-orphan', status: 'active' }]));
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it.each(['peer', 'host'] as const)('shows the unknown result of a take-over without replaying it (%s)', async boundary => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    if (boundary === 'peer') maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'REMOTE_RESULT_UNKNOWN' });
    else maker.takeOverCompanion.mockRejectedValue(new Error('[RESULT_UNKNOWN] Receipt lost'));
    renderView();
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText(/bots.cloud.operationResultUnknown/)).toBeTruthy();
    expect(maker.takeOverCompanion).toHaveBeenCalledTimes(1);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('explains a failed take-over inline and lets the user try again', async () => {
    maker.getCompanionTranscript.mockResolvedValue(page);
    maker.takeOverCompanion.mockResolvedValueOnce({ ok: false, code: 'OFFLINE' }).mockResolvedValueOnce({ ok: true });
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
    expectHomeChange('Laptop');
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
    h.ensureLoaded.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(arrived);
      return [{ id: 'mia', status: 'active' }];
    });
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith(rejected ? '/bots/remote/desk/mia' : '/bots/mia'));
    if (rejected) {
      expect(screen.getByRole('alert').textContent).toContain('bots.cloud.profileIdentityTooLong');
      expect(h.toast).not.toHaveBeenCalledWith('bots.cloud.taskListAfterSwitch', expect.anything());
    } else {
      expectHomeChange();
    }
    expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', 'desk', undefined);
  });

  it.each(['drawer closed', 'already active', 'sync disabled'])('handles model setup after online handover (%s)', async scenario => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'remote', targets: [thisComputer] });
    const waiting = snapshot('desk');
    waiting.enabled = scenario !== 'sync disabled';
    waiting.demotedBotIds = scenario === 'already active' ? [] : ['mia'];
    waiting.actors[0]!.needsModelSetup = true;
    const drawer = show(snapshot('laptop'));
    maker.switchCompanionHome.mockImplementation(async () => {
      resetCompanionCloudStoreForTests(waiting);
      if (scenario === 'drawer closed') drawer.unmount();
      return { ok: true };
    });
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchHere'));
    const confirm = await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' });
    vi.useFakeTimers();
    try {
      h.ensureLoaded.mockResolvedValue([{ id: 'mia', status: 'active' }]);
      maker.getCompanionCloudState.mockResolvedValue(waiting);
      fireEvent.click(confirm);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      if (scenario === 'sync disabled') {
        expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('bots.cloud.arrivingLater'));
        expect(h.navigate).not.toHaveBeenCalled();
        return;
      }
      expect(h.toast).not.toHaveBeenCalledWith(expect.stringContaining('bots.cloud.arrivingLater'));
      expect(h.ensureLoaded).toHaveBeenCalledTimes(1);
      if (scenario === 'already active') {
        expect(h.navigate).toHaveBeenCalledWith('/bots/mia');
        return;
      }
      expect(h.toast).toHaveBeenCalledWith('bots.cloud.modelSetupHint', {
        action: { label: 'bots.model.openSettings', onClick: expect.any(Function) },
      });
      h.toast.mock.calls.at(-1)?.[1].action.onClick();
      expect(h.navigate).toHaveBeenCalledWith('/settings?tab=model-groups&section=buddies');
    } finally { vi.useRealTimers(); }
  });

  it('explains when the main computer runs an older Cindy', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'unavailable', reason: 'HOME_OUTDATED', targets: [] });
    show(snapshot('laptop'));
    openMenu();
    expect(await screen.findByText('bots.cloud.homeOutdated:{"name":"Mia","device":"Laptop"}')).toBeTruthy();
  });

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

  const thisComputer = { deviceId: 'desk', name: 'Desk', isSelf: true, online: true };

  it('explains why the old computer is still needed for its task list after switching back', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'takeOver', targets: [thisComputer] });
    maker.switchCompanionHome.mockResolvedValue({ ok: true });
    show(snapshot('laptop'));
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchHere'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('desk'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
    await waitFor(() => expect(screen.getByTestId('bot-home-computer-row').textContent).toContain('bots.cloud.thisComputer'));
    expect(screen.getByText('bots.cloud.taskListAfterSwitch')).toBeTruthy();
    expectHomeChange();
  });

  it('offers model settings inline when taking over from an offline home', async () => {
    maker.getCompanionHomeChoices.mockResolvedValue({ homeDeviceId: 'laptop', mode: 'takeOver', targets: [thisComputer] });
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'MODEL_UNAVAILABLE' });
    show(snapshot('laptop'));
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchHere'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"bots.cloud.thisComputer"}' }));
    expect((await screen.findByRole('alert')).textContent).toContain('bots.cloud.modelSetupHint');
    expect(maker.switchCompanionHome).toHaveBeenCalledWith('mia', 'desk', undefined);
    fireEvent.click(screen.getByRole('button', { name: 'bots.model.openSettings' }));
    expect(h.navigate).toHaveBeenCalledWith('/settings?tab=model-groups&section=buddies');
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchHere'));
    expect(screen.queryByRole('button', { name: 'bots.model.openSettings' })).toBeNull();
  });

  it('opens model settings from the glance popover failure toast for the same account', async () => {
    const cloud = snapshot('laptop');
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    maker.switchCompanionHome.mockResolvedValue({ ok: false, code: 'MODEL_UNAVAILABLE' });
    function GlanceSwitch() {
      const state = useCompanionHomeSwitch(bot, 'toast');
      return <button onClick={() => void state.confirm(thisComputer)}>Move Cindy</button>;
    }
    render(<GlanceSwitch />);
    fireEvent.click(screen.getByText('Move Cindy'));
    await waitFor(() => expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('bots.cloud.modelSetupHint'), {
      action: expect.objectContaining({ label: 'bots.model.openSettings' }),
    }));
    const action = h.toast.mock.calls.at(-1)?.[1].action;
    action.onClick();
    expect(h.navigate).toHaveBeenCalledWith('/settings?tab=model-groups&section=buddies');
    h.navigate.mockClear();
    setDataOwnerGeneration('next-owner');
    action.onClick();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  const skill = { slug: 'research-paper-writing', bodyBytes: 71_560 };
  it.each([
    { target: laptop, code: 'OFFLINE', key: 'switchOffline' },
    { target: laptop, code: 'FAILED', key: 'switchFailed' },
    { target: cloud, code: 'TARGET_OUTDATED', key: 'projectMoveRefused' },
    { target: laptop, code: 'TARGET_OUTDATED', key: 'targetOutdated' },
    { target: cloud, code: 'SKILL_TARGET_OUTDATED', key: 'skillTargetOutdated' },
    { target: laptop, code: 'SKILL_TARGET_OUTDATED', key: 'desktopSkillTargetOutdated' },
    { target: cloud, code: 'SKILL_TARGET_OUTDATED', key: 'skillTargetOutdated', oversizedSkill: skill },
    { target: laptop, code: 'SKILL_TARGET_OUTDATED', key: 'desktopSkillTargetOutdated', oversizedSkill: skill },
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
    maker.switchCompanionHome.mockResolvedValueOnce({ ok: false, code: 'BUSY' }).mockResolvedValueOnce({ ok: true });
    show(snapshot('desk'));
    openMenu();
    fireEvent.click(await screen.findByText('bots.cloud.switchTo:{"device":"Laptop"}'));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.switchAction:{"device":"Laptop"}' }));
    await screen.findByText('bots.cloud.busyDescription:{"name":"Mia","device":"Laptop"}');
    fireEvent.click(screen.getByRole('button', { name: `bots.cloud.${button}` }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/remote/laptop/mia'));
    expect(maker.switchCompanionHome).toHaveBeenLastCalledWith('mia', 'laptop', { whenBusy });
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
  it('keeps a persisted demotion when a cached roster still shows the previous home', async () => {
    const { renderHook } = await import('@testing-library/react');
    resetCompanionCloudStoreForTests(snapshot('desk'));
    maker.getCompanionCloudState.mockResolvedValue({ enabled: false, selfDeviceId: null, humanActorId: null,
      actors: [], demotedBotIds: ['mia'] });
    const { result } = renderHook(() => useCompanionCloud());
    await waitFor(() => expect(result.current.demotedBotIds).toEqual(['mia']));
    expect(result.current.actors[0]?.externalId).toBe('mia');
  });

  it('re-reads the Host roster on invalidation and keeps the displayed roster while it waits', async () => {
    const { renderHook } = await import('@testing-library/react');
    resetCompanionCloudStoreForTests(snapshot('desk'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('desk'));
    let invalidate = () => {};
    maker.onCompanionCloudChanged.mockImplementation(listener => {
      invalidate = () => listener(null);
      return () => undefined;
    });
    const { result } = renderHook(() => useCompanionCloud());
    await act(() => refreshCompanionCloudSettled());
    expect(maker.getCompanionCloudState).toHaveBeenCalledTimes(1);
    const next = Promise.withResolvers<CompanionCloudSnapshot>();
    maker.getCompanionCloudState.mockReturnValueOnce(next.promise);
    act(invalidate);
    await waitFor(() => expect(maker.getCompanionCloudState).toHaveBeenCalledTimes(2));
    expect(result.current.actors[0]?.homeDeviceId).toBe('desk');
    await act(async () => next.resolve(snapshot('laptop')));
    expect(result.current.actors[0]?.homeDeviceId).toBe('laptop');
  });

  it('coalesces eight invalidations during a roster read into exactly one follow-up', async () => {
    const { renderHook } = await import('@testing-library/react');
    resetCompanionCloudStoreForTests(snapshot('desk'));
    let invalidate = () => {};
    maker.onCompanionCloudChanged.mockImplementation(listener => {
      invalidate = () => listener(null);
      return () => undefined;
    });
    const first = Promise.withResolvers<CompanionCloudSnapshot>();
    const next = Promise.withResolvers<CompanionCloudSnapshot>();
    maker.getCompanionCloudState.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const { result } = renderHook(() => useCompanionCloud());
    await waitFor(() => expect(maker.getCompanionCloudState).toHaveBeenCalledTimes(1));
    await act(async () => { for (let index = 0; index < 8; index++) invalidate(); });
    expect(maker.getCompanionCloudState).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(snapshot('outdated')));
    expect(maker.getCompanionCloudState).toHaveBeenCalledTimes(2);
    expect(result.current.actors[0]?.homeDeviceId).toBe('desk');
    await act(async () => next.resolve(snapshot('laptop')));
    expect(result.current.actors[0]?.homeDeviceId).toBe('laptop');
  });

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
  it.each(['canonical', 'routine'])('offers recovery for the rejected local %s task without taking over or forwarding its input', async role => {
    const { RejectedCompanionSessionBanner } = await import('../CompanionShadowBanner');
    const cloud = snapshot('laptop');
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    h.profiles = [{ id: 'mia', status: 'active', sessions: [{ id: 'old-chat', role }, { id: 'delegated', role: 'delegation' }] }];
    try {
      const view = render(<RejectedCompanionSessionBanner sessionId="unrelated" />);
      expect(view.queryByTestId('companion-shadow-banner')).toBeNull();
      view.rerender(<RejectedCompanionSessionBanner sessionId="delegated" />);
      expect(view.queryByTestId('companion-shadow-banner')).toBeNull();
      view.rerender(<RejectedCompanionSessionBanner sessionId="old-chat" />);
      expect(view.getByText('bots.cloud.continueHere')).toBeTruthy();
      fireEvent.click(view.getByText(/bots.cloud.openOnHome/));
      expect(h.navigate).toHaveBeenCalledExactlyOnceWith('/bots/remote/laptop/mia');
      expect(maker.takeOverCompanion).not.toHaveBeenCalled();
    } finally {
      h.profiles = [];
    }
  });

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
    fireEvent.click(screen.getByRole('button', { name: 'bots.model.openSettings' }));
    expect(h.navigate).toHaveBeenCalledWith('/settings?tab=model-groups&section=buddies');
    expect(maker.takeOverCompanion).toHaveBeenCalledTimes(1);
    act(() => resetCompanionCloudStoreForTests(cloud));
    expect(screen.getByText('bots.cloud.localRestorePendingTitle')).toBeTruthy();
    expect(screen.getByText('bots.cloud.localRestorePendingHint')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /bots.cloud.openOnHome/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.model.openSettings' })).toBeNull();
  });

  it('shows local restore pending copy instead of running on self when homeDeviceId is this computer', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    const cloud = snapshot('desk');
    cloud.demotedBotIds = ['mia'];
    resetCompanionCloudStoreForTests(cloud);
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    expect(screen.getByText('bots.cloud.localRestorePendingTitle')).toBeTruthy();
    expect(screen.getByText('bots.cloud.localRestorePendingHint')).toBeTruthy();
    expect(screen.queryByText(/bots.cloud.shadowTitle/)).toBeNull();
    expect(screen.queryByRole('button', { name: /bots.cloud.openOnHome/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.cloud.continueHere' })).toBeTruthy();
  });

  it('surfaces model setup guidance on explicit MODEL_UNAVAILABLE and clears it when needsModelSetup clears or home moves', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    const cloud = snapshot('desk');
    cloud.demotedBotIds = ['mia'];
    const needsSetupCloud = { ...cloud, actors: cloud.actors.map(actor => ({ ...actor, needsModelSetup: true })) };
    resetCompanionCloudStoreForTests(needsSetupCloud);
    maker.getCompanionCloudState.mockResolvedValue(needsSetupCloud);
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'MODEL_UNAVAILABLE' });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.modelSetupHint')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.model.openSettings' }));
    expect(h.navigate).toHaveBeenCalledWith('/settings?tab=model-groups&section=buddies');
    act(() => resetCompanionCloudStoreForTests(cloud));
    expect(screen.getByText('bots.cloud.localRestorePendingHint')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.model.openSettings' })).toBeNull();
    maker.getCompanionCloudState.mockResolvedValue(cloud);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.modelSetupHint')).toBeTruthy();
    act(() => resetCompanionCloudStoreForTests(snapshot('laptop')));
    expect(screen.getByText('bots.cloud.shadowTitle:{"device":"Laptop"}')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.model.openSettings' })).toBeNull();
  });

  it.each([
    { before: 'desk', after: 'laptop', replaceActor: false, showSettings: false },
    { before: 'desk', after: 'desk', replaceActor: true, showSettings: false },
    { before: 'laptop', after: 'desk', replaceActor: false, showSettings: true },
  ])('scopes a pending model failure to the current home and actor ($before to $after, replaced: $replaceActor)', async ({
    before, after, replaceActor, showSettings,
  }) => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    const initial = snapshot(before);
    const next = snapshot(after);
    if (replaceActor) next.actors[0]!.id = 'replacement';
    resetCompanionCloudStoreForTests(initial);
    maker.getCompanionCloudState.mockResolvedValue(initial);
    let finish!: (result: CompanionCloudActionResult) => void;
    maker.takeOverCompanion.mockImplementation(() => new Promise<CompanionCloudActionResult>(resolve => { finish = resolve; }));
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.continueHere' }));
    maker.getCompanionCloudState.mockResolvedValue(next);
    act(() => resetCompanionCloudStoreForTests(next));
    await act(async () => finish({ ok: false, code: 'MODEL_UNAVAILABLE' }));
    expect(Boolean(screen.queryByRole('button', { name: 'bots.model.openSettings' }))).toBe(showSettings);
    expect(Boolean(screen.queryByText('bots.cloud.modelSetupHint'))).toBe(showSettings);
  });

  it('explains the local Cindy conflict on the shadowed copy', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.takeOverCompanion.mockResolvedValue({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-orphan', conflictingDeviceId: 'desk' });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.localCindyConflict:{"name":"Mia"}')).toBeTruthy();
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.localCindyConflictAction' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/local-orphan?settings=1'));
  });

  it('opens the companion on its main computer or takes it over here', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.takeOverCompanion.mockResolvedValue({ ok: true });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    expect(screen.getByText('bots.cloud.shadowTitle:{"device":"Laptop"}')).toBeTruthy();
    fireEvent.click(screen.getByText('bots.cloud.openOnHome:{"device":"Laptop"}'));
    expect(h.navigate).toHaveBeenCalledWith('/bots/remote/laptop/mia');
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    await waitFor(() => expect(maker.takeOverCompanion).toHaveBeenCalledWith('mia'));
    await waitFor(() => expect(h.ensureLoaded).toHaveBeenCalledWith(true));
    expectHomeChange();
  });

  it('asks for confirmation on PROFILE_SNAPSHOT_MISSING and retries with allowMissingProfile', async () => {
    const { CompanionShadowBanner } = await import('../CompanionShadowBanner');
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.takeOverCompanion
      .mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' })
      .mockResolvedValueOnce({ ok: true });
    render(<CompanionShadowBanner botId="mia" name="Mia" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.missingProfileTitle:{"name":"Mia"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.missingProfileConfirm' }));
    await waitFor(() => expect(maker.takeOverCompanion).toHaveBeenLastCalledWith('mia', { allowMissingProfile: true }));
    await waitFor(() => expect(h.ensureLoaded).toHaveBeenCalledWith(true));
  });

  it('asks for confirmation on PROFILE_SNAPSHOT_MISSING in CloudCompanionOfflineView and continues with allowMissingProfile', async () => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.takeOverCompanion
      .mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' })
      .mockResolvedValueOnce({ ok: true });
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);
    fireEvent.click(screen.getByText('bots.cloud.continueHere'));
    expect(await screen.findByText('bots.cloud.missingProfileTitle:{"name":"Mia"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.missingProfileConfirm' }));
    await waitFor(() => expect(maker.takeOverCompanion).toHaveBeenLastCalledWith('mia', { allowMissingProfile: true }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots/mia'));
  });

  it('deletes an offline companion directly from CloudCompanionOfflineView with keepLocalProject choice', async () => {
    resetCompanionCloudStoreForTests(snapshot('laptop'));
    maker.getCompanionCloudState.mockResolvedValue(snapshot('laptop'));
    maker.deleteCompanion.mockResolvedValue({ ok: true });
    render(<CloudCompanionOfflineView botId="mia" deviceId="laptop" name="Mia" deviceName="Laptop" />);

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox'));
    const confirmButtons = screen.getAllByRole('button', { name: 'bots.lifecycle.delete' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(() => expect(maker.deleteCompanion).toHaveBeenCalledWith('mia', { keepLocalProject: true }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/bots', { replace: true }));
  });
});
