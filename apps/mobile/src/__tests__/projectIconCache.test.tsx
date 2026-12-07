// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createHash } from 'node:crypto';
import {
  PROJECT_AUTO_ICON_CHANNEL,
  PROJECT_ICON_IMAGE_CHANNEL,
  type AutomaticProjectIcon,
} from '@cindy/maker-shared/project-alias-sync';
import {
  clearProjectIconCache,
  ProjectIcon,
  useAutomaticProjectIcon,
} from '@/session/ProjectIcon';
import { useProjectPickerIconSpecs, type ProjectPickerNativeIconSpec } from '@/session/ProjectPickerIcon';
import {
  refreshRemoteProjectAliases,
  setRemoteProjectAliasesAccount,
} from '@/session/remoteProjectAliases';
import {
  createProjectIconDiskCache,
  MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS,
  type ProjectIconDiskCacheIO,
} from '@/session/projectIconDiskCache';
import { setProjectIconDiskCacheFactoryForTests } from '@/session/projectIconDiskCacheExpo';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke: invokeMock }),
}));
vi.mock('react-native', () => ({
  Image: ({ source, onError }: { source: { uri: string }; onError?: () => void }) =>
    createElement('img', { src: source.uri, onError }),
  View: ({ children }: { children?: unknown }) => createElement('div', null, children as any),
  Text: ({ children }: { children?: unknown }) => createElement('span', null, children as any),
}));
vi.mock('lucide-react-native', () => ({ Folder: () => null, Icon: () => null }));
vi.mock('react-native-svg', () => ({
  Defs: () => null,
  LinearGradient: () => null,
  Stop: () => null,
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children?: unknown }) => createElement('span', null, children as any) }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: { textPrimary: '#111111' }, mode: 'light' }),
  typeScale: {},
  lineHeight: {},
  radius: {},
  fontWeight: {},
  iconStroke: {},
}));
vi.mock('@/session/projectSymbolIcons', () => ({ projectSymbolIcon: () => () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function createDiskFactory() {
  const byOwner = new Map<string, { files: Map<string, string>; indexText: string | null }>();
  const ioFor = (ownerKey: string): ProjectIconDiskCacheIO => {
    let bucket = byOwner.get(ownerKey);
    if (!bucket) {
      bucket = { files: new Map(), indexText: null };
      byOwner.set(ownerKey, bucket);
    }
    return {
      ensureDir: () => undefined,
      readIndexText: async () => bucket!.indexText,
      writeIndexText: (text) => { bucket!.indexText = text; },
      fileExists: (name) => bucket!.files.has(name),
      fileUri: (name) => `file:///cache/${ownerKey}/${name}`,
      deleteFile: (name) => { bucket!.files.delete(name); },
      writeFileBase64: (name, base64) => {
        bucket!.files.set(name, base64);
        return Math.floor((base64.length * 3) / 4);
      },
      listFiles: () => [...bucket!.files.keys()],
    };
  };
  return Object.assign((ownerKey: string) => createProjectIconDiskCache(ioFor(ownerKey)), {
    evictFiles: () => { for (const bucket of byOwner.values()) bucket.files.clear(); },
  });
}

describe('ProjectIcon persistent disk & memory caching', () => {
  let roots: Root[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T00:00:00.000Z'));
    invokeMock.mockReset();
    clearProjectIconCache();
    setProjectIconDiskCacheFactoryForTests(createDiskFactory());
    setMobileAuthOwner('account-a', 'global');
  });

  afterEach(async () => {
    await act(async () => {
      for (const root of roots) root.unmount();
    });
    roots = [];
    clearProjectIconCache();
    setProjectIconDiskCacheFactoryForTests(null);
    setMobileAuthOwner(null);
    vi.useRealTimers();
  });

  function mountHook(projectKey = 'local:/repo/cindy', deviceId = 'mac-1') {
    let latest: ReturnType<typeof useAutomaticProjectIcon> | null = null;
    function Probe() {
      latest = useAutomaticProjectIcon(projectKey, deviceId, true);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    return {
      render: () => act(async () => { root.render(createElement(Probe)); }),
      unmount: () => act(async () => { root.unmount(); }),
      latest: () => latest,
    };
  }

  it('persists resolved automatic icons to disk across restarts for 24h, uses SWR after expiry, and isolates accounts', async () => {
    const icon: AutomaticProjectIcon = {
      image: 'data:image/webp;base64,UklGRg==',
      source: 'local',
      kind: 'local',
      candidate: false,
    };
    invokeMock.mockResolvedValue(icon);

    const first = mountHook();
    await first.render();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('mac-1', PROJECT_AUTO_ICON_CHANNEL, [
      { projectKey: 'local:/repo/cindy', format: 'webp', maxSize: 96 },
    ], { background: true });
    const savedFileUri = first.latest()?.result?.image;
    expect(savedFileUri).toMatch(/^file:\/\/\/cache\/\["global","account-a"\]\/a-[0-9a-f]{32}\.webp$/);
    await first.unmount();

    vi.advanceTimersByTime(6 * 60 * 60_000);
    clearProjectIconCache();
    const second = mountHook();
    await second.render();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(second.latest()?.result?.image).toBe(savedFileUri);
    await second.unmount();

    vi.advanceTimersByTime(MOBILE_PROJECT_ICON_AUTO_HIT_TTL_MS);
    clearProjectIconCache();
    let finish!: (value: AutomaticProjectIcon) => void;
    invokeMock.mockImplementationOnce(() => new Promise<AutomaticProjectIcon>((resolve) => { finish = resolve; }));
    const third = mountHook();
    await third.render();
    const sibling = mountHook();
    await sibling.render();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(third.latest()?.result?.image).toBe(savedFileUri);
    expect(sibling.latest()?.result?.image).toBe(savedFileUri);
    await act(async () => finish({ ...icon, image: 'data:image/png;base64,BBBB', source: 'website', kind: 'website' }));
    expect(third.latest()?.result?.image).not.toBe(savedFileUri);
    expect(sibling.latest()?.result).toEqual(third.latest()?.result);
    await third.unmount();
    await sibling.unmount();

    setMobileAuthOwner('account-b', 'global');
    const fourth = mountHook();
    await fourth.render();
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it('persists manual blob project icons permanently across restarts with zero TTL re-fetches', async () => {
    const hash = createHash('sha256').update(Buffer.from('iVBORw0KGgo=', 'base64')).digest('hex');
    const blobIcon = `cindy-media://blobs/${hash}.png`;
    invokeMock.mockResolvedValue('data:image/png;base64,iVBORw0KGgo=');
    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ProjectIcon, {
          value: blobIcon,
          projectKey: 'local:/repo/manual',
          projectName: 'Manual',
          deviceId: 'mac-1',
        }),
      );
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('mac-1', PROJECT_ICON_IMAGE_CHANNEL, [{ projectKey: 'local:/repo/manual' }]);
    const firstSrc = host.querySelector('img')?.getAttribute('src');
    expect(firstSrc).toMatch(/^file:\/\/\/cache\/\["global","account-a"\]\/m-[0-9a-f]{32}\.png$/);

    await act(async () => root.render(null));
    clearProjectIconCache();
    vi.advanceTimersByTime(10 * 24 * 60 * 60_000);

    await act(async () => {
      root.render(
        createElement(ProjectIcon, {
          value: blobIcon,
          projectKey: 'local:/repo/manual',
          projectName: 'Manual',
          deviceId: 'mac-1',
        }),
      );
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(host.querySelector('img')?.getAttribute('src')).toBe(firstSrc);
  });

  it.each(['manual', 'automatic'] as const)('re-downloads an evicted %s file once for all mounted icons', async (kind) => {
    const disk = createDiskFactory();
    setProjectIconDiskCacheFactoryForTests(disk);
    const base64 = 'iVBORw0KGgo=';
    const hash = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
    const image = `data:image/png;base64,${base64}`;
    invokeMock.mockResolvedValue(kind === 'manual' ? image : { image, source: 'local', kind: 'local', candidate: false });
    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    const props = { value: kind === 'manual' ? `cindy-media://blobs/${hash}.png` : null, projectKey: '/repo', projectName: 'Repo', deviceId: 'mac-1' };
    const paths = () => Array.from(host.querySelectorAll('img'), (element) => element.getAttribute('src'));
    const failImages = () => host.querySelectorAll('img').forEach((element) => element.dispatchEvent(new Event('error')));
    await act(async () => root.render(createElement('div', null,
      createElement(ProjectIcon, props), createElement(ProjectIcon, props),
    )));
    const [url] = paths();
    expect(url).toMatch(/^file:\/\//);
    expect(paths()).toEqual([url, url]);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    disk.evictFiles();
    await act(async () => failImages());
    expect(paths()).toEqual([url, url]);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    disk.evictFiles();
    await act(async () => failImages());
    expect(paths()).toEqual([]);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it.each(['rejected', 'missing'] as const)('retries %s automatic project icons after 60 seconds', async (outcome) => {
    if (outcome === 'rejected') invokeMock.mockRejectedValueOnce(new Error('temporary offline'));
    else invokeMock.mockResolvedValueOnce({ image: null, source: 'local', kind: 'local', candidate: true });
    const first = mountHook('local:/repo/fail');
    await first.render();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    await first.unmount();

    vi.advanceTimersByTime(60_001);
    invokeMock.mockResolvedValueOnce({
      image: 'data:image/png;base64,BBBB',
      source: 'local',
      kind: 'local',
      candidate: false,
    });
    const second = mountHook('local:/repo/fail');
    await second.render();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(second.latest()?.result?.image).toMatch(/^file:\/\/\/cache\/\["global","account-a"\]\/a-[0-9a-f]{32}\.png$/);
  });

  it('caps concurrent automatic project icon fetches per device to 2', async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<() => void> = [];
    invokeMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { image: null, source: 'local', kind: 'local', candidate: false };
    });
    const probes = [1, 2, 3, 4, 5].map((n) => mountHook(`local:/repo/p-${n}`, 'mac-1'));
    await act(async () => {
      for (const probe of probes) await probe.render();
    });
    expect(maxActive).toBe(2);
    expect(releases).toHaveLength(2);
    while (releases.length > 0) {
      await act(async () => {
        releases.shift()!();
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(maxActive).toBe(2);
    expect(invokeMock).toHaveBeenCalledTimes(5);
  });

  it('prefetches cold-start automatic icons in useProjectPickerIconSpecs and upgrades matching rows to host', async () => {
    setRemoteProjectAliasesAccount('picker-user', 1);
    setMobileAuthOwner('picker-user');
    await refreshRemoteProjectAliases('mac-picker', async () => ({
      aliases: [],
      icons: {},
      platform: 'darwin',
      settingsSupported: true,
      settingsVersion: 4,
      ownerStamp: { dataOwnerId: 'picker-user', ownerGeneration: 1 },
    }));
    let resolveAlpha!: (value: AutomaticProjectIcon) => void;
    invokeMock.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel !== PROJECT_AUTO_ICON_CHANNEL) return Promise.resolve(null);
      const req = args[0] as { projectKey?: string };
      if (req.projectKey === 'local:/repo/alpha') {
        return new Promise<AutomaticProjectIcon>((resolve) => { resolveAlpha = resolve; });
      }
      return Promise.resolve({ image: null, source: 'local', kind: 'local', candidate: false });
    });

    const workspaces = [
      { workingDir: '/repo/alpha', title: 'Alpha' },
      { workingDir: '/repo/beta', title: 'Beta' },
    ];
    let latestSpecs: readonly ProjectPickerNativeIconSpec[] = [];
    let renderCount = 0;
    function Harness() {
      renderCount += 1;
      latestSpecs = useProjectPickerIconSpecs('mac-picker', workspaces, true);
      return null;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(createElement(Harness));
    });
    expect(latestSpecs.map((s) => s.kind)).toEqual(['letters', 'letters']);
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'mac-picker',
        PROJECT_AUTO_ICON_CHANNEL,
        [expect.objectContaining({ projectKey: 'local:/repo/alpha' })],
      );
      expect(resolveAlpha).toBeTypeOf('function');
    });
    const rendersBeforeImage = renderCount;
    await act(async () => {
      resolveAlpha({
        image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+bW9sAAAAASUVORK5CYII=',
        source: 'local',
        kind: 'local',
        candidate: false,
      });
    });
    await vi.waitFor(() => {
      expect(latestSpecs.map((s) => s.kind)).toEqual(['host', 'letters']);
    });
    expect(renderCount).toBeGreaterThan(rendersBeforeImage);
  });
});
