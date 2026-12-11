import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthMembership } from '@cindy/auth-client';
import { AUTH_STARTUP_HINTS_SYNC_CHANNEL } from '../../shared/orgSplash';
import { createBlobStore } from '../cindy-media/blobStore';
import { fileSymlinkFixture } from '../cindy-media/__tests__/fileSymlinkFixture';
import {
  clearActiveDesktopOrgSplash,
  ORG_SPLASH_MANIFEST_FILE,
  ORG_SPLASH_MAX_BYTES,
  parseOrgSplashMediaUrl,
  readActiveDesktopOrgSplashSync,
  readOrgSplashMediaFile,
  registerAuthStartupHintsIpc,
  sniffSplashImageExt,
  syncDesktopOrgSplashCache,
} from '../orgSplashCache';

const directoryLinkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';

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

    expect(fs.existsSync(path.join(tmpDir, 'org-splash-cache'))).toBe(false);
    const store = createBlobStore({ getUserDataDir: () => tmpDir });
    const listing = await store.listBlobFiles('org-splash');
    expect(listing.entries).toHaveLength(2);

    const loaded = await readOrgSplashMediaFile(tmpDir, active!.lightSrc!);
    expect(loaded.mimeType).toBe('image/png');
    expect(loaded.buffer.equals(PNG_BYTES)).toBe(true);

    const accountBlob = await store.writeBlob({ buffer: PNG_BYTES, mimeType: 'image/png' });
    expect(accountBlob.url).not.toBe(active!.lightSrc);
    expect(store.parseBlobUrl(active!.lightSrc!)).toBeNull();
    await store.deleteBlobFile(accountBlob.hash, accountBlob.ext);
    expect((await readOrgSplashMediaFile(tmpDir, active!.lightSrc!)).buffer.equals(PNG_BYTES)).toBe(true);

    expect(parseOrgSplashMediaUrl('cindy-media://org-splash/../secret.png')).toBeNull();

    await syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership, fetchImpl: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reuses the cached file when its URL moves to the other theme', async () => {
    const fetchImpl = vi.fn(async () => new Response(PNG_BYTES));
    const membership = makeOrgMembership();
    const splash = membership.orgSplash!;
    const url = splash.desktop.darkUrl;
    const sync = (lightUrl: string | null, darkUrl: string | null) =>
      syncDesktopOrgSplashCache({
        userDataPath: tmpDir,
        membership: { ...membership, orgSplash: { ...splash, desktop: { ...splash.desktop, lightUrl, darkUrl } } },
        fetchImpl,
      });
    await sync(null, url);
    const original = readActiveDesktopOrgSplashSync(tmpDir)?.darkSrc;
    expect(original).toBeTruthy();
    await sync(url, null);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toMatchObject({ lightSrc: original, darkSrc: null });
  });

  it('clears active pointer when switching to personal account, server disables splash, or logout', async () => {
    const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).not.toBeNull();

    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership({ orgSplash: null }),
      fetchImpl: fetchMock,
    });
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();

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

    const firstSync = syncDesktopOrgSplashCache({ userDataPath: tmpDir, membership: org1, fetchImpl: fetchMock });
    clearActiveDesktopOrgSplash(tmpDir);
    expect(org1Signal?.aborted).toBe(true);
    releaseOrg1();
    await firstSync;
    expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();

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
    const store = createBlobStore({ getUserDataDir: () => tmpDir });
    const listing = await store.listBlobFiles('org-splash');
    expect(listing.entries).toHaveLength(1);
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

  it('keeps the legacy boolean reply and returns startup artwork only to trusted callers', async () => {
    const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });

    type Event = { trusted: boolean; returnValue: unknown };
    const handlers = new Map<string, (event: Event, includeOrgSplash?: unknown) => void>();
    registerAuthStartupHintsIpc<Event>({
      ipcMain: {
        on: (channel, listener) => {
          handlers.set(channel, listener);
        },
      },
      getUserDataPath: () => tmpDir,
      hasPersistedSession: () => true,
      isTrustedEvent: (event) => event.trusted,
    });

    const handler = handlers.get(AUTH_STARTUP_HINTS_SYNC_CHANNEL);
    expect(handler).toBeTypeOf('function');

    const legacyEvent: Event = { trusted: true, returnValue: undefined };
    handler!(legacyEvent);
    expect(legacyEvent.returnValue).toBe(true);

    const untrustedEvent: Event = { trusted: false, returnValue: undefined };
    handler!(untrustedEvent, true);
    expect(untrustedEvent.returnValue).toBeNull();

    const invalidRequest: Event = { trusted: true, returnValue: undefined };
    handler!(invalidRequest, 'true');
    expect(invalidRequest.returnValue).toBeNull();

    const trustedEvent: Event = { trusted: true, returnValue: undefined };
    handler!(trustedEvent, true);
    expect(trustedEvent.returnValue).toMatchObject({
      hasPersistedSession: true,
      orgSplash: { orgId: 'org-1', fitMode: 'cover' },
    });
  });

  it('allows a redirected userData root while rejecting non-canonical query/hash URLs', async () => {
    const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: fetchMock,
    });

    const redirectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-org-splash-link-'));
    try {
      const linkedUserData = path.join(redirectRoot, 'userData-link');
      fs.symlinkSync(tmpDir, linkedUserData, directoryLinkType);
      const active = readActiveDesktopOrgSplashSync(linkedUserData);
      expect(active?.lightSrc).toBeTruthy();

      const loaded = await readOrgSplashMediaFile(linkedUserData, active!.lightSrc!);
      expect(loaded.buffer.equals(PNG_BYTES)).toBe(true);

      expect(parseOrgSplashMediaUrl(`${active!.lightSrc!}?v=1`)).toBeNull();
      expect(parseOrgSplashMediaUrl(`${active!.lightSrc!}#frag`)).toBeNull();
      await expect(readOrgSplashMediaFile(linkedUserData, `${active!.lightSrc!}?v=1`)).rejects.toThrow('cindy-media:');
    } finally {
      fs.rmSync(redirectRoot, { recursive: true, force: true });
    }
  });

  it('distinguishes file identities above the Number safe-integer range', async () => {
    await syncDesktopOrgSplashCache({
      userDataPath: tmpDir,
      membership: makeOrgMembership(),
      fetchImpl: vi.fn(async () => new Response(PNG_BYTES)),
    });
    const url = readActiveDesktopOrgSplashSync(tmpDir)!.lightSrc!;
    const parsed = parseOrgSplashMediaUrl(url)!;
    const target = path.join(
      fs.realpathSync(tmpDir),
      'cindy-media',
      'org-splash',
      parsed.hash.slice(0, 2),
      parsed.filename,
    );
    const lstat = fs.promises.lstat.bind(fs.promises);
    const open = fs.promises.open.bind(fs.promises);
    const pathIno = 2n ** 53n;
    const handleIno = pathIno + 1n;
    const statSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (candidate, opts) => {
      const stat = await lstat(candidate, opts);
      if (candidate === target) stat.ino = typeof stat.ino === 'bigint' ? pathIno : Number(pathIno);
      return stat;
    });
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (candidate, flags, mode) => {
      const handle = await open(candidate, flags, mode);
      if (candidate === target) {
        const statHandle = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async (opts) => {
          const stat = await statHandle(opts);
          stat.ino = typeof stat.ino === 'bigint' ? handleIno : Number(handleIno);
          return stat;
        });
      }
      return handle;
    });
    try {
      await expect(readOrgSplashMediaFile(tmpDir, url)).rejects.toThrow('media changed while opening');
    } finally {
      openSpy.mockRestore();
      statSpy.mockRestore();
    }
  });

  it.each(['media', 'scope', 'bucket', 'file'] as const)(
    'rejects internal %s symlink without reading, overwriting, or deleting external bytes',
    async (level) => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-org-splash-outside-'));
      try {
        const hash = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');
        const filename = `${hash}.png`;
        const externalSecret = Buffer.concat([PNG_BYTES, Buffer.from('EXTERNAL_SECRET')]);
        const parts = ['cindy-media', 'org-splash', hash.slice(0, 2), filename];
        const depth = ['media', 'scope', 'bucket', 'file'].indexOf(level);
        const target = level === 'file'
          ? path.join(outside, 'secret.png')
          : path.join(outside, ...parts.slice(depth + 1));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, externalSecret);

        const physicalUserData = fs.realpathSync(tmpDir);
        const link = path.join(physicalUserData, ...parts.slice(0, depth + 1));
        fs.mkdirSync(path.dirname(link), { recursive: true });
        const fixture = level === 'file' ? fileSymlinkFixture(target, link) : undefined;
        if (!fixture) {
          fs.symlinkSync(outside, link, directoryLinkType);
        }

        fs.writeFileSync(
          path.join(physicalUserData, ORG_SPLASH_MANIFEST_FILE),
          JSON.stringify({
            orgId: 'org-1',
            version: 1,
            fitMode: 'cover',
            lightUrl: 'https://cdn.example.test/desktop-light.png',
            darkUrl: null,
            lightFile: filename,
            darkFile: null,
            bgLight: null,
            bgDark: null,
          }),
        );

        try {
          const url = `cindy-media://org-splash/${filename}`;
          await expect(readOrgSplashMediaFile(tmpDir, url)).rejects.toThrow(/cindy-media:.*symlink/);

          if (level !== 'file') {
            expect(readActiveDesktopOrgSplashSync(tmpDir)).toBeNull();
          }

          const fetchMock = vi.fn(async () => new Response(PNG_BYTES, { status: 200 })) as unknown as typeof fetch;
          await syncDesktopOrgSplashCache({
            userDataPath: tmpDir,
            membership: makeOrgMembership({
              orgSplash: {
                ...makeOrgMembership().orgSplash!,
                version: 2,
                desktop: { lightUrl: 'https://cdn.example.test/new.png', darkUrl: null, bgLight: null, bgDark: null },
              },
            }),
            fetchImpl: fetchMock,
          });
          fixture?.expectIntact();

          await syncDesktopOrgSplashCache({
            userDataPath: tmpDir,
            membership: makeOrgMembership({ orgSplash: null }),
            fetchImpl: fetchMock,
          });

          expect(fs.readFileSync(target).equals(externalSecret)).toBe(true);
          expect(fs.readdirSync(path.dirname(target))).toEqual([path.basename(target)]);
        } finally {
          fixture?.restore();
        }
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});
