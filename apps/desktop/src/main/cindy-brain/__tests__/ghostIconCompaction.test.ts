import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import sharp, { type SharpOptions } from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GHOST_ICON_MAX_BYTES,
  GHOST_ICON_PORTABLE_MAX_BYTES,
  GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS,
  type InstalledGhost,
} from '../../../shared/ghost.js';
import { setSharpForTest } from '../../utils/lazySharp.js';
import type { PluginMarketItem } from '../../../shared/pluginMarket.js';
import { createPluginIdentityRemoteProvider } from '../cardRemoteResource.js';
import {
  REMOTE_PLUGIN_LIST_ICON_MAX_BYTES,
  REMOTE_PLUGIN_LIST_ICON_MAX_DATA_URL_CHARS,
  buildCompactIconDataUrl,
  compactIconDataUrlForRemote,
  compactIconDataUrlForRemoteList,
  resetCompactedIconCacheForTest,
} from '../ghostIconCompaction.js';
import { GhostManager, hashLegacyGhostApprovalProjection, readLegacyGhostApprovalProjection } from '../GhostManager.js';
import { packGhostDirToFile } from '../forge.js';
import { createPluginResourceProjection } from '../pluginResourceProjection.js';
import { RemotePluginManagement } from '../remotePluginManagement.js';

async function makeOversizedPng(width = 300, height = 300): Promise<Buffer> {
  // Deterministic high-entropy RGBA pixels with alpha channel so uncompressed/level-0 PNG
  // lands around ~360 KiB (> 217 KiB / > 290,000 data URL chars, <= 512 KiB legacy limit).
  const channels = 4;
  const raw = Buffer.alloc(width * height * channels);
  let state = 0x12345678;
  for (let i = 0; i < raw.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    raw[i] = state & 0xff;
    raw[i + 1] = (state >>> 8) & 0xff;
    raw[i + 2] = (state >>> 16) & 0xff;
    raw[i + 3] = i % 16 === 0 ? 128 : 255;
  }
  const png = await sharp(raw, { raw: { width, height, channels } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  expect(png.byteLength).toBeGreaterThan(217_000);
  expect(png.byteLength).toBeLessThanOrEqual(GHOST_ICON_MAX_BYTES);
  return png;
}

describe('ghostIconCompaction', () => {
  let workDir: string;

  beforeEach(async () => {
    resetCompactedIconCacheForTest();
    setSharpForTest(null);
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-icon-compact-'));
  });

  afterEach(async () => {
    resetCompactedIconCacheForTest();
    setSharpForTest(null);
    await fs.promises.rm(workDir, { recursive: true, force: true });
  });

  it('<= 256,000 字符的图标零开销直通，不调用 sharp', async () => {
    let sharpCalled = false;
    setSharpForTest((() => {
      sharpCalled = true;
      throw new Error('should not load sharp');
    }) as unknown as typeof sharp);

    const small = 'data:image/png;base64,iVBORw0KGgo=';
    expect(await compactIconDataUrlForRemote(small)).toBe(small);
    expect(await buildCompactIconDataUrl('assets/icon.png', Buffer.from('iVBORw0KGgo=', 'base64'))).toBe(small);
    expect(sharpCalled).toBe(false);
  });

  it('400x400 超限 PNG 自动压缩到 <= 180 KiB / <= 256,000 字符，并保留透明通道与缓存复用', async () => {
    const oversizedPng = await makeOversizedPng();
    const originalUrl = `data:image/png;base64,${oversizedPng.toString('base64')}`;
    expect(originalUrl.length).toBeGreaterThan(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);

    const compacted = await compactIconDataUrlForRemote(originalUrl);
    expect(compacted).toBeDefined();
    expect(compacted!.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);
    expect(compacted).toMatch(/^data:image\/(?:png|webp);base64,[A-Za-z0-9+/=]+$/);

    const encodedBytes = Buffer.from(compacted!.split(',')[1]!, 'base64');
    expect(encodedBytes.byteLength).toBeLessThanOrEqual(GHOST_ICON_PORTABLE_MAX_BYTES);
    const meta = await sharp(encodedBytes).metadata();
    expect(meta.hasAlpha).toBe(true);

    // Second call hits content-hash LRU cache without touching sharp again.
    let calledAgain = false;
    setSharpForTest((() => {
      calledAgain = true;
      throw new Error('cache miss');
    }) as unknown as typeof sharp);
    expect(await compactIconDataUrlForRemote(originalUrl)).toBe(compacted);
    expect(calledAgain).toBe(false);
  });

  it('sharp 不可用时优雅回退保留原 data URL，不抛错', async () => {
    const oversizedPng = await makeOversizedPng();
    const originalUrl = `data:image/png;base64,${oversizedPng.toString('base64')}`;
    setSharpForTest((() => {
      throw new Error('sharp unavailable');
    }) as unknown as typeof sharp);

    expect(await compactIconDataUrlForRemote(originalUrl)).toBe(originalUrl);
    expect(await buildCompactIconDataUrl('assets/icon.png', oversizedPng)).toBe(originalUrl);
  });

  it('存量已安装大图标插件在 pluginResourceProjection 与 plugin-identities 投影时自动压缩到旧手机硬限内', async () => {
    const oversizedPng = await makeOversizedPng();
    const oversizedUrl = `data:image/png;base64,${oversizedPng.toString('base64')}`;
    expect(oversizedUrl.length).toBeGreaterThan(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);

    const ghost = installedGhost(workDir, oversizedUrl);

    const projection = createPluginResourceProjection({
      list: () => [ghost],
      find: (id) => (id === 'pstack' ? ghost : undefined),
      revision: () => 'rev-1',
      unread: () => null,
      translate: (key) => key,
      pages: false,
      showLocation: false,
    });

    const ctx = { controllerDeviceId: 'phone' };
    const listed = await projection.list(ctx, { collectionId: 'plugins', client: { protocolVersion: 1, primitives: [] } });
    expect(listed.items[0]?.display.avatar?.value.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);
    expect(listed.items[0]?.display.avatar?.value).toMatch(/^data:image\/(?:png|webp);base64,/);

    const detail = await projection.get(ctx, {
      ref: { collectionId: 'plugins', kind: 'plugin', id: 'pstack' },
      client: { protocolVersion: 1, primitives: [] },
    });
    expect(detail.display.avatar?.value.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);

    const identityProvider = createPluginIdentityRemoteProvider({
      readIdentity: () => ({ name: 'pstack', iconDataUrl: oversizedUrl }),
      authorize: async () => {},
      captureScope: () => () => true,
    });
    const identity = await identityProvider.get!(ctx, {
      ref: { collectionId: 'plugin-identities', kind: 'plugin', id: '["session-1","pstack"]' },
      client: { protocolVersion: 1, primitives: [] },
    });
    const blockUrl = (identity.blocks?.[0]?.data as { url?: string } | undefined)?.url;
    expect(blockUrl).toBeDefined();
    expect(blockUrl!.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);

    const management = new RemotePluginManagement({
      list: () => [ghost],
      find: (id) => (id === 'pstack' ? ghost : undefined),
      capture: () => () => true,
      captureReceipt: () => () => true,
      setEnabled: async () => { throw new Error('unexpected write'); },
      uninstall: async () => { throw new Error('unexpected write'); },
    });
    const snapshot = (await management.invoke(ctx.controllerDeviceId, {
      collectionId: 'plugins',
      actionId: 'management:snapshot',
      client: { protocolVersion: 1, primitives: ['action'] },
      input: {},
    })) as { result?: { ghosts?: Array<{ iconDataUrl?: string }> } };
    const snapshotIcon = snapshot.result?.ghosts?.[0]?.iconDataUrl;
    expect(snapshotIcon).toBeDefined();
    expect(snapshotIcon!.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);
  });

  it.each(['uninstall', 'replace'] as const)('安装在图标压缩期间 %s 时不返回旧归属', async (change) => {
    const png = await makeOversizedPng();
    const original = installedGhost(workDir, `data:image/png;base64,${png.toString('base64')}`);
    const replacementIcon = 'data:image/png;base64,iVBORw0KGgo=';
    const replacement: InstalledGhost = {
      ...original,
      manifest: { ...original.manifest, version: '2.0.0' },
      approval: { state: 'approved', revision: '22222222-2222-4222-8222-222222222222' },
      iconDataUrl: replacementIcon,
    };
    const item: PluginMarketItem = {
      pluginId: 'pstack-market', ghostId: 'pstack', name: 'pstack', description: null, author: null,
      scope: 'public', publisherKind: 'official', organizationId: null, defaultInstall: false,
      releaseId: 'release-1', version: '1.0.0', publishedAt: '2026-12-06T00:00:00Z', icon: null,
      installState: 'installed', sourceType: 'server', sourceMarketName: null, enabled: true,
    };
    let live = [original];
    let registryReads = 0;
    const management = new RemotePluginManagement({
      list: () => { registryReads++; return live; },
      capture: () => () => true,
      captureReceipt: () => () => true,
      setEnabled: async () => { throw new Error('unexpected write'); },
      uninstall: async () => { throw new Error('unexpected write'); },
      market: {
        snapshot: async () => ({
          items: [{ ...item, installState: live.length ? 'installed' : 'not-installed' }],
          unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
        }),
        detail: async () => { throw new Error('unexpected detail read'); },
        install: async () => { throw new Error('unexpected install'); },
        installedOperations: async (items, _controller, scope) => {
          const current = scope?.ghosts?.()[0];
          return items.map((entry) => current === original
            ? { ...entry, installedOperationAttribution: 'self', installedOperationId: 'op-0000000000000001' }
            : entry);
        },
      },
    });
    setSharpForTest(((input: Buffer, options?: SharpOptions) => {
      queueMicrotask(() => { live = change === 'uninstall' ? [] : [replacement]; });
      return sharp(input, options);
    }) as typeof sharp);

    const snapshot = () => management.invoke('phone', {
      collectionId: 'plugins', actionId: 'management:snapshot',
      client: { protocolVersion: 1, primitives: ['action'] }, input: {},
    });
    const { result } = await snapshot();
    expect(result).toMatchObject({
      ghosts: change === 'uninstall' ? [] : [{ manifest: { version: '2.0.0' }, iconDataUrl: replacementIcon }],
      market: { items: [{ installState: change === 'uninstall' ? 'not-installed' : 'installed' }] },
    });
    expect(result).not.toHaveProperty(['market', 'items', '0', 'installedOperationId']);
    expect(registryReads).toBe(2);
    await snapshot();
    expect(registryReads).toBe(3);
  });

  it('存量市场插件重打包保留图标原字节，检视时才压缩展示图标', async () => {
    const oversizedPng = await makeOversizedPng();
    const source = await writeLegacySource(path.join(workDir, 'market'), oversizedPng);
    const pkgPath = path.join(workDir, 'legacy-big-icon.cindy');
    const packed = await packGhostDirToFile(source, pkgPath, await fs.promises.realpath(source));
    if (!packed.ok) throw new Error(packed.message);
    const zip = await JSZip.loadAsync(packed.buf);
    expect(await zip.file('assets/icon.png')?.async('nodebuffer')).toEqual(oversizedPng);

    const manager = new GhostManager({ getRootDir: () => path.join(workDir, 'ghosts') });
    const inspected = await manager.inspect(pkgPath);
    expect('manifest' in inspected).toBe(true);
    if ('manifest' in inspected) {
      expect(inspected.iconDataUrl).toBeDefined();
      expect(inspected.iconDataUrl!.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);
    }
  });

  it('旧版本已冻结的原图标摘要仍可恢复批准', async () => {
    const oversizedPng = await makeOversizedPng();
    const root = path.join(workDir, 'ghosts');
    const dir = await writeLegacySource(path.join(root, 'legacy-big-icon'), oversizedPng);
    const rawIcon = `data:image/png;base64,${oversizedPng.toString('base64')}`;
    const { projection } = await readLegacyGhostApprovalProjection(dir, 'legacy-big-icon');
    const oldDigest = hashLegacyGhostApprovalProjection({ ...projection, iconDataUrl: rawIcon });
    const manager = new GhostManager({ getRootDir: () => root });
    await expect(manager.backfillRecoveredLegacyGhosts(['legacy-big-icon'], {
      expectedApprovalProjectionSha256ById: { 'legacy-big-icon': oldDigest },
    })).resolves.toEqual({ migrated: ['legacy-big-icon'], failed: [] });
    expect(manager.list()[0]).toMatchObject({ enabled: true, approval: { state: 'approved' } });
  });

  // Unit: project a real GIF whose first frame is invisible and whose second
  // frame keeps the input above the list budget. The detail must keep the GIF.
  it('projects a visible list thumbnail for a GIF with a transparent opening frame', async () => {
    const width = 192;
    const height = 192;
    const frameBytes = width * height * 4;
    const raw = Buffer.alloc(frameBytes * 2);
    let state = 0x7193ac0d;
    for (let i = frameBytes; i < raw.length; i += 4) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[i] = state & 0xff;
      raw[i + 1] = (state >>> 8) & 0xff;
      raw[i + 2] = (state >>> 16) & 0xff;
      raw[i + 3] = 255;
    }
    const gif = await sharp(raw, { raw: { width, height: height * 2, channels: 4, pageHeight: height } })
      .gif({ delay: [120, 120] }).toBuffer();
    const original = `data:image/gif;base64,${gif.toString('base64')}`;
    expect(original.length).toBeGreaterThan(REMOTE_PLUGIN_LIST_ICON_MAX_DATA_URL_CHARS);
    expect(original.length).toBeLessThanOrEqual(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);
    expect((await sharp(gif).metadata()).pages).toBe(2);
    const hasVisiblePixels = async (image: Buffer) => {
      const pixels = await sharp(image).ensureAlpha().raw().toBuffer();
      return pixels.some((alpha, index) => index % 4 === 3 && alpha > 0);
    };
    expect(await hasVisiblePixels(gif)).toBe(false);

    const ghost = installedGhost(workDir, original);
    const projection = createPluginResourceProjection({
      list: () => [ghost], find: () => ghost, revision: () => 'rev-1', unread: () => null,
      translate: (key) => key, pages: false, showLocation: false,
    });
    const ctx = { controllerDeviceId: 'phone' };
    const client = { protocolVersion: 1, primitives: [] };
    const list = await projection.list(ctx, { collectionId: 'plugins', client });
    const thumbnail = list.items[0]?.display.avatar?.value ?? '';
    expect(thumbnail).toMatch(/^data:image\/webp;base64,/);
    expect(thumbnail.length).toBeLessThanOrEqual(REMOTE_PLUGIN_LIST_ICON_MAX_DATA_URL_CHARS);
    expect(await hasVisiblePixels(Buffer.from(thumbnail.split(',')[1]!, 'base64'))).toBe(true);
    const detail = await projection.get(ctx, { client, ref: { collectionId: 'plugins', kind: 'plugin', id: 'pstack' } });
    expect(detail.display.avatar?.value).toBe(original);
  });

  // 测试价值
  // - 生产入口与可观察结果：compactIconDataUrlForRemoteList 与 createPluginResourceProjection.list()/get()；
  //   验证 <256 KiB 的中等大 PNG 插件图标在远程列表投影时自动压为 ≤16 KiB WebP 缩略图并保留透明通道、
  //   小图标零开销跳过 sharp、缓存复用与 portable 缓存隔离、以及 sharp 不可用时优雅回退。
  // - Bug／规则依据：2026-12-07 航班弱网日志实测 maker:remote-resources:list 单次回包 774 KB；
  //   此前 <256 KiB 图标全部原样内联，5–10 个插件即膨胀至数百 KB。
  // - 现有覆盖缺口：原有单测只测 >256 KiB 的超大图标压进 256 KiB，未覆盖 50–200 KiB 常见插件图标在列表中的瘦身与缓存隔离。
  // - 最小失败输入：4 个携带 ~100 KiB PNG 图标的已装插件在 projection.list() 下的总 JSON 字节数。
  // - tier：unit（真实 sharp 编码，无网络/定时器）。
  it('远程插件列表将 >16 KiB 常见大图标压为 WebP 缩略图大幅削减回包，小图标零开销透传且不干扰 portable 缓存', async () => {
    // <= 16 KiB icon passes through without loading sharp.
    let sharpCalled = false;
    setSharpForTest((() => {
      sharpCalled = true;
      throw new Error('should not load sharp');
    }) as unknown as typeof sharp);
    const small = 'data:image/png;base64,iVBORw0KGgo=';
    expect(await compactIconDataUrlForRemoteList(small)).toBe(small);
    expect(sharpCalled).toBe(false);
    setSharpForTest(null);

    // Construct a ~95 KiB PNG (~127 KB base64, well below the 256 KB portable threshold that previously bypassed compaction).
    const makeMediumPng = async (seedBase: number): Promise<string> => {
      const width = 200;
      const height = 200;
      const raw = Buffer.alloc(width * height * 4);
      let state = seedBase >>> 0;
      for (let i = 0; i < raw.length; i += 4) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        raw[i] = state & 0xff;
        raw[i + 1] = (state >>> 8) & 0xff;
        raw[i + 2] = (state >>> 16) & 0xff;
        raw[i + 3] = i % 16 === 0 ? 128 : 255;
      }
      const png = await sharp(raw, { raw: { width, height, channels: 4 } })
        .png({ compressionLevel: 0 })
        .toBuffer();
      const url = `data:image/png;base64,${png.toString('base64')}`;
      expect(url.length).toBeGreaterThan(80_000);
      expect(url.length).toBeLessThan(GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS);
      return url;
    };

    const icons = await Promise.all([1, 2, 3, 4].map((n) => makeMediumPng(0x1000 * n)));
    const rawTotalChars = icons.reduce((sum, url) => sum + url.length, 0);
    const ghosts: InstalledGhost[] = icons.map((iconDataUrl, idx) => ({
      ...installedGhost(workDir, iconDataUrl),
      manifest: { ...installedGhost(workDir, iconDataUrl).manifest, id: `plug-${idx}`, name: `Plug ${idx}` },
      instanceKey: `plug-${idx}`,
    }));

    const projection = createPluginResourceProjection({
      list: () => ghosts,
      find: (id) => ghosts.find((g) => g.instanceKey === id),
      revision: () => 'rev-1',
      unread: () => null,
      translate: (key) => key,
      pages: false,
      showLocation: false,
    });

    const listed = await projection.list(
      { controllerDeviceId: 'phone' },
      { collectionId: 'plugins', client: { protocolVersion: 1, primitives: [] } },
    );
    expect(listed.items).toHaveLength(4);
    for (const item of listed.items) {
      const value = item.display.avatar?.value ?? '';
      expect(value).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/);
      expect(value.length).toBeLessThanOrEqual(REMOTE_PLUGIN_LIST_ICON_MAX_DATA_URL_CHARS);
      const bytes = Buffer.from(value.split(',')[1]!, 'base64');
      expect(bytes.byteLength).toBeLessThanOrEqual(REMOTE_PLUGIN_LIST_ICON_MAX_BYTES);
      const meta = await sharp(bytes).metadata();
      expect(meta.hasAlpha).toBe(true);
    }
    const listJsonBytes = Buffer.byteLength(JSON.stringify(listed));
    expect(listJsonBytes).toBeLessThan(rawTotalChars * 0.2);

    // Repeat list() hits content-hash cache without invoking sharp again.
    let calledAgain = false;
    setSharpForTest((() => {
      calledAgain = true;
      throw new Error('cache miss');
    }) as unknown as typeof sharp);
    const listedAgain = await projection.list(
      { controllerDeviceId: 'phone' },
      { collectionId: 'plugins', client: { protocolVersion: 1, primitives: [] } },
    );
    expect(listedAgain.revision).toBe(listed.revision);
    expect(calledAgain).toBe(false);

    // Uncached icon with sharp unavailable gracefully falls back to original without throwing.
    const uncachedIcon = await (async () => {
      setSharpForTest(null);
      const url = await makeMediumPng(0x9999);
      setSharpForTest((() => { throw new Error('sharp unavailable'); }) as unknown as typeof sharp);
      return url;
    })();
    expect(await compactIconDataUrlForRemoteList(uncachedIcon)).toBe(uncachedIcon);
  });
});

function installedGhost(workDir: string, iconDataUrl: string): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3, kind: 'chip', id: 'pstack', name: 'pstack',
      description: 'Rigorous engineering playbooks', version: '1.0.0', minCindyVersion: '1.0.0',
      entry: 'main.js', icon: 'assets/icon.png',
    },
    dir: path.join(workDir, 'pstack'),
    instanceKey: 'pstack',
    namespace: null,
    namespaceState: 'confirmed',
    enabled: true,
    approval: { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' },
    trust: { level: 'reviewed', publisherSigned: false, publisherVerified: false, reviewed: true },
    iconDataUrl,
  };
}

async function writeLegacySource(dir: string, icon: Buffer): Promise<string> {
  await fs.promises.mkdir(path.join(dir, 'assets'), { recursive: true });
  await Promise.all([
    fs.promises.writeFile(path.join(dir, 'ghost.json'), JSON.stringify({
      schemaVersion: 3,
      id: 'legacy-big-icon',
      name: 'Legacy Big Icon',
      description: 'Existing plugin with a large icon',
      version: '1.0.0',
      minCindyVersion: '1.0.0',
      entry: 'main.js',
      icon: 'assets/icon.png',
    })),
    fs.promises.writeFile(path.join(dir, 'main.js'), '// noop'),
    fs.promises.writeFile(path.join(dir, 'assets/icon.png'), icon),
  ]);
  return dir;
}
