// Real image decoder; injected media persistence verifies the owner guard and thumbnail contract.
import sharp from 'sharp';
import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  ingest: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
  keep: vi.fn(),
  db: {},
  scopedDb: vi.fn(),
  scope: {},
}));
vi.mock('../cindy-media/blobStore.js', () => ({
  createBlobStore: () => ({ readFile: h.read, parseBlobUrl: () => ({ hash: 'a'.repeat(64) }) }),
}));
vi.mock('../cindy-media/ingestCore.js', () => ({
  createMediaIngest: () => ({ ingestMedia: h.ingest }),
}));
vi.mock('../cindy-media/refCompensationJournal.js', () => ({
  createMediaRefCompensationJournal: () => ({
    captureMediaRefCompensationScope: () => h.scope,
    withMediaRefCompensation: vi.fn(),
  }),
}));
vi.mock('../cindy-media/ledger.js', () => ({ removeRefs: h.remove, removeRefsExceptHash: h.keep }));
vi.mock('../userDataPath.js', () => ({ getUserDataDir: () => '/unused' }));
vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: vi.fn(),
  getActiveAppSession: vi.fn(),
  isAppSessionBoundaryPending: vi.fn(),
}));
vi.mock('../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: h.db, drizzleWithPreSend: h.scopedDb }),
}));
import {
  clearProjectIconVariantCache,
  importProjectIcon,
  releasePreviousProjectImages,
  readProjectIconBytes,
} from '../projectIconMedia';
import { setSharpForTest } from '../utils/lazySharp';
beforeEach(() => {
  vi.resetAllMocks();
  clearProjectIconVariantCache();
  setSharpForTest(null);
  h.ingest.mockResolvedValue({ url: `cindy-media://blobs/${'a'.repeat(64)}.png` });
});
it('normalizes a real image into a square PNG before guarded owner-scoped ingestion', async () => {
  const input = await sharp({
    create: { width: 800, height: 400, channels: 3, background: '#336699' },
  })
    .jpeg()
    .toBuffer();
  const guard = vi.fn();
  const url = await importProjectIcon(
    `data:image/jpeg;base64,${input.toString('base64')}`,
    'local:/repo',
    guard,
  );
  const [params, db] = h.ingest.mock.calls[0];
  expect(await sharp(params.buffer).metadata()).toMatchObject({
    width: 256,
    height: 256,
    format: 'png',
  });
  expect(params).toMatchObject({
    isCache: false,
    mimeType: 'image/png',
    assertStillValid: guard,
    refCompensationScope: h.scope,
    refs: [{ refKind: 'integration-cache', refId: 'project-icon:local:/repo' }],
  });
  expect(db).toBe(h.db);
  expect(guard).toHaveBeenCalled();
  expect(url).toMatch(/^cindy-media:/);
});
it.each(['data:image/png;base64,AAAA', 'data:image/svg+xml;base64,AAAA'])(
  'rejects malformed or active image content before ingestion',
  async (input) => {
    await expect(importProjectIcon(input, 'local:/repo', () => {})).rejects.toThrow(
      'INVALID_PARAMS',
    );
    expect(h.ingest).not.toHaveBeenCalled();
  },
);
it('does not ingest after an owner switch during decoding', async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();
  await expect(
    importProjectIcon(`data:image/png;base64,${png.toString('base64')}`, 'local:/repo', () => {
      throw new Error('Account changed');
    }),
  ).rejects.toThrow('Account changed');
  expect(h.ingest).not.toHaveBeenCalled();
});
it('removes only superseded references and bounds the image read response', async () => {
  const uri = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  await releasePreviousProjectImages('local:/repo', uri, () => {});
  expect(h.keep).toHaveBeenCalledWith(
    { refKind: 'integration-cache', refId: 'project-icon:local:/repo', keepHash: 'a'.repeat(64) },
    h.db,
  );
  h.read.mockResolvedValue({ buffer: Buffer.alloc(300001) });
  await expect(readProjectIconBytes(uri)).rejects.toThrow('INVALID_PARAMS');
});

// #14452 P1, unit: import and pruning reach distinct ledger writes. Existing
// decoder/owner tests stop before enqueue. One queued write must preserve
// the current image reference and publish no replacement after revocation.
it.each(['import', 'prune'] as const)('keeps image references after a queued plugin %s is revoked', async (action) => {
  const project = 'local:/repo';
  const icon = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const replacement = `cindy-media://blobs/${'b'.repeat(64)}.png`;
  const queued = Promise.withResolvers<void>();
  const dispatch = Promise.withResolvers<void>();
  const publish = vi.fn();
  let refs = [icon];
  let enabled = true;
  const assertCurrent = () => { if (!enabled) throw new Error('Plugin disabled'); };
  h.scopedDb.mockImplementation((preSend: () => void) => ({ preSend }));
  const write = async (_input: unknown, db: { preSend?: () => void }) => {
    queued.resolve();
    await dispatch.promise;
    db.preSend?.();
    refs = action === 'import' ? [icon, replacement] : [];
    return { url: replacement };
  };
  h.ingest.mockImplementationOnce(write);
  h.keep.mockImplementationOnce(write);
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#369' } }).png().toBuffer();
  const pending = action === 'import'
    ? importProjectIcon(`data:image/png;base64,${png.toString('base64')}`, project, assertCurrent, assertCurrent)
    : releasePreviousProjectImages(project, replacement, assertCurrent, assertCurrent);
  const result = pending.then(publish, (error: Error) => error);
  await Promise.race([queued.promise, result]);
  enabled = false;
  dispatch.resolve();
  expect(await result).toMatchObject({ message: 'Plugin disabled' });
  expect(refs).toEqual([icon]);
  expect(publish).not.toHaveBeenCalled();
});

// Review #10636: Windows case aliases must own the same media reference on import and reset.
// Existing coverage only used POSIX paths. Unit tier; two spellings are the minimal regression.
it('uses the same Windows media owner for import, replacement and automatic images', async () => {
  vi.stubGlobal('process', { ...process, platform: 'win32' });
  try {
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } })
      .png()
      .toBuffer();
    for (const prefix of ['', 'auto:']) {
      await importProjectIcon(
        `data:image/png;base64,${png.toString('base64')}`,
        `${prefix}local:C:/Repo`,
        () => {},
      );
      await releasePreviousProjectImages(`${prefix}local:c:/repo`, null, () => {});
      expect(h.ingest.mock.lastCall![0].refs[0]).toEqual(h.remove.mock.lastCall![0]);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

// Unit: opt-in compact WebP delivery for remote project icons (mobile 18-32pt icons).
// Exercises real sharp encoding, LRU cache reuse, size clamping, and sharp-failure fallback.
it('transcodes project icons to compact WebP on opt-in, caches by blob hash/size/format, clamps sizes, and falls back to PNG on sharp failure', async () => {
  // Build a textured 256x256 PNG so WebP downscale produces a realistic size reduction.
  const raw = Buffer.alloc(256 * 256 * 4);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const idx = (y * 256 + x) * 4;
      raw[idx] = (x * 3 + y) & 0xff;
      raw[idx + 1] = (x + y * 5) & 0xff;
      raw[idx + 2] = (x ^ y) & 0xff;
      raw[idx + 3] = 255;
    }
  }
  const png256 = await sharp(raw, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
  const uri = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  h.read.mockResolvedValue({ buffer: png256, mimeType: 'image/png' });

  // Default (no options) returns original 256x256 PNG unchanged.
  const defaultPng = await readProjectIconBytes(uri);
  expect(defaultPng).toBe(`data:image/png;base64,${png256.toString('base64')}`);
  expect(h.read).toHaveBeenCalledTimes(1);

  // Opt-in compact WebP at 96px shrinks payload and populates the in-memory variant cache.
  const webp96 = await readProjectIconBytes(uri, { format: 'webp', maxSize: 96 });
  expect(webp96.startsWith('data:image/webp;base64,')).toBe(true);
  const webp96Bytes = Buffer.from(webp96.slice('data:image/webp;base64,'.length), 'base64');
  expect(await sharp(webp96Bytes).metadata()).toMatchObject({ format: 'webp', width: 96, height: 96 });
  expect(webp96Bytes.length).toBeLessThan(png256.length);
  expect(h.read).toHaveBeenCalledTimes(2);

  // Second request for the same blob/format/size hits the LRU cache without re-reading disk.
  expect(await readProjectIconBytes(uri, { format: 'webp', maxSize: 96 })).toBe(webp96);
  expect(h.read).toHaveBeenCalledTimes(2);

  // Out-of-range maxSize values clamp to [32, 256].
  const webpMin = await readProjectIconBytes(uri, { format: 'webp', maxSize: 8 });
  expect(await sharp(Buffer.from(webpMin.split(',')[1]!, 'base64')).metadata()).toMatchObject({
    format: 'webp',
    width: 32,
    height: 32,
  });
  const webpMax = await readProjectIconBytes(uri, { format: 'webp', maxSize: 1024 });
  expect(await sharp(Buffer.from(webpMax.split(',')[1]!, 'base64')).metadata()).toMatchObject({
    format: 'webp',
    width: 256,
    height: 256,
  });

  // When sharp throws, readProjectIconBytes falls back to original PNG without poisoning the cache.
  clearProjectIconVariantCache();
  setSharpForTest((() => {
    throw new Error('sharp missing');
  }) as unknown as typeof sharp);
  try {
    expect(await readProjectIconBytes(uri, { format: 'webp', maxSize: 96 })).toBe(defaultPng);
  } finally {
    setSharpForTest(null);
  }
  const recovered = await readProjectIconBytes(uri, { format: 'webp', maxSize: 96 });
  expect(recovered.startsWith('data:image/webp;base64,')).toBe(true);
});
