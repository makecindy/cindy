import { describe, expect, it, vi } from 'vitest';
import {
  createMobileReleaseNotesClient,
  type MobileReleaseNotes,
  type RawMobileReleaseNotes,
} from './mobileReleaseNotes';
import { MobileUpdateNoticeStore } from './mobileUpdateNoticeStore';
import { runAutoMobileReleaseNoticeCheck } from './useMobileReleaseNotice';

const NOTICE_159: RawMobileReleaseNotes = {
  version: '0.1.159',
  date: '2026-12-03',
  contentByLocale: {
    'zh-CN': {
      intro: '159 手机优化。',
      topics: [{ title: '流畅度提升', text: '优化首页列表滚动。' }],
      sections: [],
    },
    en: {
      intro: '159 mobile polish.',
      topics: [{ title: 'Smoother Scrolling', text: 'Improved home list scrolling.' }],
      sections: [],
    },
  },
};

const NOTICE_160: RawMobileReleaseNotes = {
  version: '0.1.160',
  date: '2026-12-04',
  contentByLocale: {
    'zh-CN': {
      intro: '160 手机更新。',
      topics: [{ title: '统一更新弹窗', text: '直接展示移动端专属更新内容。' }],
      sections: [],
    },
    en: {
      intro: '160 mobile update.',
      topics: [{ title: 'Unified Update Sheet', text: 'Shows mobile release notes inline.' }],
      sections: [],
    },
  },
};

function makeFakeClient(map: {
  indexResult: Awaited<ReturnType<ReturnType<typeof createMobileReleaseNotesClient>['fetchIndex']>>;
  notices?: Record<string, RawMobileReleaseNotes>;
  versionError?: string;
}) {
  const client = createMobileReleaseNotesClient();
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/notice/mobile/index.json')) {
      if (map.indexResult.status === 'not-found') return new Response('404', { status: 404 });
      if (map.indexResult.status === 'error') return new Response('500', { status: 500 });
      return new Response(JSON.stringify(map.indexResult.data), { status: 200 });
    }
    const match = url.match(/\/notice\/mobile\/([^/?]+)\.json/);
    const ver = match?.[1] ? decodeURIComponent(match[1]) : '';
    if (map.versionError === ver) return new Response('500', { status: 500 });
    const raw = map.notices?.[ver];
    if (!raw) return new Response('404', { status: 404 });
    return new Response(JSON.stringify(raw), { status: 200 });
  });

  return {
    fetchImpl,
    client: {
      ...client,
      fetchIndex: (cdn: string, opts?: Parameters<typeof client.fetchIndex>[1]) =>
        client.fetchIndex(cdn, { ...opts, fetchImpl }),
      fetchVersionRaw: (cdn: string, ver: string, opts?: Parameters<typeof client.fetchVersionRaw>[2]) =>
        client.fetchVersionRaw(cdn, ver, { ...opts, fetchImpl }),
      fetchVersionNotice: (cdn: string, ver: string, loc: string, opts?: Parameters<typeof client.fetchVersionNotice>[3]) =>
        client.fetchVersionNotice(cdn, ver, loc, { ...opts, fetchImpl }),
      fetchPreviewNoticeForUpdate: (cdn: string, params: Parameters<typeof client.fetchPreviewNoticeForUpdate>[1]) =>
        client.fetchPreviewNoticeForUpdate(cdn, { ...params, fetchImpl }),
    },
  };
}

describe('MobileUpdateNoticeStore', () => {
  it('sets isAppStore based on URL and invokes onUpdate/onDismiss without touching lastSeen', () => {
    const { client } = makeFakeClient({ indexResult: { status: 'not-found' } });
    const store = new MobileUpdateNoticeStore({ client });
    const onUpdate = vi.fn();
    const onDismiss = vi.fn();

    store.showBundleUpdate({
      version: '0.1.48',
      currentVersion: '0.1.47',
      preferredUrl: 'itms-apps://itunes.apple.com/app/id6788711632',
      cdnBaseUrl: '',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate,
      onDismiss,
    });
    const appStoreEntry = store.getSnapshot().entry;
    expect(appStoreEntry?.mode).toBe('bundle-update');
    expect(appStoreEntry?.mode === 'bundle-update' && appStoreEntry.isAppStore).toBe(true);

    store.confirmPrimary();
    expect(onUpdate).toHaveBeenCalledOnce();
    expect(store.getSnapshot().entry).toBeNull();

    // Enterprise URL falls back to isAppStore = false ("去更新")
    store.showBundleUpdate({
      version: '0.1.48',
      currentVersion: '0.1.47',
      preferredUrl: 'itms-services://?action=download-manifest',
      cdnBaseUrl: '',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate,
      onDismiss,
    });
    const enterpriseEntry = store.getSnapshot().entry;
    expect(enterpriseEntry?.mode === 'bundle-update' && enterpriseEntry.isAppStore).toBe(false);

    store.close();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(store.getSnapshot().entry).toBeNull();
  });

  it('enforces priority: pre-update prompts block and dismiss auto post-update notice', () => {
    let androidVisible = true;
    const store = new MobileUpdateNoticeStore({ isAndroidSheetVisible: () => androidVisible });
    const initialNotice: MobileReleaseNotes = {
      version: '0.1.160',
      date: '2026-12-04',
      intro: '160',
      topics: [],
      sections: [],
    };
    const onCompleteRead = vi.fn();

    // Blocked while Android sheet is visible
    expect(store.showPostUpdateNotice({
      versions: ['0.1.160'],
      initialNotice,
      advanceToVersion: '0.1.160',
      cdnBaseUrl: 'https://cdn.example',
      locale: 'zh-CN',
      onCompleteRead,
    })).toBe(false);

    androidVisible = false;
    expect(store.showPostUpdateNotice({
      versions: ['0.1.160'],
      initialNotice,
      advanceToVersion: '0.1.160',
      cdnBaseUrl: 'https://cdn.example',
      locale: 'zh-CN',
      onCompleteRead,
    })).toBe(true);
    expect(store.getSnapshot().entry?.mode).toBe('post-update-notice');

    // Android sheet appearing dismisses auto notice without marking read
    store.dismissAutoNotice();
    expect(store.getSnapshot().entry).toBeNull();
    expect(onCompleteRead).not.toHaveBeenCalled();

    // TestFlight pre-update sheet is NOT dismissed by dismissAutoNotice
    store.showTestFlightUpdate({
      tfVersion: '0.999.0',
      buildNumber: '2026120501',
      formalVersion: '0.1.48',
      testflightUrl: 'https://testflight.apple.com/join/abc',
      cdnBaseUrl: '',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate: vi.fn(),
    });
    store.dismissAutoNotice();
    expect(store.getSnapshot().entry?.mode).toBe('testflight-update');
  });

  it('handles manual changelog empty (404), error + retry, version switching, and zero-network locale switch', async () => {
    const errFake = makeFakeClient({ indexResult: { status: 'error' } });
    const errStore = new MobileUpdateNoticeStore({ client: errFake.client });
    errStore.openChangelog({ cdnBaseUrl: 'https://cdn.example', locale: 'zh-CN' });
    await vi.waitFor(() => expect(errStore.getSnapshot().noticeStatus).toBe('error'));

    const emptyFake = makeFakeClient({ indexResult: { status: 'not-found' } });
    const emptyStore = new MobileUpdateNoticeStore({ client: emptyFake.client });
    emptyStore.openChangelog({ cdnBaseUrl: 'https://cdn.example', locale: 'zh-CN' });
    await vi.waitFor(() => expect(emptyStore.getSnapshot().noticeStatus).toBe('empty'));

    const okFake = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.160', '0.1.159'] },
      notices: { '0.1.160': NOTICE_160, '0.1.159': NOTICE_159 },
    });
    const okStore = new MobileUpdateNoticeStore({ client: okFake.client });
    okStore.openChangelog({ cdnBaseUrl: 'https://cdn.example', locale: 'zh-CN' });
    await vi.waitFor(() => expect(okStore.getSnapshot().noticeStatus).toBe('loaded'));
    expect(okStore.getSnapshot().notice?.intro).toBe('160 手机更新。');

    // Switch language without network call
    const callsBeforeLocale = okFake.fetchImpl.mock.calls.length;
    okStore.syncLocale('en');
    expect(okFake.fetchImpl.mock.calls.length).toBe(callsBeforeLocale);
    expect(okStore.getSnapshot().notice?.intro).toBe('160 mobile update.');

    // Switch to historical version 0.1.159
    okStore.selectVersion('0.1.159', 'en');
    await vi.waitFor(() => expect(okStore.getSnapshot().notice?.version).toBe('0.1.159'));
    expect(okStore.getSnapshot().notice?.intro).toBe('159 mobile polish.');
  });

  it('records previewed version only when structured notice is loaded and user confirms primary update CTA', async () => {
    const okFake = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.160'] },
      notices: { '0.1.160': NOTICE_160 },
    });
    const onPreviewUpdateConfirmed = vi.fn();
    const store = new MobileUpdateNoticeStore({
      client: okFake.client,
      onPreviewUpdateConfirmed,
    });

    // 1. Loaded structured notice + tap "Later" (close) -> MUST NOT record previewed version (口径 A)
    store.showBundleUpdate({
      version: '0.1.48',
      currentVersion: '0.1.47',
      preferredUrl: 'itms-apps://itunes.apple.com/app/id6788711632',
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate: vi.fn(),
    });
    await vi.waitFor(() => expect(store.getSnapshot().noticeStatus).toBe('loaded'));
    store.close();
    expect(onPreviewUpdateConfirmed).not.toHaveBeenCalled();

    // 2. Loaded structured notice + tap primary update button -> records previewed version
    const onUpdate = vi.fn();
    store.showTestFlightUpdate({
      tfVersion: '0.999.0',
      buildNumber: '2026120501',
      formalVersion: '0.1.48',
      testflightUrl: 'https://testflight.apple.com/join/abc',
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate,
    });
    await vi.waitFor(() => expect(store.getSnapshot().noticeStatus).toBe('loaded'));
    store.confirmPrimary();
    expect(onPreviewUpdateConfirmed).toHaveBeenCalledExactlyOnceWith('0.1.160');
    expect(onUpdate).toHaveBeenCalledOnce();

    // 3. Fallback-only (no structured notice loaded, e.g. timeout/404) + tap primary -> MUST NOT record
    onPreviewUpdateConfirmed.mockClear();
    const emptyFake = makeFakeClient({ indexResult: { status: 'not-found' } });
    const fallbackStore = new MobileUpdateNoticeStore({
      client: emptyFake.client,
      onPreviewUpdateConfirmed,
    });
    fallbackStore.showBundleUpdate({
      version: '0.1.48',
      currentVersion: '0.1.47',
      preferredUrl: 'itms-apps://itunes.apple.com/app/id6788711632',
      fallbackNotes: 'plain fallback notes',
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate: vi.fn(),
    });
    await vi.waitFor(() => expect(fallbackStore.getSnapshot().noticeStatus).toBe('empty'));
    fallbackStore.confirmPrimary();
    expect(onPreviewUpdateConfirmed).not.toHaveBeenCalled();
  });

  it('awaits async preview persistence before invoking external update action, and never blocks on persistence error', async () => {
    const okFake = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.160'] },
      notices: { '0.1.160': NOTICE_160 },
    });
    let resolvePersist!: () => void;
    const persistPromise = new Promise<void>((resolve) => {
      resolvePersist = resolve;
    });
    const events: string[] = [];
    const store = new MobileUpdateNoticeStore({
      client: okFake.client,
      onPreviewUpdateConfirmed: (ver) => {
        events.push(`persist-start:${ver}`);
        return persistPromise.then(() => {
          events.push(`persist-done:${ver}`);
        });
      },
    });

    store.showBundleUpdate({
      version: '0.1.48',
      currentVersion: '0.1.47',
      preferredUrl: 'itms-apps://itunes.apple.com/app/id6788711632',
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate: () => events.push('open-store'),
    });
    await vi.waitFor(() => expect(store.getSnapshot().noticeStatus).toBe('loaded'));

    store.confirmPrimary();
    expect(store.getSnapshot().entry).toBeNull();
    // Must not launch external store before persistence finishes
    expect(events).toEqual(['persist-start:0.1.160']);

    resolvePersist();
    await vi.waitFor(() => expect(events).toEqual([
      'persist-start:0.1.160',
      'persist-done:0.1.160',
      'open-store',
    ]));

    // Persistence rejection must still invoke onUpdate (fail-safe)
    const onUpdateAfterErr = vi.fn();
    const failStore = new MobileUpdateNoticeStore({
      client: okFake.client,
      onPreviewUpdateConfirmed: async () => {
        throw new Error('storage write failed');
      },
    });
    failStore.showBundleUpdate({
      version: '0.1.48',
      currentVersion: '0.1.47',
      preferredUrl: 'itms-apps://itunes.apple.com/app/id6788711632',
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      onUpdate: onUpdateAfterErr,
    });
    await vi.waitFor(() => expect(failStore.getSnapshot().noticeStatus).toBe('loaded'));
    failStore.confirmPrimary();
    await vi.waitFor(() => expect(onUpdateAfterErr).toHaveBeenCalledOnce());
  });
});

describe('runAutoMobileReleaseNoticeCheck', () => {
  it('initializes cursor silently on fresh install without popping up', async () => {
    const { client, fetchImpl } = makeFakeClient({ indexResult: { status: 'ok', data: ['0.1.160'] } });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: null }),
      writeLastSeen,
    });

    expect(outcome).toBe('initialized-fresh-install');
    expect(writeLastSeen).toHaveBeenCalledWith('0.1.160');
    expect(store.getSnapshot().entry).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not overwrite cursor when storage read fails', async () => {
    const { client } = makeFakeClient({ indexResult: { status: 'ok', data: ['0.1.160'] } });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: false }),
      writeLastSeen,
    });

    expect(outcome).toBe('storage-error');
    expect(writeLastSeen).not.toHaveBeenCalled();
  });

  it('catches intermediate mobile notice on multi-version jump where latest was skipped, and advances cursor on dismiss', async () => {
    // 0.1.158 -> 0.1.160 where 0.1.160 was desktop-only (not in mobile index) but 0.1.159 has mobile notes
    const { client } = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.159'] },
      notices: { '0.1.159': NOTICE_159 },
    });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: '0.1.158' }),
      readPreviewed: async () => ({ ok: true, version: null }),
      writeLastSeen,
    });

    expect(outcome).toBe('shown');
    expect(store.getSnapshot().entry?.mode).toBe('post-update-notice');
    expect(store.getSnapshot().notice?.version).toBe('0.1.159');
    // Must not advance before the user actually closes the notice
    expect(writeLastSeen).not.toHaveBeenCalled();

    store.close();
    expect(writeLastSeen).toHaveBeenCalledWith('0.1.160');
  });

  it('advances cursor silently on desktop-only bump with no mobile changes in range', async () => {
    const { client } = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.159'] },
    });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: '0.1.159' }),
      readPreviewed: async () => ({ ok: true, version: null }),
      writeLastSeen,
    });

    expect(outcome).toBe('no-mobile-changes-advanced');
    expect(writeLastSeen).toHaveBeenCalledWith('0.1.160');
    expect(store.getSnapshot().entry).toBeNull();
  });

  it('preserves cursor on network error so the next launch can retry', async () => {
    const { client } = makeFakeClient({ indexResult: { status: 'error' } });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: '0.1.159' }),
      readPreviewed: async () => ({ ok: true, version: null }),
      writeLastSeen,
    });

    expect(outcome).toBe('network-error');
    expect(writeLastSeen).not.toHaveBeenCalled();
    expect(store.getSnapshot().entry).toBeNull();
  });

  it('skips post-update popup with zero network requests when user already previewed and confirmed >= current version', async () => {
    const { client, fetchImpl } = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.160', '0.1.159'] },
      notices: { '0.1.160': NOTICE_160, '0.1.159': NOTICE_159 },
    });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: '0.1.159' }),
      readPreviewed: async () => ({ ok: true, version: '0.1.160' }),
      writeLastSeen,
    });

    expect(outcome).toBe('already-previewed-advanced');
    expect(writeLastSeen).toHaveBeenCalledWith('0.1.160');
    expect(store.getSnapshot().entry).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('shows only unseen newer notices when upgrading past an earlier previewed version', async () => {
    // User previewed 0.1.159 before updating, later jumped from 0.1.158 directly to 0.1.160
    const { client } = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.160', '0.1.159'] },
      notices: { '0.1.160': NOTICE_160, '0.1.159': NOTICE_159 },
    });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: '0.1.158' }),
      readPreviewed: async () => ({ ok: true, version: '0.1.159' }),
      writeLastSeen,
    });

    expect(outcome).toBe('shown');
    const entry = store.getSnapshot().entry;
    expect(entry?.mode).toBe('post-update-notice');
    expect(entry?.mode === 'post-update-notice' ? entry.versions : []).toEqual(['0.1.160']);
    expect(store.getSnapshot().notice?.version).toBe('0.1.160');
  });

  it('falls back to showing notice when previewed storage read fails (never swallows unread notice)', async () => {
    const { client } = makeFakeClient({
      indexResult: { status: 'ok', data: ['0.1.160'] },
      notices: { '0.1.160': NOTICE_160 },
    });
    const store = new MobileUpdateNoticeStore({ client });
    const writeLastSeen = vi.fn(async () => true);

    const outcome = await runAutoMobileReleaseNoticeCheck({
      enabled: true,
      cdnBaseUrl: 'https://cdn.example',
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      client,
      store,
      readLastSeen: async () => ({ ok: true, version: '0.1.159' }),
      readPreviewed: async () => ({ ok: false }),
      writeLastSeen,
    });

    expect(outcome).toBe('shown');
    expect(store.getSnapshot().notice?.version).toBe('0.1.160');
  });
});
