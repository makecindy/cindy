import { describe, expect, it, vi } from 'vitest';
import type { AuthMembership } from '@cindy/auth-client';
import {
  clearActiveMobileOrgSplash,
  MOBILE_ORG_SPLASH_MAX_BYTES,
  readActiveMobileOrgSplashSync,
  resolveMobileOrgSplashPresentation,
  syncMobileOrgSplashCache,
  type MobileOrgSplashFsAdapter,
} from '../orgSplashCache';

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function createMemoryFs(): MobileOrgSplashFsAdapter {
  const texts = new Map<string, string>();
  const blobs = new Map<string, Uint8Array>();
  return {
    readTextSync: (name) => texts.get(name) ?? null,
    fileExistsSync: (name) => texts.has(name) || blobs.has(name),
    fileUri: (name) => `file:///mock/org-splash/${name}`,
    writeText: async (name, text) => { texts.set(name, text); },
    writeBytes: async (name, bytes) => { blobs.set(name, bytes); },
    deleteFile: (name) => { texts.delete(name); blobs.delete(name); },
    listFiles: () => [...new Set([...texts.keys(), ...blobs.keys()])],
  };
}

function makeMembership(overrides: Partial<AuthMembership> = {}): AuthMembership {
  return {
    id: 'm-1',
    kind: 'org',
    role: 'member',
    displayName: 'Bob',
    email: 'bob@acme.test',
    orgId: 'org-1',
    orgName: 'Acme',
    orgLogoUrl: null,
    orgSplash: {
      version: 2,
      fitMode: 'cover',
      desktop: {
        lightUrl: 'https://cdn.example.test/desktop-light.png',
        darkUrl: null,
        bgLight: '#F2F2ED',
        bgDark: '#181818',
      },
      mobile: {
        lightUrl: 'https://cdn.example.test/mobile-light.png',
        darkUrl: 'https://cdn.example.test/mobile-dark.webp',
        bgLight: '#FFFFFF',
        bgDark: '#111111',
        statusBarLight: 'dark',
        statusBarDark: 'light',
      },
      tablet: {
        lightUrl: null,
        darkUrl: null,
        bgLight: null,
        bgDark: null,
      },
    },
    ...overrides,
  };
}

describe('Mobile orgSplashCache', () => {
  it('downloads only mobile slot on phones and resolves light/dark presentation + statusBarStyle', async () => {
    const fs = createMemoryFs();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return new Response(url.endsWith('.webp') ? WEBP_BYTES : PNG_BYTES, { status: 200 });
    }) as unknown as typeof fetch;

    await syncMobileOrgSplashCache(makeMembership(), { fsAdapter: fs, fetchImpl: fetchMock, isTablet: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const active = readActiveMobileOrgSplashSync(fs);
    expect(active).not.toBeNull();
    const light = resolveMobileOrgSplashPresentation(active, { theme: 'light', isTablet: false, isLandscape: false });
    expect(light).toMatchObject({
      backgroundColor: '#FFFFFF',
      statusBarStyle: 'dark',
      fitMode: 'cover',
    });
    expect(light?.uri).toMatch(/^file:\/\/\/mock\/org-splash\/.*\.png$/);

    const dark = resolveMobileOrgSplashPresentation(active, { theme: 'dark', isTablet: false, isLandscape: false });
    expect(dark).toMatchObject({
      backgroundColor: '#111111',
      statusBarStyle: 'light',
    });
    expect(dark?.uri).toMatch(/^file:\/\/\/mock\/org-splash\/.*\.webp$/);
  });

  it.each([
    { theme: 'dark', bg: null, style: null, expected: 'dark' },
    { theme: 'light', bg: null, style: null, expected: 'light' },
    { theme: 'dark', bg: null, style: 'light', expected: 'light' },
    { theme: 'dark', bg: '#111111', style: null, expected: 'light' },
  ] as const)('resolves status bar fallback for $theme with background $bg and style $style', async ({
    theme, bg, style, expected,
  }) => {
    const fs = createMemoryFs();
    const membership = makeMembership();
    const splash = membership.orgSplash!;
    const mobile = theme === 'dark'
      ? { ...splash.mobile, darkUrl: null, bgDark: bg, statusBarDark: style }
      : { ...splash.mobile, lightUrl: null, bgLight: bg, statusBarLight: style };
    await syncMobileOrgSplashCache({ ...membership, orgSplash: { ...splash, mobile } }, {
      fsAdapter: fs,
      fetchImpl: vi.fn(async () => new Response(PNG_BYTES)),
      isTablet: false,
    });
    const active = readActiveMobileOrgSplashSync(fs);
    const chosen = resolveMobileOrgSplashPresentation(active, { theme, isTablet: false, isLandscape: false });
    expect(chosen).toMatchObject({
      backgroundColor: bg ?? (theme === 'dark' ? '#FFFFFF' : '#111111'),
      statusBarStyle: expected,
    });
  });

  it('on tablet falls back to desktop landscape or mobile portrait when dedicated tablet artwork is omitted', async () => {
    const fs = createMemoryFs();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const bytes = url.includes('desktop')
        ? new Uint8Array([...PNG_BYTES, 1, 2, 3])
        : url.endsWith('.webp')
          ? WEBP_BYTES
          : PNG_BYTES;
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch;

    await syncMobileOrgSplashCache(makeMembership(), { fsAdapter: fs, fetchImpl: fetchMock, isTablet: true });
    const active = readActiveMobileOrgSplashSync(fs);

    const padLandscape = resolveMobileOrgSplashPresentation(active, { theme: 'light', isTablet: true, isLandscape: true });
    const padPortrait = resolveMobileOrgSplashPresentation(active, { theme: 'light', isTablet: true, isLandscape: false });
    expect(padLandscape?.backgroundColor).toBe('#F2F2ED');
    expect(padPortrait?.backgroundColor).toBe('#FFFFFF');
    expect(padLandscape?.uri).not.toBe(padPortrait?.uri);
  });

  it('clears cache when disabled, switched to personal, or logged out', async () => {
    const fs = createMemoryFs();
    const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;

    await syncMobileOrgSplashCache(makeMembership(), { fsAdapter: fs, fetchImpl: fetchMock });
    expect(readActiveMobileOrgSplashSync(fs)).not.toBeNull();

    await syncMobileOrgSplashCache(makeMembership({ orgSplash: null }), { fsAdapter: fs, fetchImpl: fetchMock });
    expect(readActiveMobileOrgSplashSync(fs)).toBeNull();

    await syncMobileOrgSplashCache(makeMembership(), { fsAdapter: fs, fetchImpl: fetchMock });
    clearActiveMobileOrgSplash(fs);
    expect(readActiveMobileOrgSplashSync(fs)).toBeNull();
  });

  it('invalidates in-flight downloads on logout/clear and org switch so stale tasks never republish or prune new files', async () => {
    const fs = createMemoryFs();
    let releaseOrg1!: () => void;
    const org1Gate = new Promise<void>((resolve) => { releaseOrg1 = resolve; });
    let org1Signal: AbortSignal | undefined;
    const org2Bytes = new Uint8Array([...PNG_BYTES, 7, 8, 9]);

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('org1')) {
        org1Signal = init?.signal ?? undefined;
        await org1Gate;
        return new Response(PNG_BYTES, { status: 200 });
      }
      return new Response(org2Bytes, { status: 200 });
    }) as unknown as typeof fetch;

    const org1 = makeMembership({
      orgId: 'org-1',
      orgSplash: {
        ...makeMembership().orgSplash!,
        mobile: {
          ...makeMembership().orgSplash!.mobile,
          lightUrl: 'https://cdn.example.test/org1-mobile.png',
          darkUrl: null,
        },
      },
    });
    const org2 = makeMembership({
      orgId: 'org-2',
      orgSplash: {
        ...makeMembership().orgSplash!,
        mobile: {
          ...makeMembership().orgSplash!.mobile,
          lightUrl: 'https://cdn.example.test/org2-mobile.png',
          darkUrl: null,
        },
      },
    });

    const firstSync = syncMobileOrgSplashCache(org1, { fsAdapter: fs, fetchImpl: fetchMock });
    clearActiveMobileOrgSplash(fs);
    expect(org1Signal?.aborted).toBe(true);
    releaseOrg1();
    await firstSync;
    expect(readActiveMobileOrgSplashSync(fs)).toBeNull();

    const org1Gate2 = new Promise<void>((resolve) => { releaseOrg1 = resolve; });
    const fetchMock2 = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('org1')) {
        await org1Gate2;
        return new Response(PNG_BYTES, { status: 200 });
      }
      return new Response(org2Bytes, { status: 200 });
    }) as unknown as typeof fetch;

    const slowOrg1 = syncMobileOrgSplashCache(org1, { fsAdapter: fs, fetchImpl: fetchMock2 });
    await syncMobileOrgSplashCache(org2, { fsAdapter: fs, fetchImpl: fetchMock2 });
    releaseOrg1();
    await slowOrg1;

    const active = readActiveMobileOrgSplashSync(fs);
    expect(active?.orgId).toBe('org-2');
    expect(active?.mobile.lightUri).not.toBeNull();
  });

  it('deduplicates concurrent syncs (login + loadMe) and skips disk writes when already cached', async () => {
    const fs = createMemoryFs();
    const writeTextSpy = vi.spyOn(fs, 'writeText');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      await gate;
      return new Response(String(input).endsWith('.webp') ? WEBP_BYTES : PNG_BYTES, { status: 200 });
    }) as unknown as typeof fetch;

    const membership = makeMembership();
    const loginSync = syncMobileOrgSplashCache(membership, { fsAdapter: fs, fetchImpl: fetchMock, isTablet: false });
    const loadMeSync = syncMobileOrgSplashCache(membership, { fsAdapter: fs, fetchImpl: fetchMock, isTablet: false });
    release();
    await Promise.all([loginSync, loadMeSync]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(writeTextSpy).toHaveBeenCalledTimes(1);

    await syncMobileOrgSplashCache(membership, { fsAdapter: fs, fetchImpl: fetchMock, isTablet: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(writeTextSpy).toHaveBeenCalledTimes(1);
  });

  it('stops streaming downloads over 8MB when Content-Length is missing', async () => {
    const fs = createMemoryFs();
    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkSize = 1024 * 1024;
    const fetchMock = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          const chunk = new Uint8Array(chunkSize);
          if (chunksPulled === 1) chunk.set(PNG_BYTES, 0);
          controller.enqueue(chunk);
          if (chunksPulled >= 20) controller.close();
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const membership = makeMembership({
      orgSplash: {
        ...makeMembership().orgSplash!,
        mobile: {
          ...makeMembership().orgSplash!.mobile,
          lightUrl: 'https://cdn.example.test/huge.png',
          darkUrl: null,
        },
      },
    });
    await syncMobileOrgSplashCache(membership, { fsAdapter: fs, fetchImpl: fetchMock });

    expect(readActiveMobileOrgSplashSync(fs)).toBeNull();
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(Math.floor(MOBILE_ORG_SPLASH_MAX_BYTES / chunkSize) + 2);
  });

  it('coalesces tablet and phone URLs and skips unreachable desktop fallback', async () => {
    const fs = createMemoryFs();
    const sharedLightUrl = 'https://cdn.example.test/shared-light.png';
    const sharedDarkUrl = 'https://cdn.example.test/shared-dark.webp';
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return new Response(url === sharedDarkUrl ? WEBP_BYTES : PNG_BYTES, { status: 200 });
    }) as unknown as typeof fetch;

    const membership = makeMembership({
      orgSplash: {
        version: 3,
        fitMode: 'cover',
        desktop: {
          lightUrl: sharedLightUrl,
          darkUrl: 'https://cdn.example.test/unused-desktop-dark.webp',
          bgLight: '#FFFFFF',
          bgDark: '#101010',
        },
        mobile: {
          lightUrl: sharedLightUrl,
          darkUrl: sharedDarkUrl,
          bgLight: '#FFFFFF',
          bgDark: '#101010',
          statusBarLight: 'dark',
          statusBarDark: 'light',
        },
        tablet: {
          lightUrl: sharedLightUrl,
          darkUrl: null,
          bgLight: '#FFFFFF',
          bgDark: null,
        },
      },
    });

    await syncMobileOrgSplashCache(membership, { fsAdapter: fs, fetchImpl: fetchMock, isTablet: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const active = readActiveMobileOrgSplashSync(fs);
    expect(active).not.toBeNull();
    expect(active?.mobile.lightUri).toBeTruthy();
    expect(active?.tablet.lightUri).toBe(active?.mobile.lightUri);
    expect(active?.mobile.darkUri).toBeTruthy();
    expect(active?.desktopFallback.darkUri).toBeNull();
    await syncMobileOrgSplashCache(membership, { fsAdapter: fs, fetchImpl: fetchMock, isTablet: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('leaves the background unset for a dedicated image without a themed background', async () => {
    const fs = createMemoryFs();
    const membership = makeMembership();
    const splash = membership.orgSplash!;
    await syncMobileOrgSplashCache({
      ...membership,
      orgSplash: { ...splash, mobile: { ...splash.mobile, bgDark: null, statusBarDark: null } },
    }, {
      fsAdapter: fs,
      fetchImpl: vi.fn(async () => new Response(PNG_BYTES)),
      isTablet: false,
    });
    const active = readActiveMobileOrgSplashSync(fs);
    expect(resolveMobileOrgSplashPresentation(active, {
      theme: 'dark', isTablet: false, isLandscape: false,
    })).toMatchObject({ backgroundColor: null, statusBarStyle: 'light' });
  });
});
