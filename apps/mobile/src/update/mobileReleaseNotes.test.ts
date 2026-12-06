import { describe, expect, it, vi } from 'vitest';
import {
  compareNoticeVersions,
  createMobileReleaseNotesClient,
  findNewerNoticeVersion,
  formatNoticeVersionDate,
  isAppStoreUrl,
  normalizeMobileReleaseNotes,
  parseNoticeIndex,
  selectVersionsInRange,
  type RawMobileReleaseNotes,
} from './mobileReleaseNotes';

const SAMPLE_NOTICE: RawMobileReleaseNotes = {
  version: '0.1.160',
  date: '2026-12-04',
  contentByLocale: {
    'zh-CN': {
      intro: '本次更新优化了移动端体验。',
      topics: [
        { id: 't1', emoji: '✨', title: '更新弹窗升级', text: '支持在弹窗中查看移动端专属亮点。' },
      ],
      sections: [
        { title: '修复', items: [{ name: '消息', list: ['修复弱网下草稿丢失问题'] }] },
      ],
    },
    en: {
      intro: 'This release improves the mobile experience.',
      topics: [
        { id: 't1', emoji: '✨', title: 'Redesigned Update Sheet', text: 'Preview mobile release notes right inside the sheet.' },
      ],
      sections: [],
    },
    ja: {
      intro: 'モバイル体験を改善しました。',
      topics: [{ id: 't1', title: 'アップデート表示の改善', text: 'アプリ内で変更点を確認できます。' }],
      sections: [],
    },
    ko: {
      intro: '모바일 경험을 개선했습니다.',
      topics: [{ id: 't1', title: '업데이트 시트 개편', text: '앱 내에서 변경 사항을 확인할 수 있습니다.' }],
      sections: [],
    },
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('mobileReleaseNotes pure helpers', () => {
  it('identifies App Store URLs vs enterprise/web install URLs', () => {
    expect(isAppStoreUrl('itms-apps://itunes.apple.com/app/id6788711632')).toBe(true);
    expect(isAppStoreUrl('https://apps.apple.com/app/id6788711632')).toBe(true);
    expect(isAppStoreUrl('itms-services://?action=download-manifest&url=https://example.com/app.plist')).toBe(false);
    expect(isAppStoreUrl('https://cindy.cn/download#ios')).toBe(false);
    expect(isAppStoreUrl('')).toBe(false);
    expect(isAppStoreUrl(null)).toBe(false);
  });

  it('parses, deduplicates, filters invalid entries, and sorts index descending', () => {
    expect(parseNoticeIndex([
      '0.1.158',
      { version: '0.1.160' },
      '0.1.159',
      '0.1.160',
      'not-a-version',
      null,
      '0.1.9',
    ])).toEqual(['0.1.160', '0.1.159', '0.1.158', '0.1.9']);
    expect(compareNoticeVersions('0.1.160', '0.1.159')).toBe(1);
    expect(formatNoticeVersionDate('0.1.160', '2026-12-04')).toBe('v0.1.160 · 2026-12-04');
    expect(formatNoticeVersionDate('0.1.160')).toBe('v0.1.160');
  });

  it('selects versions in (lastSeen, current] including skipped-latest jumps', () => {
    const index = ['0.1.162', '0.1.159', '0.1.157', '0.1.156', '0.1.155', '0.1.154', '0.1.153'];
    // Jumped 0.1.158 -> 0.1.160 where 0.1.160 was skipped (desktop-only): still catches 0.1.159
    expect(selectVersionsInRange(index, '0.1.158', '0.1.160')).toEqual(['0.1.159']);
    // Desktop-only bump 0.1.159 -> 0.1.160: empty range
    expect(selectVersionsInRange(index, '0.1.159', '0.1.160')).toEqual([]);
    // Caps multi-version jump to maxCount newest-first
    expect(selectVersionsInRange(index, '0.1.152', '0.1.162', 3)).toEqual(['0.1.162', '0.1.159', '0.1.157']);
    // No downgrade or same version
    expect(selectVersionsInRange(index, '0.1.160', '0.1.160')).toEqual([]);
    expect(selectVersionsInRange(index, '0.1.161', '0.1.160')).toEqual([]);
  });

  it('only accepts strictly newer notice versions for pre-update preview', () => {
    expect(findNewerNoticeVersion(['0.1.160', '0.1.159'], '0.1.159')).toBe('0.1.160');
    // Stale notice equal to or older than installed version must not be misattributed as new
    expect(findNewerNoticeVersion(['0.1.160', '0.1.159'], '0.1.160')).toBeNull();
    expect(findNewerNoticeVersion(['0.1.159'], '0.1.160')).toBeNull();
    expect(findNewerNoticeVersion([], '0.1.159')).toBeNull();
  });

  it('resolves all 13 mobile locale families with proper fallbacks', () => {
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'zh-CN')?.intro).toBe('本次更新优化了移动端体验。');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'zh-Hans-x-lzh')?.intro).toBe('本次更新优化了移动端体验。');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'zh-TW')?.intro).toBe('本次更新优化了移动端体验。');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'zh-Hant-x-lzh')?.intro).toBe('本次更新优化了移动端体验。');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'ja')?.intro).toBe('モバイル体験を改善しました。');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'ja-JP')?.intro).toBe('モバイル体験を改善しました。');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'ko')?.intro).toBe('모바일 경험을 개선했습니다.');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'en')?.intro).toBe('This release improves the mobile experience.');
    // Unlisted non-Chinese locale falls back to en before zh-CN
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'fr')?.intro).toBe('This release improves the mobile experience.');
    expect(normalizeMobileReleaseNotes(SAMPLE_NOTICE, 'pt-BR')?.intro).toBe('This release improves the mobile experience.');
  });

  it('prefers explicit zh-TW block when present for Traditional Chinese locales', () => {
    const withTw: RawMobileReleaseNotes = {
      ...SAMPLE_NOTICE,
      contentByLocale: {
        ...SAMPLE_NOTICE.contentByLocale,
        'zh-TW': { intro: '本次更新最佳化了行動端體驗。', topics: [], sections: [] },
      },
    };
    expect(normalizeMobileReleaseNotes(withTw, 'zh-TW')?.intro).toBe('本次更新最佳化了行動端體驗。');
    expect(normalizeMobileReleaseNotes(withTw, 'zh-Hant-x-lzh')?.intro).toBe('本次更新最佳化了行動端體驗。');
  });
});

describe('createMobileReleaseNotesClient', () => {
  it('distinguishes 404 (not-found) from 500/network errors', async () => {
    const client = createMobileReleaseNotesClient();
    const fetch404 = vi.fn(async () => new Response('not found', { status: 404 }));
    const fetch500 = vi.fn(async () => new Response('boom', { status: 500 }));
    const fetchErr = vi.fn(async () => { throw new Error('offline'); });

    await expect(client.fetchIndex('https://cdn.example', { fetchImpl: fetch404 })).resolves.toEqual({ status: 'not-found' });
    await expect(client.fetchIndex('https://cdn.example', { fetchImpl: fetch500 })).resolves.toEqual({ status: 'error', message: 'HTTP 500' });
    await expect(client.fetchIndex('https://cdn.example', { fetchImpl: fetchErr })).resolves.toEqual({ status: 'error', message: 'offline' });
  });

  it('coalesces concurrent in-flight requests and caches raw JSON across locale switches', async () => {
    const client = createMobileReleaseNotesClient();
    let resolveRes!: (res: Response) => void;
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => { resolveRes = resolve; }),
    );

    const p1 = client.fetchVersionNotice('https://cdn.example', '0.1.160', 'zh-CN', { fetchImpl: fetchMock });
    const p2 = client.fetchVersionNotice('https://cdn.example', '0.1.160', 'en', { fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveRes(jsonResponse(SAMPLE_NOTICE));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status === 'ok' && r1.data.intro).toBe('本次更新优化了移动端体验。');
    expect(r2.status === 'ok' && r2.data.intro).toBe('This release improves the mobile experience.');

    // Subsequent locale switch hits raw cache with zero network requests
    const r3 = await client.fetchVersionNotice('https://cdn.example', '0.1.160', 'ja', { fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r3.status === 'ok' && r3.data.intro).toBe('モバイル体験を改善しました。');
    expect(client.getCachedNotice('https://cdn.example', '0.1.160', 'ko')?.intro).toBe('모바일 경험을 개선했습니다.');
  });

  it('fetchPreviewNoticeForUpdate respects preferredNoticeVersion and guards against stale notices', async () => {
    const client = createMobileReleaseNotesClient();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/notice/mobile/index.json')) {
        return jsonResponse(['0.1.159', '0.1.160']);
      }
      if (url.includes('/notice/mobile/0.1.160.json')) {
        return jsonResponse(SAMPLE_NOTICE);
      }
      return new Response('missing', { status: 404 });
    });

    // Current is 0.1.160 -> latest in index is 0.1.160 (not newer) -> returns null instead of showing stale notice
    await expect(client.fetchPreviewNoticeForUpdate('https://cdn.example', {
      currentDesktopVersion: '0.1.160',
      locale: 'zh-CN',
      fetchImpl: fetchMock,
    })).resolves.toBeNull();

    // Current is 0.1.159 -> 0.1.160 is newer -> returns structured notice
    const newer = await client.fetchPreviewNoticeForUpdate('https://cdn.example', {
      currentDesktopVersion: '0.1.159',
      locale: 'zh-CN',
      fetchImpl: fetchMock,
    });
    expect(newer?.version).toBe('0.1.160');

    // Explicit preferredNoticeVersion skips index lookup and reads that exact notice
    client.clearCache();
    fetchMock.mockClear();
    const pinned = await client.fetchPreviewNoticeForUpdate('https://cdn.example', {
      currentDesktopVersion: '0.1.160',
      preferredNoticeVersion: '0.1.160',
      locale: 'en',
      fetchImpl: fetchMock,
    });
    expect(pinned?.intro).toBe('This release improves the mobile experience.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/notice/mobile/0.1.160.json');
  });
});
