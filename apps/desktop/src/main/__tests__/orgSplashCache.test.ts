import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMembership } from '@cindy/auth-client';
import {
  clearActiveDesktopOrgSplash,
  ORG_SPLASH_CACHE_DIR,
  ORG_SPLASH_MAX_BYTES,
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

  it('invalidates in-flight downloads when cleared or superseded by another org', async () => {
    let releaseOrg1!: () => void;
    const org1Gate = new Promise<void>((resolve) => { releaseOrg1 = resolve; });
    let org1Signal: AbortSignal | undefined;
    const org2Bytes = Buffer.concat([PNG_BYTES, Buffer.from([9, 8, 7])]);

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('org1')) {
        org1Signal = init?.signal ?? undefined;
        await org1Gate;
        return new Response(PNG_BYTES, { status: 200 });
      }
      return new Response(org2Bytes, { status: 200 });
    }) as unknown as typeof fetch;

    const org1 = makeOrgMembership({
      orgId: 'org-1',
      orgSplash: {
        ...makeOrgMembership().orgSplash!,
        desktop: { lightUrl: 'https://cdn.example.test/org1.png', darkUrl: null, bgLight: '#FFFFFF', bgDark: null },
      },
    });
    const org2 = makeOrgMembership({
      orgId: 'org-2',
      orgSplash: {
        ...makeOrgMembership().orgSplash!,
        desktop: { lightUrl: 'https://cdn.example.test/org2.png', darkUrl: null, bgLight: '#101010', bgDark: null },
      },
    });

    // Logout/clear while org-1 is downloading must prevent stale manifest publication.
    const firstSync = syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership: org1, fetchImpl: fetchMock });
    clearActiveDesktopOrgSplash(tmpDir);
    expect(org1Signal?.aborted).toBe(true);
    releaseOrg1();
    await firstSync;
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();

    // Switching from org-1 to org-2 while org-1 is in flight must keep org-2 manifest and files intact.
    const org1Gate2 = new Promise<void>((resolve) => { releaseOrg1 = resolve; });
    const fetchMock2 = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('org1')) {
        await org1Gate2;
        return new Response(PNG_BYTES, { status: 200 });
      }
      return new Response(org2Bytes, { status: 200 });
    }) as unknown as typeof fetch;

    const slowOrg1 = syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership: org1, fetchImpl: fetchMock2 });
    await syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership: org2, fetchImpl: fetchMock2 });
    releaseOrg1();
    await slowOrg1;

    const active = readActiveDesktopOrgSplashSync(tmpDir);
    expect(active?.orgId).toBe('org-2');
    const cachedFiles = fs.readdirSync(path.join(tmpDir, ORG_SPLASH_CACHE_DIR));
    expect(cachedFiles.length).toBe(1);
    const loaded = await readOrgSplashMediaFile(tmpDir, active!.lightSrc!);
    expect(loaded.buffer.equals(org2Bytes)).toBe(true);
  });

  it('deduplicates concurrent syncs for the same org and version', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      await gate;
      return new Response(String(input).endsWith('.webp') ? WEBP_BYTES : PNG_BYTES, { status: 200 });
    }) as unknown as typeof fetch;

    const membership = makeOrgMembership();
    const p1 = syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership, fetchImpl: fetchMock });
    const p2 = syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership, fetchImpl: fetchMock });
    release();
    await Promise.all([p1, p2]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readActiveDesktopOrgSplashSync(tmpDir)?.orgId).toBe('org-1');
  });

  it('aborts streaming responses that exceed 8MB even when Content-Length is omitted', async () => {
    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkSize = 1024 * 1024; // 1MB chunks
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

    const membership = makeOrgMembership({
      orgSplash: {
        ...makeOrgMembership().orgSplash!,
        desktop: { lightUrl: 'https://cdn.example.test/huge.png', darkUrl: null, bgLight: null, bgDark: null },
      },
    });
    await syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership, fetchImpl: fetchMock });

    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(Math.floor(ORG_SPLASH_MAX_BYTES / chunkSize) + 2);
  });
});
