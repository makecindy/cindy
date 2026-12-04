import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMembership } from '@cindy/auth-client';
import {
  clearActiveDesktopOrgSplash,
  parseOrgSplashMediaUrl,
  readActiveDesktopOrgSplashSync,
  readOrgSplashMediaFile,
  sniffSplashImageExt,
  syncDesktopOrgSplashCache,
} from '../orgSplashCache';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function makeOrgMembership(overrides: Partial<AuthMembership> = {}): AuthMembership {
  return {
    id: 'm-org-1',
    kind: 'org',
    role: 'member',
    displayName: 'Alice',
    email: 'alice@acme.test',
    orgId: 'org-1',
    orgName: 'Acme',
    orgLogoUrl: null,
    orgSplash: {
      version: 1,
      fitMode: 'cover',
      desktop: {
        lightUrl: 'https://cdn.example.test/desktop-light.png',
        darkUrl: 'https://cdn.example.test/desktop-dark.webp',
        bgLight: '#F2F2ED',
        bgDark: '#181818',
      },
      mobile: {
        lightUrl: null,
        darkUrl: null,
        bgLight: null,
        bgDark: null,
        statusBarLight: null,
        statusBarDark: null,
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

describe('orgSplashCache (Desktop)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-org-splash-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sniffs PNG/JPEG/WebP magic headers and rejects HTML/unknown bytes', () => {
    expect(sniffSplashImageExt(PNG_BYTES)).toBe('png');
    expect(sniffSplashImageExt(WEBP_BYTES)).toBe('webp');
    expect(sniffSplashImageExt(Buffer.from('<html>not image</html>'))).toBeNull();
  });

  it('downloads, caches atomically, serves via cindy-media://org-splash/, and skips re-download on unchanged version', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.endsWith('.webp') ? WEBP_BYTES : PNG_BYTES;
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const membership = makeOrgMembership();
    await syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership, fetchImpl: fetchMock });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const active = readActiveDesktopOrgSplashSync(tmpDir);
    expect(active).not.toBeNull();
    expect(active?.orgId).toBe('org-1');
    expect(active?.fitMode).toBe('cover');
    expect(active?.lightSrc).toMatch(/^cindy-media:\/\/org-splash\/[a-f0-9]{64}\.png$/);
    expect(active?.darkSrc).toMatch(/^cindy-media:\/\/org-splash\/[a-f0-9]{64}\.webp$/);

    // Media protocol reader returns exact bytes & mime
    const loaded = await readOrgSplashMediaFile(tmpDir, active!.lightSrc!);
    expect(loaded.mimeType).toBe('image/png');
    expect(loaded.buffer.equals(PNG_BYTES)).toBe(true);

    // Rejects path traversal
    expect(parseOrgSplashMediaUrl('cindy-media://org-splash/../secret.png')).toBeNull();

    // Unchanged version performs zero network requests
    await syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership, fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears active pointer when switching to personal account, server disables splash, or logout', async () => {
    const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).not.toBeNull();

    // Server returns orgSplash: null (disabled)
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership({ orgSplash: null }),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();

    // Re-cache then switch to personal
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).not.toBeNull();
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership({ kind: 'personal', orgId: null, orgName: null, orgSplash: undefined }),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();

    // Re-cache then explicit clear on logout
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });
    clearActiveDesktopOrgSplash(tmpDir);
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();
  });

  it('preserves same-org cache on legacy server (orgSplash: undefined) but clears on org switch', async () => {
    const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });

    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership({ orgSplash: undefined }),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)?.orgId).toBe('org-1');

    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership({ orgId: 'org-2', orgSplash: undefined }),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();
  });
});
