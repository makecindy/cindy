import { describe, expect, it, vi } from 'vitest';
import type { AuthMembership } from '@cindy/auth-client';
import {
  clearActiveMobileOrgSplash,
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
    // Phone should only fetch mobile light + dark (not desktop)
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

  it('on tablet falls back to desktop landscape or mobile portrait when dedicated tablet artwork is omitted', async () => {
    const fs = createMemoryFs();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      // Differentiate bytes so desktop and mobile get distinct local filenames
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
});
