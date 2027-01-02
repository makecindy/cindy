import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InvokeScheduler,
  PLUGIN_COLLECTION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
} from '@cindy/device-link';

vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => true }));
const sidebar = vi.hoisted(() => ({
  open: vi.fn<typeof import('@/features/right-sidebar/lib/openInSidebarBrowser').openPluginPreviewInSidebar>()
    .mockResolvedValue('opened'),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({ openPluginPreviewInSidebar: sidebar.open }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getToastSnapshot, toast } from '@/lib/toast';
import {
  __resetGhostCardStoreForTest,
  ensureRemoteCard,
  getGhostCardEntry,
  getGhostCardSnapshot,
  ensureSessionCards,
  isUnloadedRemoteCard,
  listSpawnCards,
  MAX_EVICTED_REMOTE_SPAWN_REFS,
  MAX_REMOTE_CACHE_BYTES,
  MAX_REMOTE_CACHE_CARDS,
  MAX_REMOTE_RESTORE_CONCURRENCY,
  refreshRemoteCard,
  retainRemoteCardSession,
  WORKING_CARD_PROTECT_TTL_MS,
} from '../ghostCardStore';
import { __resetGhostCardActionsForTest, answerRemoteCardConfirm, dispatchGhostCardAction, getRemoteCardPrompt } from '../ghostCardActions';
import { readRemoteCardIdentity } from '../useRemoteCardIdentity';
import { parseRemoteMediaUrl, rewriteToRemoteMedia, toRemoteMediaPreviewUrl } from '../../../shared/remoteMediaUrl';
import { renderMailCard } from '../../../main/cindy-brain/mailCards';
import { readMailCard, type MailCardData } from '@cindy/maker-shared/ghost-card-form';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const route = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'm', effort: 'low', fastMode: false };

function stubApi() {
  let push: (payload: { deviceId: string; channel: string; payload: unknown }, stamp?: unknown) => void = () => {};
  const hiddenListeners = new Set<(hidden: boolean) => void>();
  const api = {
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      hiddenListeners.add(listener);
      return () => { hiddenListeners.delete(listener); };
    },
    ghosts: {
      getRemoteCard: vi.fn(async (_device: string, _session: string, callId: string) => ({
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      })),
      dispatchCardAction: vi.fn(async () => ({ ok: true })),
    },
    deviceLink: {
      onRemotePush: vi.fn((cb: typeof push) => { push = cb; return () => {}; }),
      listDevices: vi.fn(async () => ({ devices: [{ deviceId: 'controller', isSelf: true }, { deviceId: 'host', isSelf: false }] })),
      invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]): Promise<unknown> => {
        const request = args[0] as { collectionId: string; actionId: string };
        if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'open-interaction') return { effects: [], result: { pageId: 'page-1' } };
        if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'poll') return { effects: [], result: { events: [], confirms: [], notifications: [] } };
        return { effects: [] };
      }),
    },
  };
  vi.stubGlobal('window', { electronAPI: api });
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', documentElement: { hasAttribute: () => false } }));
  return {
    api,
    push: (...args: Parameters<typeof push>) => push(...args),
    setWindowHidden: (hidden: boolean) => hiddenListeners.forEach(listener => listener(hidden)),
  };
}

describe('remote plugin cards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toast.dismissAll();
    vi.advanceTimersByTime(500);
    vi.useRealTimers();
    __resetGhostCardStoreForTest();
    __resetGhostCardActionsForTest();
  });
  afterEach(() => {
    __resetGhostCardActionsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reads cards through the task computer, follows its change notices and asks an older host once', async () => {
    const { api, push } = stubApi();
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'call');
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledWith('host', 'session', 'call');
    expect(getGhostCardEntry('call')).toMatchObject({ status: 'ready', html: '<p>call</p>', remote: { deviceId: 'host', sessionId: 'session', revision: 'rev-call' } });

    const notice = (deviceId: string, callId: string) => push({ deviceId, channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: { collectionId: 'plugin-results', resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['session', callId]) }] } });
    notice('host', 'call::spk1');
    notice('other', 'call');
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(2);
    expect(getGhostCardEntry('call::spk1')).toMatchObject({ status: 'ready', remote: { deviceId: 'host' } });

    api.ghosts.getRemoteCard.mockResolvedValueOnce({ card: null, failed: true } as never);
    ensureRemoteCard('host', 'session', 'late');
    await flush();
    expect(getGhostCardEntry('late')).toEqual({ status: 'missing' });
    notice('host', 'late');
    await flush();
    expect(getGhostCardEntry('late')).toMatchObject({ status: 'ready', html: '<p>late</p>' });

    api.ghosts.getRemoteCard.mockResolvedValueOnce({ card: null, unsupported: true } as never);
    ensureRemoteCard('old-host', 'session', 'a');
    await flush();
    ensureRemoteCard('old-host', 'session', 'b');
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(5);
    expect(getGhostCardEntry('a')).toEqual({ status: 'missing' });
    expect(getGhostCardEntry('b')).toEqual({ status: 'missing' });
  });

  it('loads pictures and sound of a remote card from the task computer', async () => {
    const { api } = stubApi();
    const image = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const audio = `cindy-media://blobs/${'b'.repeat(64)}.mp3`;
    api.ghosts.getRemoteCard.mockResolvedValue({ card: { ghostId: 'xd-mivo', height: 120, revision: 'rev', externalLinks: false,
      html: `<div style="background:url(&quot;${image}&quot;)"><img src="${image}" alt=""/><div data-ghost-audio="${audio}"></div><p>${image}</p></div>` } });
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'call');
    await flush();
    const entry = getGhostCardEntry('call');
    const html = entry?.status === 'ready' ? entry.html : '';
    const remoteImage = toRemoteMediaPreviewUrl(rewriteToRemoteMedia(image, 'host'));
    expect(html).toBe(`<div style="background:url(&quot;${remoteImage}&quot;)"><img src="${remoteImage}" alt=""/>`
      + `<div data-ghost-audio="${rewriteToRemoteMedia(audio, 'host')}"></div><p>${image}</p></div>`);
    expect(parseRemoteMediaUrl(remoteImage)).toEqual({ origin: { kind: 'device', deviceId: 'host' }, origUrl: image });
  });

  it('leaves text, form values and style-looking text of a remote card alone', async () => {
    const { api } = stubApi();
    const image = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const form = `{&quot;note&quot;:&quot;background: url(${image})&quot;,&quot;src&quot;:&quot; src=\\&quot;${image}\\&quot;&quot;}`;
    const untouched = `<div data-ghost-form="${form}" title="url(${image})"></div><p>background: url(${image})</p><code>src="${image}"</code>`;
    api.ghosts.getRemoteCard.mockResolvedValue({ card: { ghostId: 'xd-mivo', height: 120, revision: 'rev', externalLinks: false,
      html: `<style>.a{background:url('${image}')}</style><img src="${image}" alt=""/>${untouched}` } });
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'text');
    await flush();
    const entry = getGhostCardEntry('text');
    const html = entry?.status === 'ready' ? entry.html : '';
    const remoteImage = toRemoteMediaPreviewUrl(rewriteToRemoteMedia(image, 'host'));
    expect(html).toBe(`<style>.a{background:url('${remoteImage}')}</style><img src="${remoteImage}" alt=""/>${untouched}`);
  });

  it.each(['draft', 'sent'] as const)('keeps the pictures, attachments and text of a remote %s mail unchanged', async (state) => {
    const { api } = stubApi();
    const url = (digit: string) => `cindy-media://blobs/${digit.repeat(64)}.png`;
    const mail: MailCardData = { accountId: 'account', draftId: 'draft', key: '12345678-1234-1234-1234-123456789abc', from: 'sender',
      state, status: 'Ready', sendLabel: 'Send', fromLabel: 'From', attachments: [], images: [{ cid: 'inline', url: url('a') }],
      fields: [...['to', 'cc', 'bcc', 'subject'].map(name => ({ name, label: name, value: '' })),
        { name: 'body', label: 'body', value: `background: url(${url('c')})`, multiline: true },
        { name: 'attachmentItems', label: 'attachments', kind: 'mail-attachments' as const,
          value: JSON.stringify([{ key: 'file', filename: 'a.png', previewUrl: url('b') }]) }] };
    const html = renderMailCard(mail);
    const sent = readMailCard(html);
    expect(sent?.images).toEqual(mail.images);
    api.ghosts.getRemoteCard.mockResolvedValue({ card: { ghostId: 'google-gmail', html, height: 100, revision: 'rev', externalLinks: false } });
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'mail');
    await flush();
    const entry = getGhostCardEntry('mail');
    expect(entry?.status === 'ready' ? readMailCard(entry.html) : null).toEqual(sent);
    expect(entry?.status === 'ready' ? entry.html : '').toBe(html);
  });

  it('preserves an offline remote card and its action owner under cache pressure', async () => {
    const { api } = stubApi();
    const release = retainRemoteCardSession('host', 'remote-task');
    ensureRemoteCard('host', 'remote-task', 'remote-call');
    await flush();
    release();
    Object.assign(api.ghosts, { listCardsBySession: async () => ({ cards:
      Array.from({ length: 512 }, (_, i) => ({ callId: String(i), ghostId: 'local', html: 'ok', height: 80 })),
    }) });
    ensureSessionCards('local-task');
    await flush();
    api.ghosts.getRemoteCard.mockRejectedValueOnce(new Error('offline'));
    retainRemoteCardSession('host', 'remote-task');
    await flush();
    expect(getGhostCardEntry('remote-call')).toMatchObject({ html: '<p>remote-call</p>', remote: { deviceId: 'host', revision: 'rev-remote-call' } });
    expect((await dispatchGhostCardAction('remote-call', 'open')).ok).toBe(true);
    expect(api.ghosts.dispatchCardAction).not.toHaveBeenCalled();
  });

  it('coalesces notices during reads and stops IO after the last view leaves', async () => {
    const { api, push } = stubApi();
    const releaseTask = retainRemoteCardSession('host', 'session');
    const releasePreview = retainRemoteCardSession('host', 'session');
    let resolve!: (value: never) => void;
    api.ghosts.getRemoteCard.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    ensureRemoteCard('host', 'session', 'call');
    const notice = (callId = 'call') => push({ deviceId: 'host', channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: { collectionId: 'plugin-results', resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['session', callId]) }] } });
    notice();
    notice();
    resolve({ card: { ghostId: 'cindy-github', html: '<p>old</p>', height: 120, revision: 'old', externalLinks: false } } as never);
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(2);
    expect(getGhostCardEntry('call')).toMatchObject({ html: '<p>call</p>', remote: { revision: 'rev-call' } });
    releaseTask();
    notice();
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(3);
    releasePreview();
    notice();
    notice('call::sphidden');
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(3);
    retainRemoteCardSession('host', 'session');
    await flush();
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(4);
  });

  it.each([true, false])('explicit retry bypasses a cached miss (failed=%s)', async (failed) => {
    const { api } = stubApi();
    api.ghosts.getRemoteCard.mockResolvedValueOnce({ card: null, ...(failed ? { failed: true } : {}) } as never);
    ensureRemoteCard('host', 'session', 'retry');
    await flush();
    ensureRemoteCard('host', 'session', 'retry');
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(1);
    ensureRemoteCard('host', 'session', 'retry', { force: true });
    await flush();
    expect(getGhostCardEntry('retry')).toMatchObject({ status: 'ready', html: '<p>retry</p>' });
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(2);
  });

  it('sends remote clicks to the task computer with its card version and host-frame model choices', async () => {
    const { api } = stubApi();
    ensureRemoteCard('host', 'session', 'call');
    await flush();

    expect(await dispatchGhostCardAction('call', 'pick', { modelSelection: { ...route, modelGroup: 'src:auto:openai:m' } })).toEqual({ ok: true });
    expect(await dispatchGhostCardAction('call', 'pick', { modelSelection: { ...route, agentDeviceId: 'peer-b' } })).toEqual({ ok: true });
    const actions = api.deviceLink.invoke.mock.calls.filter(([, channel, args]) =>
      channel === REMOTE_RESOURCE_INVOKE_CHANNEL && (args[0] as { collectionId: string }).collectionId === 'plugin-results');
    expect(actions.map(([device, , args]) => [device, (args[0] as { actionId: string; input: unknown }).input])).toEqual([
      ['host', { revision: 'rev-call', pageId: 'page-1', modelSelection: { ...route, modelGroup: 'src:auto:openai:m' } }],
      ['host', { revision: 'rev-call', pageId: 'page-1', modelSelection: { ...route, agentDeviceId: 'peer-b' } }],
    ]);
    expect(api.deviceLink.invoke.mock.calls.filter(([, , args]) => (args[0] as { actionId: string }).actionId === 'open-interaction')).toHaveLength(1);
    expect(api.ghosts.dispatchCardAction).not.toHaveBeenCalled();

    api.deviceLink.invoke.mockRejectedValueOnce(new Error('INVALID_PARAMS'));
    expect(await dispatchGhostCardAction('call', 'merge')).toEqual({ ok: false });
    expect(api.ghosts.getRemoteCard).toHaveBeenCalledTimes(2);
    await dispatchGhostCardAction('call', 'merge');
    expect(api.deviceLink.invoke.mock.calls.filter(([, , args]) => (args[0] as { actionId: string }).actionId === 'open-interaction')).toHaveLength(2);
  });

  it('sends a remote mail attachment as an uploaded reference only', async () => {
    const { api } = stubApi();
    ensureRemoteCard('host', 'session', 'mail');
    await flush();
    const mailAttachment = { url: 'xdt-oss-attach://m/ref', name: 'report.pdf' };
    expect(await dispatchGhostCardAction('mail', 'mail:attach:k', { formValues: { to: 'a' }, mailAttachment })).toEqual({ ok: true });
    const sent = api.deviceLink.invoke.mock.calls.map(([, , args]) => args[0] as { collectionId: string; actionId: string; input: Record<string, unknown> })
      .find((request) => request.collectionId === 'plugin-results' && request.actionId === 'mail:attach:k');
    expect(sent?.input).toMatchObject({ revision: 'rev-mail', pageId: 'page-1', formValues: { to: 'a' }, mailAttachment });
    expect(await dispatchGhostCardAction('local-card', 'mail:attach:k', { mailAttachment })).toEqual({ ok: false });
    expect(api.ghosts.dispatchCardAction).not.toHaveBeenCalled();
  });

  it('keeps local cards on this computer', async () => {
    const { api } = stubApi();
    expect(await dispatchGhostCardAction('local-call', 'merge', { prompt: 'now' })).toEqual({ ok: true });
    expect(api.ghosts.dispatchCardAction).toHaveBeenCalledWith('local-call', 'merge', 'now');
    expect(api.deviceLink.invoke).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.1:4310/_mv/wall.html#/game',
    'https://localhost:4310/_mv/wall.html#/game',
  ])('opens %s from the task computer in its sidebar and keeps the page alive', async (url) => {
    vi.useFakeTimers();
    sidebar.open.mockClear();
    setDataOwnerGeneration('preview-owner', 3);
    const { api } = stubApi();
    const intent = { id: 'intent-1', kind: 'preview', pluginId: 'taptap-play', ghostName: 'TapTap Play', url };
    const poll = vi.fn(() => ({ effects: [], result: { events: [], confirms: [], notifications: [], intents: [intent] } }));
    const openRemotePreview = vi.fn(async () => ({ ok: true as const, url: 'http://127.0.0.1:5555/token/' }));
    Object.assign(api.ghosts, { openRemotePreview });
    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'TapTap Play' }, blocks: [] };
      const request = args[0] as { collectionId: string; actionId: string };
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'open-interaction') return { effects: [], result: { pageId: 'page-1' } };
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'poll') return poll();
      return { effects: [] };
    });

    const release = retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'preview-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('preview-card', 'open_wall')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(openRemotePreview).toHaveBeenCalledTimes(1);
    expect(openRemotePreview).toHaveBeenCalledWith({ deviceId: 'host', pluginId: 'cindy-github', pageId: 'page-1', intentId: 'intent-1', url: intent.url });
    expect(sidebar.open).toHaveBeenCalledTimes(1);
    expect(sidebar.open).toHaveBeenCalledWith('session', 'http://127.0.0.1:5555/token/', {
      instanceId: 'cindy-github', ownerStamp: { dataOwnerId: 'preview-owner', ownerGeneration: 3 },
      remoteCard: 'relay',
    }, { isCurrent: expect.any(Function) });
    expect(getToastSnapshot()).toEqual([expect.objectContaining({ variant: 'info', source: { name: 'TapTap Play' } })]);

    const polls = poll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(poll.mock.calls.length).toBeGreaterThan(polls + 30);
    release();
    await vi.advanceTimersByTimeAsync(6_000);
    const pausedPolls = poll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(poll).toHaveBeenCalledTimes(pausedPolls);
    retainRemoteCardSession('host', 'session');
    expect(await dispatchGhostCardAction('preview-card', 'refresh_status')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll.mock.calls.length).toBeGreaterThan(pausedPolls);
    expect(openRemotePreview).toHaveBeenCalledTimes(1);
    expect(sidebar.open).toHaveBeenCalledTimes(1);
  });

  it('opens a pending preview in the task that requested it after another task uses the same plugin', async () => {
    vi.useFakeTimers();
    sidebar.open.mockClear();
    const { api } = stubApi();
    const url = 'https://preview.example.test/game';
    const intent = { id: 'first-preview', kind: 'preview', ghostName: 'Preview', url };
    let pages = 0;
    const actionPages: string[] = [];
    api.deviceLink.invoke.mockImplementation(async (_device, channel, [raw]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'Preview' } };
      const { actionId, input } = raw as { actionId: string; input: { pageId: string } };
      if (actionId === 'open-interaction') return { result: { pageId: `page-${++pages}` } };
      if (actionId === 'poll') return { result: { intents: input.pageId === 'page-1' ? [intent] : [] } };
      if (actionId === 'open' || actionId === 'refresh_status') actionPages.push(input.pageId);
      return { effects: [] };
    });

    retainRemoteCardSession('host', 'task-a');
    retainRemoteCardSession('host', 'task-b');
    ensureRemoteCard('host', 'task-a', 'card-a');
    ensureRemoteCard('host', 'task-b', 'card-b');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('card-a', 'open')).toEqual({ ok: true });
    expect(await dispatchGhostCardAction('card-b', 'refresh_status')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(actionPages).toEqual(['page-1', 'page-2']);
    expect(sidebar.open).toHaveBeenCalledExactlyOnceWith('task-a', url,
      expect.objectContaining({ remoteCard: 'external' }), { isCurrent: expect.any(Function) });
  });

  it.each([
    { inactive: 'hidden', relayActive: false },
    { inactive: 'unmounted', relayActive: false },
    { inactive: 'hidden', relayActive: true },
    { inactive: 'unmounted', relayActive: true },
  ])('opens a fresh interaction after being $inactive, with relay active: $relayActive', async ({ inactive, relayActive }) => {
    vi.useFakeTimers();
    sidebar.open.mockClear();
    setDataOwnerGeneration('preview-owner', 3);
    const { api, setWindowHidden } = stubApi();
    const pages = new Map<string, number>();
    const cardActionPages: string[] = [];
    let pageNumber = 0;
    const intent = { id: 'intent-1', kind: 'preview', url: 'http://127.0.0.1:4310/fixture.html' };
    const openRemotePreview = vi.fn(async () => ({ url: 'http://127.0.0.1:5555/token/' }));
    Object.assign(api.ghosts, { openRemotePreview });
    api.deviceLink.invoke.mockImplementation(async (_device, channel, [raw]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'TapTap Play' } };
      const { actionId, input } = raw as { actionId: string; input: { pageId: string } };
      if (actionId === 'open-interaction') {
        const pageId = `page-${++pageNumber}`;
        pages.set(pageId, Date.now());
        return { result: { pageId } };
      }
      if (actionId === 'close') {
        pages.delete(input.pageId);
        return { effects: [] };
      }
      if (actionId === 'open' || actionId === 'refresh_status') cardActionPages.push(input.pageId);
      if (Date.now() - (pages.get(input.pageId) ?? -Infinity) > 120_000)
        throw new Error('Expired interaction page');
      pages.set(input.pageId, Date.now());
      return actionId === 'poll'
        ? { result: { intents: input.pageId === 'page-1' ? [intent] : [] } }
        : { effects: [] };
    });

    const release = retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'preview-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('preview-card', 'open')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(openRemotePreview).toHaveBeenCalledTimes(1);

    if (inactive === 'unmounted') release();
    else setWindowHidden(true);
    await vi.advanceTimersByTimeAsync(95_000);
    const fetchPreview = () => api.deviceLink.invoke('host', REMOTE_RESOURCE_INVOKE_CHANNEL, [
      { actionId: 'preview:fetch', input: { pageId: 'page-1' } },
    ]);
    if (relayActive) await expect(fetchPreview()).resolves.toBeDefined();
    await vi.advanceTimersByTimeAsync(35_000);
    if (inactive === 'unmounted') retainRemoteCardSession('host', 'session');
    else setWindowHidden(false);
    expect(await dispatchGhostCardAction('preview-card', 'refresh_status')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cardActionPages).toEqual(['page-1', 'page-2']);
    expect(openRemotePreview).toHaveBeenCalledTimes(1);
    if (relayActive) await expect(fetchPreview()).resolves.toBeDefined();
    else await expect(fetchPreview()).rejects.toThrow('Expired interaction page');
  });

  it.each(['tunnel', 'other task', 'phone page', 'nothing'] as const)('opens the computer page of a preview through the %s', async (route) => {
    const previewSessionId = route === 'other task' ? 'preview-task' : undefined;
    const usesTunnel = route === 'tunnel' || route === 'other task';
    vi.useFakeTimers();
    sidebar.open.mockClear();
    setDataOwnerGeneration('preview-owner', 3);
    const { api } = stubApi();
    const studio = 'http://localhost:8792/_studio/?game=1';
    const intent = {
      id: 'intent-1', kind: 'preview', pluginId: 'taptap-play', ghostName: 'TapTap Play',
      url: route === 'phone page' ? 'http://127.0.0.1:8792/_m/index.html' : studio,
      computer: { url: studio, ...(previewSessionId ? { sessionId: previewSessionId } : {}), slot: 'studio', reuseExisting: true, reload: true },
    };
    const page = { url: 'http://cindy-1.localhost:5/__cindy/open/t', pageUrl: 'http://cindy-1.localhost:5/_studio/?game=1' };
    const openWebPage = vi.fn(async () => {
      if (!usesTunnel) throw new Error('[WEB_TUNNEL_UNREACHABLE] nothing answers');
      return page;
    });
    const openRemotePreview = vi.fn(async () => ({ ok: true as const, url: 'http://127.0.0.1:5555/token/' }));
    Object.assign(api.deviceLink, { openWebPage });
    Object.assign(api.ghosts, { openRemotePreview });
    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'TapTap Play' }, blocks: [] };
      const request = args[0] as { collectionId: string; actionId: string };
      if (request.actionId === 'open-interaction') return { effects: [], result: { pageId: 'page-1' } };
      if (request.actionId === 'poll') return { effects: [], result: { intents: [intent] } };
      return { effects: [] };
    });
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'preview-card');
    await vi.advanceTimersByTimeAsync(0);
    await dispatchGhostCardAction('preview-card', 'open_phone');
    await vi.advanceTimersByTimeAsync(3_000);

    expect(openWebPage).toHaveBeenCalledExactlyOnceWith({ deviceId: 'host', sessionId: previewSessionId ?? 'session', url: studio, pluginPreview: true });
    expect(openRemotePreview).toHaveBeenCalledTimes(route === 'phone page' ? 1 : 0);
    if (usesTunnel) {
      expect(sidebar.open).toHaveBeenCalledExactlyOnceWith('session', page.url, {
        instanceId: 'cindy-github', ownerStamp: { dataOwnerId: 'preview-owner', ownerGeneration: 3 },
        slot: 'studio', reuseExisting: true, reload: true, pageUrl: page.pageUrl, remoteCard: 'external',
      }, { isCurrent: expect.any(Function) });
      expect(getToastSnapshot()).toEqual([expect.objectContaining({ variant: 'info', source: { name: 'TapTap Play' } })]);
    } else if (route === 'nothing') {
      expect(sidebar.open).not.toHaveBeenCalled();
      expect(getToastSnapshot()).toEqual([expect.objectContaining({ variant: 'error' })]);
    }
  });

  it('acknowledges a public HTTPS preview and surfaces a failed HTTPS loopback relay without opening it locally', async () => {
    vi.useFakeTimers();
    sidebar.open.mockClear();
    setDataOwnerGeneration('preview-owner', 3);
    const { api } = stubApi();
    const intents = [
      { id: 'web', kind: 'preview', pluginId: 'p', ghostName: 'Deploy', url: 'https://demo.example.dev/build' },
      { id: 'local', kind: 'preview', pluginId: 'p', ghostName: 'Deploy', url: 'https://localhost:3000/' },
      { id: 'other', kind: 'task', pluginId: 'p', ghostName: 'Deploy', taskId: 't' },
    ];
    const acks: string[] = [];
    let served = 0;
    Object.assign(api.ghosts, { openRemotePreview: vi.fn(async () => { throw new Error('offline'); }) });
    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'Deploy' }, blocks: [] };
      const request = args[0] as { collectionId: string; actionId: string; input: { intentId?: string } };
      if (request.actionId === 'open-interaction') return { effects: [], result: { pageId: 'page-1' } };
      if (request.actionId === 'intent:ack') acks.push(String(request.input.intentId));
      if (request.actionId === 'poll') {
        const remaining = intents.filter((item) => !acks.includes(item.id) && (served > 0 || item.id !== 'local'));
        served += 1;
        return { effects: [], result: { events: [], confirms: [], notifications: [], intents: remaining } };
      }
      return { effects: [] };
    });

    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'deploy-card');
    await vi.advanceTimersByTimeAsync(0);
    await dispatchGhostCardAction('deploy-card', 'open');
    await vi.advanceTimersByTimeAsync(4_000);

    expect(sidebar.open).toHaveBeenCalledWith('session', 'https://demo.example.dev/build', {
      instanceId: 'cindy-github', ownerStamp: { dataOwnerId: 'preview-owner', ownerGeneration: 3 },
      remoteCard: 'external',
    }, { isCurrent: expect.any(Function) });
    expect(sidebar.open).toHaveBeenCalledTimes(1);
    expect(acks).toEqual(['web', 'local']);
    expect(getToastSnapshot()).toEqual(expect.arrayContaining([expect.objectContaining({ variant: 'error' })]));
  });

  it('marks a late relay as canceled for sidebar delivery', async () => {
    vi.useFakeTimers();
    sidebar.open.mockClear();
    const { api } = stubApi();
    const url = 'http://127.0.0.1:5555/token/';
    const pending = Promise.withResolvers<{ url: string }>();
    const openRemotePreview = vi.fn(() => pending.promise);
    sidebar.open.mockResolvedValueOnce('stale-context');
    Object.assign(api.ghosts, { openRemotePreview });
    const invoke = api.deviceLink.invoke.getMockImplementation()!;
    api.deviceLink.invoke.mockImplementation(async (device, channel, args) => {
      const request = args[0] as { actionId: string };
      if (request.actionId === 'poll') return { result: { intents: [
        { id: 'loopback-1', kind: 'preview', ghostName: 'Preview', url: 'http://localhost:3000/' },
      ] } };
      return invoke(device, channel, args);
    });
    const release = retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'preview-card');
    await vi.advanceTimersByTimeAsync(0);
    await dispatchGhostCardAction('preview-card', 'open');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(openRemotePreview).toHaveBeenCalledOnce();
    release();
    pending.resolve({ url });
    await vi.advanceTimersByTimeAsync(0);
    expect(sidebar.open).toHaveBeenCalledExactlyOnceWith('session', url,
      expect.objectContaining({ remoteCard: 'relay' }), { isCurrent: expect.any(Function) });
    expect(sidebar.open.mock.calls[0][3]?.isCurrent?.()).toBe(false);
    expect(getToastSnapshot()).toEqual([]);
  });

  it.each(['failed', 'routed', 'stale-context'] as const)('does not announce success for a %s sidebar open', async (outcome) => {
    vi.useFakeTimers();
    sidebar.open.mockClear();
    sidebar.open.mockResolvedValueOnce(outcome);
    const { api } = stubApi();
    const intent = { id: 'loopback-1', kind: 'preview', pluginId: 'cindy-github', ghostName: 'Preview', url: 'http://localhost:3000/' };
    const url = 'http://127.0.0.1:5555/token/';
    Object.assign(api.ghosts, { openRemotePreview: vi.fn(async () => ({ url })) });
    const invoke = api.deviceLink.invoke.getMockImplementation()!;
    api.deviceLink.invoke.mockImplementation(async (device, channel, args) => {
      const request = args[0] as { actionId: string; input: { intentId?: string } };
      if (request.actionId === 'poll') return { result: { intents: [intent] } };
      return invoke(device, channel, args);
    });
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'preview-card');
    await vi.advanceTimersByTimeAsync(0);
    await dispatchGhostCardAction('preview-card', 'open');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(sidebar.open).toHaveBeenCalledTimes(1);
    expect(getToastSnapshot()).toEqual([]);
  });

  it('displays plugin notifications from remote card polls with resolved identity and deduplication', async () => {
    vi.useFakeTimers();
    const { api } = stubApi();
    const iconUrl = 'data:image/png;base64,iVBORw0KGgo=';
    let pollCount = 0;
    let retried = false;
    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) {
        return {
          display: { title: 'GitHub' },
          blocks: [{ id: 'icon', data: { url: iconUrl } }],
        };
      }
      const request = args[0] as { collectionId: string; actionId: string };
      if (request.actionId === 'pr:retry') retried = true;
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-1' } };
      }
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'poll') {
        pollCount += 1;
        return {
          effects: [],
          result: {
            events: [],
            confirms: [],
            notifications: retried ? [{ id: 'n-retry', text: 'Tried again' }]
              : pollCount <= 2
                ? [{ id: 'n-expired', text: '这张 PR 卡片的本地状态已过期，请让 Agent 刷新卡片，或直接在 GitHub 操作' }]
                : [{ id: 'n-warn', text: 'Rate limited', tone: 'warning' }],
          },
        };
      }
      return { effects: [] };
    });

    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'expired-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('expired-card', 'pr:publish')).toEqual({ ok: true });

    await vi.advanceTimersByTimeAsync(500);
    expect(getToastSnapshot()).toEqual([
      expect.objectContaining({
        variant: 'info',
        message: '这张 PR 卡片的本地状态已过期，请让 Agent 刷新卡片，或直接在 GitHub 操作',
        duration: 6000,
        source: { name: 'GitHub', iconDataUrl: iconUrl },
      }),
    ]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(getToastSnapshot()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(getToastSnapshot()).toHaveLength(2);
    expect(getToastSnapshot()[0]).toMatchObject({
      variant: 'warning',
      message: 'Rate limited',
      duration: 3000,
      source: { name: 'GitHub', iconDataUrl: iconUrl },
    });

    await vi.advanceTimersByTimeAsync(19_000);
    expect(await dispatchGhostCardAction('expired-card', 'pr:retry')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(getToastSnapshot()).toEqual([expect.objectContaining({ message: 'Tried again' })]);
  });

  it.each(['expiry', 'unmount', 'hidden'] as const)('receives late notices and stops polling on %s', async (stop) => {
    vi.useFakeTimers();
    const { api, setWindowHidden } = stubApi();
    const noticeAt = Date.now() + 22_000;
    const poll = vi.fn(() => ({ result: { notifications: Date.now() >= noticeAt ? [{ id: 'late', text: 'Finished' }] : [] } }));
    api.deviceLink.invoke.mockImplementation(async (_device, channel, [rawRequest]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'GitHub' } };
      const request = rawRequest as { actionId: string };
      if (request.actionId === 'open-interaction') return { result: { pageId: 'page-1' } };
      if (request.actionId === 'poll') return poll();
      return { effects: [] };
    });
    const release = retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'late-notice-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('late-notice-card', 'pr:publish')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(26_000);
    expect(getToastSnapshot()).toEqual([expect.objectContaining({ message: 'Finished' })]);
    if (stop === 'expiry') await vi.advanceTimersByTimeAsync(64_000);
    if (stop === 'unmount') release();
    if (stop === 'hidden') setWindowHidden(true);
    const count = poll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(poll).toHaveBeenCalledTimes(count);
    if (stop === 'hidden') {
      await vi.advanceTimersByTimeAsync(54_000);
      setWindowHidden(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(poll).toHaveBeenCalledTimes(count);
    }
  });

  it.each(['visible', 'unmount', 'owner'] as const)('handles a final poll returning past the deadline after %s', async state => {
    vi.useFakeTimers();
    const { api } = stubApi();
    const deadline = Date.now() + 90_000;
    const poll = vi.fn(async () => {
      if (Date.now() < deadline) return { result: { notifications: [] } };
      await new Promise(resolve => setTimeout(resolve, 100));
      return { result: { notifications: [{ id: 'last', text: 'Published' }] } };
    });
    api.deviceLink.invoke.mockImplementation(async (_device, channel, [rawRequest]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return { display: { title: 'GitHub' } };
      const { actionId } = rawRequest as { actionId: string };
      if (actionId === 'open-interaction') return { result: { pageId: 'page-1' } };
      if (actionId === 'poll') return poll();
      return { effects: [] };
    });
    const release = retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'final-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('final-card', 'pr:publish')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(90_000);
    const count = poll.mock.calls.length;
    if (state === 'unmount') release();
    if (state === 'owner') setDataOwnerGeneration('other-owner');
    await vi.advanceTimersByTimeAsync(100);
    expect(getToastSnapshot().map(item => item.message)).toEqual(state === 'visible' ? ['Published'] : []);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(poll).toHaveBeenCalledTimes(count);
  });

  it.each(['poll', 'identity'] as const)('keeps the prompt answerable and delivers a drained notice after hiding during %s', async (stage) => {
    vi.useFakeTimers();
    const { api, setWindowHidden } = stubApi();
    const confirm = { id: 'confirm-1', expiresAt: Date.now() + 30_000 };
    const reply = { result: { confirms: [confirm], notifications: [{ id: 'notice-1', text: 'Please confirm' }] } };
    let finish!: () => void;
    const pending = (value: unknown) => new Promise(resolve => { finish = () => resolve(value); });
    const poll = vi.fn().mockReturnValue({ result: { confirms: [confirm] } });
    poll.mockImplementationOnce(() => stage === 'poll' ? pending(reply) : reply);
    const answer = vi.fn();
    api.deviceLink.invoke.mockImplementation(async (_device, channel, [rawRequest]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) {
        const identity = { display: { title: 'GitHub' } };
        return stage === 'identity' ? pending(identity) : identity;
      }
      const request = rawRequest as { actionId: string; input?: unknown };
      if (request.actionId === 'open-interaction') return { result: { pageId: 'page-1' } };
      if (request.actionId === 'poll') return poll();
      if (request.actionId === 'answer') answer(request.input);
      return { effects: [] };
    });
    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'hide-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('hide-card', 'pr:publish')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(500);
    const existingPrompt = getRemoteCardPrompt('hide-card');
    if (stage === 'identity') {
      expect(existingPrompt).toMatchObject({ kind: 'confirm', confirm });
      setWindowHidden(true);
    } else {
      Object.assign(document, { visibilityState: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(getToastSnapshot()).toEqual([]);
    if (stage === 'identity') setWindowHidden(false);
    else {
      Object.assign(document, { visibilityState: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(getToastSnapshot()).toEqual([expect.objectContaining({ message: 'Please confirm', source: { name: 'GitHub' } })]);
    const prompt = getRemoteCardPrompt('hide-card');
    if (existingPrompt) expect(prompt).toBe(existingPrompt);
    expect(prompt?.kind === 'confirm' && await answerRemoteCardConfirm(prompt, true)).toBe(true);
    expect(answer).toHaveBeenCalledWith({ pageId: 'page-1', confirmId: 'confirm-1', confirmed: true });
  });

  it('bounds cached identities and does not restore a previous owner’s in-flight result', async () => {
    const { api } = stubApi();
    let resolveOld!: (value: unknown) => void;
    api.deviceLink.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    api.deviceLink.invoke.mockResolvedValue({ display: { title: 'GitHub' } });
    const read = (pluginId: string, locale = 'en') => readRemoteCardIdentity('host', 'session', pluginId, locale);
    const old = read('scoped');
    expect(read('scoped')).toBe(old);
    setDataOwnerGeneration('new-owner');
    const fresh = read('scoped');
    expect(fresh).not.toBe(old);
    resolveOld({ display: { title: 'Old identity' } });
    await old;
    expect(read('scoped')).toBe(fresh);
    expect(await fresh).toEqual({ name: 'GitHub', icon: null });
    expect(read('scoped', 'zh-Hans')).not.toBe(fresh);
    expect(readRemoteCardIdentity('host', 'other-session', 'scoped', 'en')).not.toBe(fresh);
    const reads = Array.from({ length: 64 }, (_, index) => read(String(index)));
    await Promise.all(reads);
    expect(read('scoped')).not.toBe(fresh);
    expect(read('63')).toBe(reads.at(-1));
    setDataOwnerGeneration('another-owner');
    expect(read('63')).not.toBe(reads.at(-1));
  });

  it('falls back to logical plugin id when remote identity is unavailable and drops stale-owner notices', async () => {
    vi.useFakeTimers();
    const { api } = stubApi();
    let resolveIdentity!: (value: unknown) => void;
    api.deviceLink.invoke.mockImplementation((_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) {
        return new Promise((resolve) => { resolveIdentity = resolve; });
      }
      const request = args[0] as { collectionId: string; actionId: string };
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'open-interaction') {
        return Promise.resolve({ effects: [], result: { pageId: 'page-1' } });
      }
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'poll') {
        return Promise.resolve({
          effects: [],
          result: {
            events: [],
            confirms: [],
            notifications: [{ id: 'n-stale', text: 'Card expired' }],
          },
        });
      }
      return Promise.resolve({ effects: [] });
    });

    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'owner-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('owner-card', 'pr:publish')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(500);
    setDataOwnerGeneration('owner-2');
    resolveIdentity(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(getToastSnapshot()).toEqual([]);

    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) return null;
      const request = args[0] as { collectionId: string; actionId: string };
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'open-interaction') {
        return { effects: [], result: { pageId: 'page-2' } };
      }
      if (request.collectionId === PLUGIN_COLLECTION && request.actionId === 'poll') {
        return {
          effects: [],
          result: { events: [], confirms: [], notifications: [{ id: 'n-fallback', text: 'Expired' }] },
        };
      }
      return { effects: [] };
    });

    retainRemoteCardSession('host', 'session');
    ensureRemoteCard('host', 'session', 'fallback-card');
    await vi.advanceTimersByTimeAsync(0);
    expect(await dispatchGhostCardAction('fallback-card', 'pr:publish')).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(getToastSnapshot()).toEqual([
      expect.objectContaining({
        variant: 'info',
        message: 'Expired',
        source: { name: 'cindy-github' },
      }),
    ]);
  });

  it('bounds unviewed remote cards by MAX_REMOTE_CACHE_CARDS while protecting active and locked cards and allowing reload', async () => {
    const { api } = stubApi();
    const keepActive = retainRemoteCardSession('host', 'active-task');
    ensureRemoteCard('host', 'active-task', 'active-card');
    api.ghosts.getRemoteCard.mockResolvedValueOnce({
      card: {
        ghostId: 'cindy-github',
        html: '<p>locked</p>',
        height: 120,
        revision: 'rev-locked',
        externalLinks: false,
        pending: { actionId: 'publish', clickId: 'c1', label: 'Publishing', phase: 'pending' },
      },
    } as never);
    ensureRemoteCard('host', 'locked-task', 'locked-card');
    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `bg-task-${i}`, `bg-card-${i}`);
    }
    await flush();

    expect(getGhostCardEntry('active-card')?.status).toBe('ready');
    expect(getGhostCardEntry('locked-card')?.status).toBe('ready');
    expect(getGhostCardEntry('bg-card-0')).toBeUndefined();
    expect(getGhostCardEntry(`bg-card-${MAX_REMOTE_CACHE_CARDS + 9}`)?.status).toBe('ready');

    const callsBeforeReload = api.ghosts.getRemoteCard.mock.calls.length;
    ensureRemoteCard('host', 'bg-task-0', 'bg-card-0');
    await flush();
    expect(api.ghosts.getRemoteCard.mock.calls.length).toBe(callsBeforeReload + 1);
    expect(getGhostCardEntry('bg-card-0')?.status).toBe('ready');
    keepActive();
  });

  it('bounds unviewed remote cards by MAX_REMOTE_CACHE_BYTES in LRU order', async () => {
    const { api } = stubApi();
    const bigHtml = `<p>${'Z'.repeat(2 * 1024 * 1024)}</p>`;
    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => ({
      card: { ghostId: 'cindy-github', html: `${bigHtml}${callId}`, height: 120, revision: `rev-${callId}`, externalLinks: false },
    }));
    const count = Math.ceil(MAX_REMOTE_CACHE_BYTES / (2 * 1024 * 1024)) + 2;
    for (let i = 0; i < count; i += 1) {
      ensureRemoteCard('host', `bytes-task-${i}`, `bytes-card-${i}`);
    }
    await flush();

    expect(getGhostCardEntry('bytes-card-0')).toBeUndefined();
    expect(getGhostCardEntry('bytes-card-1')).toBeUndefined();
    expect(getGhostCardEntry(`bytes-card-${count - 1}`)?.status).toBe('ready');
  });

  it('restores both root and evicted spawn remote cards when reopening the task', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'spawn-task');
    ensureRemoteCard('host', 'spawn-task', 'root-card');
    await flush();
    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['spawn-task', 'root-card::spchild1']) }],
      },
    });
    await flush();
    expect(getGhostCardEntry('root-card')?.status).toBe('ready');
    expect(listSpawnCards('root-card').map((item) => item.callId)).toEqual(['root-card::spchild1']);

    release();
    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `other-task-${i}`, `other-card-${i}`);
    }
    await flush();
    expect(getGhostCardEntry('root-card')).toBeUndefined();
    expect(getGhostCardEntry('root-card::spchild1')).toBeUndefined();
    expect(listSpawnCards('root-card')).toEqual([]);

    const reopen = retainRemoteCardSession('host', 'spawn-task');
    ensureRemoteCard('host', 'spawn-task', 'root-card');
    await flush();
    expect(getGhostCardEntry('root-card')?.status).toBe('ready');
    expect(listSpawnCards('root-card').map((item) => item.callId)).toEqual(['root-card::spchild1']);
    expect(api.deviceLink.invoke.mock.calls.filter((call) => call[1] === REMOTE_RESOURCE_LIST_CHANNEL)).toHaveLength(0);
    reopen();
  });

  it('recovers evicted spawn remote cards via plugin-results list after the evicted-spawn index overflows', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'overflow-task');
    ensureRemoteCard('host', 'overflow-task', 'root-0');
    await flush();
    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [
          { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['overflow-task', 'root-0::sp1']) },
          { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['overflow-task', 'root-0::sp2']) },
        ],
      },
    });
    await flush();
    expect(listSpawnCards('root-0').map((item) => item.callId)).toEqual(['root-0::sp1', 'root-0::sp2']);
    release();

    const totalBulkSpawns = MAX_EVICTED_REMOTE_SPAWN_REFS + MAX_REMOTE_CACHE_CARDS + 10;
    for (let i = 0; i < totalBulkSpawns; i += 1) {
      ensureRemoteCard('host', `bulk-task-${i}`, `bulk-root-${i}::sp1`);
    }
    await flush();
    expect(getGhostCardEntry('root-0')).toBeUndefined();
    expect(getGhostCardEntry('root-0::sp1')).toBeUndefined();
    expect(getGhostCardEntry('root-0::sp2')).toBeUndefined();

    const listCalls: Array<{ query?: string; cursor?: string; limit?: number }> = [];
    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
        const req = args[0] as { collectionId?: string; query?: string; cursor?: string; limit?: number };
        listCalls.push({ query: req.query, cursor: req.cursor, limit: req.limit });
        if (req.collectionId === 'plugin-results' && req.query === JSON.stringify(['overflow-task', 'root-0'])) {
          if (!req.cursor) {
            return {
              collectionId: 'plugin-results',
              revision: 'rev-1',
              items: [
                { ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['overflow-task', 'root-0::sp1']) } },
                { ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['foreign-task', 'root-0::spforeign']) } },
                { ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['overflow-task', 'other-root::spwrong']) } },
              ],
              nextCursor: 'root-0::sp1',
            };
          }
          if (req.cursor === 'root-0::sp1') {
            return {
              collectionId: 'plugin-results',
              revision: 'rev-1',
              items: [
                { ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['overflow-task', 'root-0::sp2']) } },
              ],
            };
          }
        }
        return { collectionId: 'plugin-results', revision: 'rev-empty', items: [] };
      }
      return { effects: [] };
    });

    const reopenClean = retainRemoteCardSession('host', 'unrelated-task');
    ensureRemoteCard('host', 'unrelated-task', 'unrelated-root');
    await flush();
    expect(listCalls).toHaveLength(0);
    reopenClean();

    const reopen = retainRemoteCardSession('host', 'overflow-task');
    ensureRemoteCard('host', 'overflow-task', 'root-0');
    await flush();
    expect(getGhostCardEntry('root-0')?.status).toBe('ready');
    expect(listSpawnCards('root-0').map((item) => item.callId)).toEqual(['root-0::sp1', 'root-0::sp2']);
    expect(listCalls).toEqual([
      { query: JSON.stringify(['overflow-task', 'root-0']), cursor: undefined, limit: 200 },
      { query: JSON.stringify(['overflow-task', 'root-0']), cursor: 'root-0::sp1', limit: 200 },
    ]);

    refreshRemoteCard('root-0');
    await flush();
    expect(listCalls).toHaveLength(2);
    reopen();

    api.deviceLink.invoke.mockRejectedValueOnce(new Error('offline'));
    const reopenOffline = retainRemoteCardSession('host', 'overflow-task');
    await flush();
    expect(listCalls).toHaveLength(2);
    refreshRemoteCard('root-0');
    await flush();
    expect(listCalls).toHaveLength(4);
    reopenOffline();
  });

  it('restores 300 evicted spawn cards and root through a real InvokeScheduler without BACKPRESSURE', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'burst-task');
    ensureRemoteCard('host', 'burst-task', 'burst-root');
    await flush();
    const childIds = Array.from({ length: 300 }, (_, i) => `burst-root::sp${String(i).padStart(3, '0')}`);
    for (let offset = 0; offset < childIds.length; offset += 100) {
      push({
        deviceId: 'host',
        channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
        payload: {
          collectionId: 'plugin-results',
          resourceRefs: childIds.slice(offset, offset + 100).map((id) => ({
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['burst-task', id]),
          })),
        },
      });
    }
    await vi.waitFor(() => {
      expect(listSpawnCards('burst-root')).toHaveLength(300);
    });
    release();

    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `evict-task-${i}`, `evict-card-${i}`);
    }
    await flush();
    expect(getGhostCardEntry('burst-root')).toBeUndefined();
    expect(listSpawnCards('burst-root')).toEqual([]);

    const scheduler = new InvokeScheduler();
    let active = 0;
    let maxActive = 0;
    let backpressureFailures = 0;
    api.ghosts.getRemoteCard.mockImplementation(async (device: string, _session: string, callId: string) => {
      try {
        return await scheduler.run(
          device,
          'foreground',
          5_000,
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await Promise.resolve();
            await Promise.resolve();
            active -= 1;
            return {
              card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
            };
          },
          { channel: REMOTE_RESOURCE_GET_CHANNEL, request: callId, source: 'renderer' },
        );
      } catch {
        backpressureFailures += 1;
        return { card: null, failed: true } as never;
      }
    });

    const reopen = retainRemoteCardSession('host', 'burst-task');
    ensureRemoteCard('host', 'burst-task', 'burst-root');
    await vi.waitFor(() => {
      expect(getGhostCardEntry('burst-root')?.status).toBe('ready');
      expect(listSpawnCards('burst-root')).toHaveLength(300);
    });
    expect(backpressureFailures).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);
    reopen();
  });

  it('bounds ensureRemoteCard bursts through InvokeScheduler, prioritizes explicit reads, and clears canceled loading state', async () => {
    const { api } = stubApi();
    const scheduler = new InvokeScheduler();
    let active = 0;
    let maxActive = 0;
    let backpressureFailures = 0;
    api.ghosts.getRemoteCard.mockImplementation(async (device: string, _session: string, callId: string) => {
      try {
        return await scheduler.run(
          device,
          'foreground',
          5_000,
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await Promise.resolve();
            await Promise.resolve();
            active -= 1;
            return {
              card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
            };
          },
          { channel: REMOTE_RESOURCE_GET_CHANNEL, request: callId, source: 'renderer' },
        );
      } catch {
        backpressureFailures += 1;
        return { card: null, failed: true } as never;
      }
    });

    const keep = retainRemoteCardSession('host', 'many-roots');
    for (let i = 0; i < 200; i += 1) {
      ensureRemoteCard('host', 'many-roots', `root-burst-${i}`);
    }
    await vi.waitFor(() => {
      expect(getGhostCardEntry('root-burst-0')?.status).toBe('ready');
      expect(getGhostCardEntry('root-burst-199')?.status).toBe('ready');
    });
    expect(backpressureFailures).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);
    keep();

    const deferred: Array<() => void> = [];
    api.ghosts.getRemoteCard.mockImplementation((_device: string, _session: string, callId: string) => new Promise((resolve) => {
      deferred.push(() => resolve({
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      }));
    }));
    const brief = retainRemoteCardSession('host', 'cancel-ensure');
    for (let i = 0; i < MAX_REMOTE_RESTORE_CONCURRENCY + 4; i += 1) {
      ensureRemoteCard('host', 'cancel-ensure', `ensure-cancel-${i}`);
    }
    expect(deferred).toHaveLength(MAX_REMOTE_RESTORE_CONCURRENCY);
    expect(getGhostCardEntry(`ensure-cancel-${MAX_REMOTE_RESTORE_CONCURRENCY}`)?.status).toBe('loading');
    brief();
    expect(getGhostCardEntry(`ensure-cancel-${MAX_REMOTE_RESTORE_CONCURRENCY}`)).toBeUndefined();
    for (const done of deferred.splice(0)) done();
    await flush();
    expect(deferred).toHaveLength(0);

    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => ({
      card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
    }));
    const reopen = retainRemoteCardSession('host', 'cancel-ensure');
    ensureRemoteCard('host', 'cancel-ensure', `ensure-cancel-${MAX_REMOTE_RESTORE_CONCURRENCY}`);
    await flush();
    expect(getGhostCardEntry(`ensure-cancel-${MAX_REMOTE_RESTORE_CONCURRENCY}`)?.status).toBe('ready');
    reopen();
  });

  it('cancels queued restores when leaving a session and bounds overflow discovery concurrency', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'cancel-task');
    ensureRemoteCard('host', 'cancel-task', 'cancel-root');
    await flush();
    const childIds = Array.from({ length: 20 }, (_, i) => `cancel-root::sp${String(i).padStart(2, '0')}`);
    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: childIds.map((id) => ({
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['cancel-task', id]),
        })),
      },
    });
    await flush();
    expect(listSpawnCards('cancel-root')).toHaveLength(20);
    release();

    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `evict-cancel-${i}`, `evict-cancel-card-${i}`);
    }
    await flush();
    expect(listSpawnCards('cancel-root')).toEqual([]);

    const deferred: Array<() => void> = [];
    api.ghosts.getRemoteCard.mockImplementation((_device: string, _session: string, callId: string) => new Promise((resolve) => {
      deferred.push(() => resolve({
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      }));
    }));

    const reopenBrief = retainRemoteCardSession('host', 'cancel-task');
    expect(deferred).toHaveLength(MAX_REMOTE_RESTORE_CONCURRENCY);
    reopenBrief();
    for (const done of deferred.splice(0)) done();
    await flush();
    expect(deferred).toHaveLength(0);

    const totalBulkSpawns = MAX_EVICTED_REMOTE_SPAWN_REFS + MAX_REMOTE_CACHE_CARDS + 10;
    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => ({
      card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
    }));
    for (let i = 0; i < totalBulkSpawns; i += 1) {
      ensureRemoteCard('host', `bulk-cancel-${i}`, `bulk-cancel-root-${i}::sp1`);
    }
    await flush();
    expect(listSpawnCards('cancel-root')).toEqual([]);

    const discoveredIds = Array.from({ length: 30 }, (_, i) => `cancel-root::sp${String(i).padStart(2, '0')}`);
    const scheduler = new InvokeScheduler();
    let active = 0;
    let maxActive = 0;
    let backpressureFailures = 0;
    api.ghosts.getRemoteCard.mockImplementation(async (device: string, _session: string, callId: string) => {
      try {
        return await scheduler.run(
          device,
          'foreground',
          5_000,
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await Promise.resolve();
            await Promise.resolve();
            active -= 1;
            return {
              card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
            };
          },
          { channel: REMOTE_RESOURCE_GET_CHANNEL, request: callId, source: 'renderer' },
        );
      } catch {
        backpressureFailures += 1;
        return { card: null, failed: true } as never;
      }
    });
    api.deviceLink.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
        const req = args[0] as { collectionId?: string; query?: string };
        if (req.collectionId === 'plugin-results' && req.query === JSON.stringify(['cancel-task', 'cancel-root'])) {
          return {
            collectionId: 'plugin-results',
            revision: 'rev-discovery',
            items: discoveredIds.map((id) => ({
              ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['cancel-task', id]) },
            })),
          };
        }
        return { collectionId: 'plugin-results', revision: 'rev-empty', items: [] };
      }
      return { effects: [] };
    });

    const reopenFinal = retainRemoteCardSession('host', 'cancel-task');
    ensureRemoteCard('host', 'cancel-task', 'cancel-root');
    await vi.waitFor(() => {
      expect(getGhostCardEntry('cancel-root')?.status).toBe('ready');
      expect(listSpawnCards('cancel-root')).toHaveLength(30);
    });
    expect(backpressureFailures).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);
    reopenFinal();
  });

  it('reclaims unviewed remote cards with stale pending locks after WORKING_CARD_PROTECT_TTL_MS', async () => {
    vi.useFakeTimers();
    try {
      const { api } = stubApi();
      api.ghosts.getRemoteCard.mockResolvedValueOnce({
        card: {
          ghostId: 'cindy-github',
          html: '<p>locked</p>',
          height: 120,
          revision: 'rev-locked',
          externalLinks: false,
          pending: { actionId: 'publish', clickId: 'c1', label: 'Publishing', phase: 'pending' },
        },
      } as never);
      ensureRemoteCard('host', 'stale-lock-task', 'stale-lock-card');
      const keepActive = retainRemoteCardSession('host', 'active-task');
      for (let i = 0; i < MAX_REMOTE_CACHE_CARDS; i += 1) {
        ensureRemoteCard('host', 'active-task', `active-card-${i}`);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(getGhostCardEntry('stale-lock-card')?.status).toBe('ready');

      await vi.advanceTimersByTimeAsync(WORKING_CARD_PROTECT_TTL_MS - 1_000);
      expect(getGhostCardEntry('stale-lock-card')?.status).toBe('ready');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(getGhostCardEntry('stale-lock-card')).toBeUndefined();
      keepActive();
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs sanitized, throttled diagnostics for failed overflow spawn discovery and ignores cancellations', async () => {
    const { api, push } = stubApi();
    const logToMain = vi.fn();
    (api as unknown as { logToMain: typeof logToMain }).logToMain = logToMain;
    const secret = 'sensitive-card-body /private/secret';
    const remote = (text: string) => new Error(`Error invoking remote method 'device-link:invoke': ${text}`);

    const release = retainRemoteCardSession('host', 'diag-task');
    ensureRemoteCard('host', 'diag-task', 'diag-root');
    await flush();
    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [{ collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['diag-task', 'diag-root::sp1']) }],
      },
    });
    await flush();
    release();

    const totalBulkSpawns = MAX_EVICTED_REMOTE_SPAWN_REFS + MAX_REMOTE_CACHE_CARDS + 10;
    for (let i = 0; i < totalBulkSpawns; i += 1) {
      ensureRemoteCard('host', `bulk-diag-${i}`, `bulk-diag-root-${i}::sp1`);
    }
    await flush();
    logToMain.mockClear();

    const warnLine = (phase: string, code: string) =>
      ['warn', 'ghost-card-store', `remote spawn card discovery failed ${JSON.stringify({ phase, code })}`];
    const restoredLine = ['info', 'ghost-card-store', 'remote spawn card discovery restored'];

    const reopen = retainRemoteCardSession('host', 'diag-task');
    api.deviceLink.invoke.mockRejectedValueOnce(new DOMException(secret, 'AbortError'));
    ensureRemoteCard('host', 'diag-task', 'diag-root');
    await flush();
    expect(logToMain).not.toHaveBeenCalled();

    for (const ignored of [
      remote(`AbortError: ${secret}`),
      remote(`Error: [CONNECTION_CANCELLED] ${secret}`),
      remote(`Error: [OWNER_CHANGED] ${secret}`),
    ]) {
      api.deviceLink.invoke.mockRejectedValueOnce(ignored);
      refreshRemoteCard('diag-root');
      await flush();
    }
    expect(logToMain).not.toHaveBeenCalled();

    api.deviceLink.invoke.mockRejectedValueOnce(remote(`Error: [DEVICE_LINK_TIMEOUT] ${secret}`));
    refreshRemoteCard('diag-root');
    await flush();
    api.deviceLink.invoke.mockRejectedValueOnce(remote(`Error: [DEVICE_LINK_TIMEOUT] ${secret}`));
    refreshRemoteCard('diag-root');
    await flush();
    expect(logToMain).toHaveBeenCalledTimes(1);
    expect(logToMain).toHaveBeenLastCalledWith(...warnLine('list', 'DEVICE_LINK_TIMEOUT'));

    api.deviceLink.invoke.mockRejectedValueOnce(new Error(secret));
    refreshRemoteCard('diag-root');
    await flush();
    expect(logToMain).toHaveBeenCalledTimes(2);
    expect(logToMain).toHaveBeenLastCalledWith(...warnLine('list', 'UNKNOWN'));

    api.deviceLink.invoke.mockResolvedValueOnce({ collectionId: 'wrong', items: null });
    refreshRemoteCard('diag-root');
    await flush();
    expect(logToMain).toHaveBeenCalledTimes(3);
    expect(logToMain).toHaveBeenLastCalledWith(...warnLine('validate', 'INVALID_RESPONSE'));

    api.deviceLink.invoke.mockResolvedValueOnce({
      collectionId: 'plugin-results',
      revision: 'rev-ok',
      items: [{ ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify(['diag-task', 'diag-root::sp1']) } }],
    });
    refreshRemoteCard('diag-root');
    await flush();
    expect(logToMain).toHaveBeenCalledTimes(4);
    expect(logToMain).toHaveBeenLastCalledWith(...restoredLine);
    expect(listSpawnCards('diag-root').map((item) => item.callId)).toEqual(['diag-root::sp1']);

    expect(JSON.stringify(logToMain.mock.calls)).not.toContain(secret);

    reopen();
    const reopenLeave = retainRemoteCardSession('host', 'diag-task');
    let rejectPending!: (err: Error) => void;
    api.deviceLink.invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPending = reject; }));
    await flush();
    reopenLeave();
    rejectPending(remote(`Error: [DEVICE_LINK_TIMEOUT] ${secret}`));
    await flush();
    expect(logToMain).toHaveBeenCalledTimes(4);
  });

  it('retains a first-push queued spawn card across session close and restores it on reopen without another push', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'first-push-task');
    ensureRemoteCard('host', 'first-push-task', 'first-push-root');
    await flush();
    expect(getGhostCardEntry('first-push-root')?.status).toBe('ready');

    const deferred: Array<{ callId: string; finish: () => void }> = [];
    api.ghosts.getRemoteCard.mockImplementation((_device: string, _session: string, callId: string) => new Promise((resolve) => {
      deferred.push({
        callId,
        finish: () => resolve({
          card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
        }),
      });
    }));

    for (let i = 0; i < MAX_REMOTE_RESTORE_CONCURRENCY; i += 1) {
      ensureRemoteCard('host', 'other-busy-task', `busy-card-${i}`);
    }
    expect(deferred).toHaveLength(MAX_REMOTE_RESTORE_CONCURRENCY);

    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [{
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['first-push-task', 'first-push-root::sp-new']),
        }],
      },
    });
    expect(deferred.some((item) => item.callId === 'first-push-root::sp-new')).toBe(false);

    release();
    for (const item of deferred.splice(0)) item.finish();
    await flush();
    expect(getGhostCardEntry('first-push-root::sp-new')).toBeUndefined();
    expect(listSpawnCards('first-push-root')).toEqual([]);

    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => ({
      card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
    }));
    const reopen = retainRemoteCardSession('host', 'first-push-task');
    await vi.waitFor(() => {
      expect(listSpawnCards('first-push-root').map((item) => item.callId)).toEqual(['first-push-root::sp-new']);
    });
    expect(api.deviceLink.invoke).not.toHaveBeenCalled();
    reopen();
  });

  it('bounds combined getRemoteCard and overflow discovery list concurrency through a shared InvokeScheduler', async () => {
    const { api, push } = stubApi();
    const rootCount = 40;
    const rootIds = Array.from({ length: rootCount }, (_, i) => `multi-root-${String(i).padStart(2, '0')}`);

    const releaseSeed = retainRemoteCardSession('host', 'multi-root-task');
    ensureRemoteCard('host', 'multi-root-task', rootIds[0]);
    await flush();
    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [{
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['multi-root-task', `${rootIds[0]}::sp-seed`]),
        }],
      },
    });
    await flush();
    releaseSeed();

    const totalBulkSpawns = MAX_EVICTED_REMOTE_SPAWN_REFS + MAX_REMOTE_CACHE_CARDS + 10;
    for (let i = 0; i < totalBulkSpawns; i += 1) {
      ensureRemoteCard('host', `bulk-multi-${i}`, `bulk-multi-root-${i}::sp1`);
    }
    await flush();

    const scheduler = new InvokeScheduler();
    let active = 0;
    let maxActive = 0;
    let backpressureFailures = 0;
    const listRequests: string[] = [];

    api.ghosts.getRemoteCard.mockImplementation(async (device: string, _session: string, callId: string) => {
      try {
        return await scheduler.run(
          device,
          'foreground',
          5_000,
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await Promise.resolve();
            active -= 1;
            return {
              card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
            };
          },
          { channel: REMOTE_RESOURCE_GET_CHANNEL, request: callId, source: 'renderer' },
        );
      } catch {
        backpressureFailures += 1;
        return { card: null, failed: true } as never;
      }
    });

    api.deviceLink.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { effects: [] };
      const req = args[0] as { collectionId?: string; query?: string };
      const [sessionId, rootCallId] = JSON.parse(req.query ?? '[]') as [string, string];
      listRequests.push(rootCallId);
      try {
        return await scheduler.run(
          device,
          'foreground',
          5_000,
          async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
            active -= 1;
            return {
              collectionId: 'plugin-results',
              revision: `rev-list-${rootCallId}`,
              items: [0, 1].map((n) => ({
                ref: {
                  collectionId: 'plugin-results',
                  kind: 'card',
                  id: JSON.stringify([sessionId, `${rootCallId}::sp${n}`]),
                },
              })),
            };
          },
          { channel: REMOTE_RESOURCE_LIST_CHANNEL, request: rootCallId, source: 'renderer' },
        );
      } catch (error) {
        backpressureFailures += 1;
        throw error;
      }
    });

    const reopen = retainRemoteCardSession('host', 'multi-root-task');
    for (const rootId of rootIds) {
      ensureRemoteCard('host', 'multi-root-task', rootId);
    }
    await vi.waitFor(() => {
      for (const rootId of rootIds) {
        expect(getGhostCardEntry(rootId)?.status).toBe('ready');
        expect(listSpawnCards(rootId)).toHaveLength(2);
      }
    });
    expect(listRequests).toHaveLength(rootCount);
    expect(backpressureFailures).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);
    reopen();

    const deferredLists: Array<() => void> = [];
    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => ({
      card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
    }));
    api.deviceLink.invoke.mockImplementation((_device: string, channel: string) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return Promise.resolve({ effects: [] });
      return new Promise((resolve) => {
        deferredLists.push(() => resolve({ collectionId: 'plugin-results', revision: 'rev-empty', items: [] }));
      });
    });

    const briefReopen = retainRemoteCardSession('host', 'multi-root-task');
    await vi.waitFor(() => {
      expect(deferredLists).toHaveLength(MAX_REMOTE_RESTORE_CONCURRENCY);
    });
    briefReopen();
    for (const done of deferredLists.splice(0)) done();
    await flush();
    expect(deferredLists).toHaveLength(0);
  });

  it('recovers a first-push spawn pushed while an evicted root card is still loading without another push', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'loading-root-task');
    ensureRemoteCard('host', 'loading-root-task', 'loading-root');
    await flush();
    expect(getGhostCardEntry('loading-root')?.status).toBe('ready');
    release();

    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `evict-root-${i}`, `evict-root-card-${i}`);
    }
    await flush();
    expect(getGhostCardEntry('loading-root')).toBeUndefined();

    let resolveRoot!: () => void;
    api.ghosts.getRemoteCard.mockImplementation((_device: string, _session: string, callId: string) => {
      if (callId === 'loading-root') {
        return new Promise((resolve) => {
          resolveRoot = () => resolve({
            card: { ghostId: 'cindy-github', html: '<p>loading-root</p>', height: 120, revision: 'rev-root', externalLinks: false },
          });
        });
      }
      return Promise.resolve({
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      });
    });

    const reopen = retainRemoteCardSession('host', 'loading-root-task');
    ensureRemoteCard('host', 'loading-root-task', 'loading-root');
    expect(getGhostCardEntry('loading-root')?.status).toBe('loading');

    push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [{
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify(['loading-root-task', 'loading-root::sp-while-loading']),
        }],
      },
    });
    expect(getGhostCardEntry('loading-root::sp-while-loading')).toBeUndefined();

    resolveRoot();
    await vi.waitFor(() => {
      expect(getGhostCardEntry('loading-root')?.status).toBe('ready');
      expect(listSpawnCards('loading-root').map((item) => item.callId)).toEqual(['loading-root::sp-while-loading']);
    });
    expect(api.deviceLink.invoke).not.toHaveBeenCalled();
    reopen();
  });

  it('preserves per-device in-flight concurrency accounting across data owner switches while isolating stale writebacks', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const { api } = stubApi();
    let active = 0;
    let maxActive = 0;
    const oldDeferred: Array<{ callId: string; finish: () => void }> = [];
    const newDeferred: Array<{ callId: string; finish: () => void }> = [];

    api.ghosts.getRemoteCard.mockImplementation((_device: string, _session: string, callId: string) => new Promise((resolve) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const bucket = callId.startsWith('old-') ? oldDeferred : newDeferred;
      bucket.push({
        callId,
        finish: () => {
          active -= 1;
          resolve({
            card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
          });
        },
      });
    }));

    for (let i = 0; i < MAX_REMOTE_RESTORE_CONCURRENCY + 2; i += 1) {
      ensureRemoteCard('host', 'owner-a-session', `old-card-${i}`);
    }
    expect(oldDeferred).toHaveLength(MAX_REMOTE_RESTORE_CONCURRENCY);
    expect(active).toBe(MAX_REMOTE_RESTORE_CONCURRENCY);

    setDataOwnerGeneration('owner-b', 2);

    for (let i = 0; i < MAX_REMOTE_RESTORE_CONCURRENCY; i += 1) {
      ensureRemoteCard('host', 'owner-b-session', `new-card-${i}`);
    }
    expect(newDeferred).toHaveLength(0);
    expect(active).toBe(MAX_REMOTE_RESTORE_CONCURRENCY);
    expect(maxActive).toBe(MAX_REMOTE_RESTORE_CONCURRENCY);

    while (oldDeferred.length > 0) {
      oldDeferred.shift()!.finish();
      await Promise.resolve();
      await Promise.resolve();
      expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);
    }

    await vi.waitFor(() => {
      expect(newDeferred).toHaveLength(MAX_REMOTE_RESTORE_CONCURRENCY);
    });
    expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);

    for (let i = 0; i < MAX_REMOTE_RESTORE_CONCURRENCY + 2; i += 1) {
      expect(getGhostCardEntry(`old-card-${i}`)?.status).not.toBe('ready');
    }

    for (const item of newDeferred.splice(0)) item.finish();
    await flush();

    for (let i = 0; i < MAX_REMOTE_RESTORE_CONCURRENCY; i += 1) {
      expect(getGhostCardEntry(`new-card-${i}`)?.status).toBe('ready');
    }
    expect(active).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(MAX_REMOTE_RESTORE_CONCURRENCY);
  });

  it('recovers a first-push spawn pushed after retaining a session but before ensureRemoteCard starts loading the evicted root', async () => {
    const { api, push } = stubApi();
    const release = retainRemoteCardSession('host', 'pre-load-task');
    ensureRemoteCard('host', 'pre-load-task', 'pre-load-root');
    await flush();
    expect(getGhostCardEntry('pre-load-root')?.status).toBe('ready');
    release();

    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `evict-preload-${i}`, `evict-preload-card-${i}`);
    }
    await flush();
    expect(getGhostCardEntry('pre-load-root')).toBeUndefined();

    api.ghosts.getRemoteCard.mockClear();
    api.deviceLink.invoke.mockClear();

    const reopen = retainRemoteCardSession('host', 'pre-load-task');
    const foreignKeep = retainRemoteCardSession('other-host', 'foreign-task');
    ensureRemoteCard('other-host', 'foreign-task', 'foreign-root');
    await flush();
    expect(getGhostCardEntry('foreign-root')?.status).toBe('ready');
    api.ghosts.getRemoteCard.mockClear();

    const pushBeforeRoot = () => push({
      deviceId: 'host',
      channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
      payload: {
        collectionId: 'plugin-results',
        resourceRefs: [
          {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['pre-load-task', 'pre-load-root::sp-before-root']),
          },
          {
            collectionId: 'plugin-results',
            kind: 'card',
            id: JSON.stringify(['pre-load-task', 'foreign-root::sp-spoofed']),
          },
        ],
      },
    });
    pushBeforeRoot();
    pushBeforeRoot();
    await flush();
    expect(getGhostCardEntry('pre-load-root::sp-before-root')).toBeUndefined();
    expect(getGhostCardEntry('foreign-root::sp-spoofed')).toBeUndefined();
    expect(api.ghosts.getRemoteCard).not.toHaveBeenCalled();

    ensureRemoteCard('host', 'pre-load-task', 'pre-load-root');
    await vi.waitFor(() => {
      expect(getGhostCardEntry('pre-load-root')?.status).toBe('ready');
      expect(listSpawnCards('pre-load-root').map((item) => item.callId)).toEqual(['pre-load-root::sp-before-root']);
    });
    expect(listSpawnCards('foreign-root')).toEqual([]);
    expect(api.deviceLink.invoke).not.toHaveBeenCalled();
    reopen();
    api.ghosts.getRemoteCard.mockClear();
    const reopenAfterForeign = retainRemoteCardSession('host', 'pre-load-task');
    await flush();
    expect(api.ghosts.getRemoteCard.mock.calls.map(([, , id]) => id)).not.toContain('foreign-root::sp-spoofed');
    reopenAfterForeign();
    foreignKeep();
  });

  it('keeps bulk discovered spawn read failures bounded without accumulating remoteUnread or missing tombstones', async () => {
    const { api } = stubApi();
    const taskCount = 60;
    const spawnsPerTask = 20;

    for (let t = 0; t < taskCount; t += 1) {
      ensureRemoteCard('host', `fail-task-${t}`, `fail-root-${t}::sp-seed`);
    }
    const totalOverflow = MAX_EVICTED_REMOTE_SPAWN_REFS + 20;
    for (let i = 0; i < totalOverflow; i += 1) {
      ensureRemoteCard('host', `seed-fail-${i}`, `seed-fail-root-${i}::sp1`);
    }
    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `seed-flush-${i}`, `seed-flush-card-${i}`);
    }
    await vi.waitFor(() => {
      expect(getGhostCardEntry(`seed-flush-card-${MAX_REMOTE_CACHE_CARDS + 9}`)?.status).toBe('ready');
      expect(getGhostCardEntry(`fail-root-${taskCount - 1}::sp-seed`)).toBeUndefined();
    });

    let failDiscoveredSpawns = true;
    let listDiscoveryCalls = 0;
    let failedSpawnReads = 0;
    const discoveredSpawnIds: string[] = [];

    api.deviceLink.invoke.mockImplementation(async (_device, channel, [raw]) => {
      if (channel !== REMOTE_RESOURCE_LIST_CHANNEL) return { effects: [] };
      listDiscoveryCalls += 1;
      const req = raw as { query?: string };
      const [sessionId, rootCallId] = JSON.parse(req.query ?? '[]') as [string, string];
      const items = Array.from({ length: spawnsPerTask }, (_, idx) => {
        const spawnId = `${rootCallId}::sp-${idx}`;
        return { ref: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([sessionId, spawnId]) } };
      });
      return { collectionId: 'plugin-results', items };
    });

    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => {
      if (failDiscoveredSpawns && callId.startsWith('fail-root-') && callId.includes('::')) {
        failedSpawnReads += 1;
        return { card: null, failed: true } as never;
      }
      return {
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      };
    });

    for (let t = 0; t < taskCount; t += 1) {
      const sessionId = `fail-task-${t}`;
      const rootId = `fail-root-${t}`;
      for (let s = 0; s < spawnsPerTask; s += 1) discoveredSpawnIds.push(`${rootId}::sp-${s}`);
      const release = retainRemoteCardSession('host', sessionId);
      ensureRemoteCard('host', sessionId, rootId);
      await vi.waitFor(() => {
        expect(failedSpawnReads).toBe((t + 1) * spawnsPerTask);
      });
      release();
    }
    expect(listDiscoveryCalls).toBe(taskCount);
    expect(failedSpawnReads).toBe(taskCount * spawnsPerTask);

    for (let i = 0; i < MAX_REMOTE_CACHE_CARDS + 10; i += 1) {
      ensureRemoteCard('host', `post-flush-${i}`, `post-flush-card-${i}`);
    }
    await vi.waitFor(() => {
      expect(getGhostCardEntry(`post-flush-card-${MAX_REMOTE_CACHE_CARDS + 9}`)?.status).toBe('ready');
      expect(getGhostCardEntry(`fail-root-${taskCount - 1}`)).toBeUndefined();
    });

    for (const spawnId of discoveredSpawnIds) {
      expect(getGhostCardEntry(spawnId)).toBeUndefined();
      expect(isUnloadedRemoteCard(spawnId)).toBe(false);
    }
    const missingSpawnsInCache = [...getGhostCardSnapshot().byCallId.entries()]
      .filter(([id, entry]) => id.startsWith('fail-root-') && id.includes('::') && entry.status === 'missing');
    expect(missingSpawnsInCache).toHaveLength(0);

    failDiscoveredSpawns = false;
    api.ghosts.getRemoteCard.mockClear();
    api.deviceLink.invoke.mockClear();

    const reopenFirst = retainRemoteCardSession('host', 'fail-task-0');
    await flush();
    const directCallsBeforeRoot = api.ghosts.getRemoteCard.mock.calls.map(([, , id]) => id);
    expect(directCallsBeforeRoot.filter((id) => id.startsWith('fail-root-0::'))).toHaveLength(0);

    ensureRemoteCard('host', 'fail-task-0', 'fail-root-0');
    await vi.waitFor(() => {
      expect(listSpawnCards('fail-root-0')).toHaveLength(spawnsPerTask);
    });
    expect(api.deviceLink.invoke).toHaveBeenCalledWith(
      'host',
      REMOTE_RESOURCE_LIST_CHANNEL,
      expect.any(Array),
    );
    reopenFirst();
  });

  it('clears retry and recovery state when a previously failed card is confirmed missing or host becomes unsupported', async () => {
    const { api } = stubApi();
    const release = retainRemoteCardSession('host', 'confirm-miss-task');
    ensureRemoteCard('host', 'confirm-miss-task', 'confirm-root');
    await flush();
    expect(getGhostCardEntry('confirm-root')?.status).toBe('ready');

    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => {
      if (callId === 'deleted-root' || callId === 'confirm-root::sp-deleted') {
        return { card: null, failed: true } as never;
      }
      return {
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      };
    });
    ensureRemoteCard('host', 'confirm-miss-task', 'deleted-root');
    ensureRemoteCard('host', 'confirm-miss-task', 'confirm-root::sp-deleted');
    await flush();
    expect(isUnloadedRemoteCard('deleted-root')).toBe(true);
    expect(isUnloadedRemoteCard('confirm-root::sp-deleted')).toBe(false);
    expect(getGhostCardEntry('confirm-root::sp-deleted')).toBeUndefined();
    release();

    api.ghosts.getRemoteCard.mockImplementation(async (_device: string, _session: string, callId: string) => {
      if (callId === 'deleted-root' || callId === 'confirm-root::sp-deleted') {
        return { card: null } as never;
      }
      return {
        card: { ghostId: 'cindy-github', html: `<p>${callId}</p>`, height: 120, revision: `rev-${callId}`, externalLinks: false },
      };
    });
    const reopenConfirm = retainRemoteCardSession('host', 'confirm-miss-task');
    await flush();
    expect(isUnloadedRemoteCard('deleted-root')).toBe(false);
    expect(getGhostCardEntry('confirm-root::sp-deleted')).toBeUndefined();
    reopenConfirm();

    api.ghosts.getRemoteCard.mockClear();
    const reopenAgain = retainRemoteCardSession('host', 'confirm-miss-task');
    await flush();
    const requestedIds = api.ghosts.getRemoteCard.mock.calls.map(([, , id]) => id);
    expect(requestedIds).not.toContain('deleted-root');
    expect(requestedIds).not.toContain('confirm-root::sp-deleted');
    reopenAgain();

    api.ghosts.getRemoteCard.mockResolvedValueOnce({ card: null, failed: true } as never);
    ensureRemoteCard('legacy-host', 'legacy-task', 'legacy-root');
    await flush();
    expect(isUnloadedRemoteCard('legacy-root')).toBe(true);

    api.ghosts.getRemoteCard.mockResolvedValueOnce({ card: null, unsupported: true } as never);
    const reopenLegacy = retainRemoteCardSession('legacy-host', 'legacy-task');
    await flush();
    expect(isUnloadedRemoteCard('legacy-root')).toBe(false);
    reopenLegacy();

    api.ghosts.getRemoteCard.mockClear();
    const reopenLegacyAgain = retainRemoteCardSession('legacy-host', 'legacy-task');
    await flush();
    expect(api.ghosts.getRemoteCard).not.toHaveBeenCalled();
    reopenLegacyAgain();
  });
});
