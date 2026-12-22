// @vitest-environment jsdom
import React, { act } from 'react';
import { renderToString } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ owner: { id: 'a' }, read: vi.fn() }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => h.owner,
  isDataOwnerGenerationCurrent: (owner: unknown) => owner === h.owner,
}));
import { __resetProjectIconCacheForTests, ProjectIcon } from '../ProjectIcon';
import { projectSymbolPaintNode } from '@cindy/maker-shared/project-symbol-icons';
it('isolates gradient IDs and applies multistop paint to strokes and brand fills', () => {
  const props = { projectKey: 'local:/repo', projectName: 'Repo', automaticEnabled: false };
  const html = renderToString(<>
    <ProjectIcon {...props} value="symbol:Folder:gradient-holo" />
    <ProjectIcon {...props} value="symbol:CindyMark:gradient-holo" />
  </>);
  const ids = [...html.matchAll(/<linearGradient id="([^"]+)"/g)].map((match) => match[1]);
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
  expect(html).toContain(`stroke="url(#${ids[0]})"`);
  expect(html).toContain(`fill="url(#${ids[1]})"`);
  expect(html).toContain('offset="33%"');
  expect(html).toContain('offset="67%"');
  expect((html.match(/<stop /g) ?? [])).toHaveLength(8);
});
it('paints Palette currentColor nodes while preserving explicit SVG paint', () => {
  const html = renderToString(<ProjectIcon value="symbol:Palette:gradient-holo" projectKey="local:/repo" projectName="Repo" automaticEnabled={false} />);
  const root = document.createElement('div');
  root.innerHTML = html;
  const gradient = root.querySelector('linearGradient');
  const paint = `url(#${gradient?.id})`;
  expect(root.querySelectorAll('circle[fill]')).toHaveLength(4);
  expect([...root.querySelectorAll('circle[fill]')].every((node) => node.getAttribute('fill') === paint)).toBe(true);
  const nodes = projectSymbolPaintNode([
    ['circle', { fill: 'none', stroke: '#123456' }],
    ['path', { fill: '#abcdef', stroke: 'currentColor' }],
  ], paint);
  expect(nodes[0]?.[1]).toEqual({ fill: 'none', stroke: '#123456' });
  expect(nodes[1]?.[1]).toEqual({ fill: '#abcdef', stroke: paint });
});
it('shares image downloads and never displays bytes belonging to the previous owner or device', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window, { electronAPI: { deviceLink: { invoke: h.read } } });
  const element = document.createElement('div');
  const root = createRoot(element);
  const icon = `cindy-media://blobs/${'a'.repeat(64)}.png`;
  const image = 'data:image/png;base64,YQ==';
  const props = { value: icon, projectKey: 'local:/repo', projectName: 'Repo', deviceId: 'pc' };
  const render = async (overrides = {}) =>
    act(async () => {
      root.render(
        <>
          <ProjectIcon {...props} {...overrides} />
          <ProjectIcon {...props} {...overrides} />
        </>,
      );
    });
  try {
    h.read.mockResolvedValue(image);
    await render();
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(element.querySelectorAll('img')).toHaveLength(2);
    let resolve!: (data: string) => void;
    h.read.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done;
        }),
    );
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      expect(renderToString(<ProjectIcon {...props} />)).toContain(image);
      await act(async () => root.render(null));
      await render();
      expect(element.querySelectorAll('img')).toHaveLength(2);
      expect(h.read).toHaveBeenCalledTimes(2);
      await act(async () => resolve(image));
    } finally {
      now.mockRestore();
    }
    h.owner = { id: 'b' };
    await render();
    expect(element.querySelector('img')).toBeNull();
    expect(h.read).toHaveBeenCalledTimes(3);
    const previousDevice = resolve;
    await render({ deviceId: 'other' });
    const settle = resolve;
    await act(async () => previousDevice(image));
    expect(element.querySelector('img')).toBeNull();
    expect(h.read).toHaveBeenCalledTimes(4);
    await act(async () => settle(image));
    expect(element.querySelectorAll('img')).toHaveLength(2);
    await render({ value: `cindy-media://blobs/${'b'.repeat(64)}.png`, deviceId: 'other' });
    expect(element.querySelector('img')).toBeNull();
    expect(h.read).toHaveBeenCalledTimes(5);
  } finally {
    await act(async () => root.unmount());
  }
});

it('uses persistent Main cachedIconImage and cachedAutoIcon without 60-second refetches', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  h.owner = { id: 'persistent-desktop' };
  const cachedIconImage = vi.fn(async () => `cindy-media://blobs/${'d'.repeat(64)}.png`);
  const cachedAutoIcon = vi.fn(async () => ({
    image: `cindy-media://blobs/${'e'.repeat(64)}.png`,
    source: 'local',
    kind: 'local',
    candidate: false,
    cacheExpiresAt: Date.now() + 24 * 60 * 60_000,
  }));
  const invoke = vi.fn();
  Object.assign(window, {
    electronAPI: {
      deviceLink: { invoke },
      localDb: { projectAliases: { cachedIconImage, cachedAutoIcon } },
    },
  });
  const element = document.createElement('div');
  const root = createRoot(element);
  const manualProps = {
    value: `cindy-media://blobs/${'d'.repeat(64)}.png`,
    projectKey: 'local:/repo/manual',
    projectName: 'Manual',
    deviceId: 'pc-remote',
  };
  const autoProps = {
    value: null,
    projectKey: 'local:/repo/auto',
    projectName: 'Auto',
    deviceId: 'pc-remote',
    automaticEnabled: true,
  };
  const now = vi.spyOn(Date, 'now');
  const baseTime = Date.now();
  now.mockReturnValue(baseTime);
  try {
    await act(async () => {
      root.render(
        <>
          <ProjectIcon {...manualProps} />
          <ProjectIcon {...autoProps} />
        </>,
      );
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(cachedIconImage).toHaveBeenCalledTimes(1);
    expect(cachedAutoIcon).toHaveBeenCalledTimes(1);
    expect(Array.from(element.querySelectorAll('img')).map((img) => img.getAttribute('src'))).toEqual([
      `cindy-media://blobs/${'d'.repeat(64)}.png`,
      `cindy-media://blobs/${'e'.repeat(64)}.png`,
    ]);

    await act(async () => root.render(null));
    now.mockReturnValue(baseTime + 2 * 60 * 60_000);
    await act(async () => {
      root.render(
        <>
          <ProjectIcon {...manualProps} />
          <ProjectIcon {...autoProps} />
        </>,
      );
    });
    expect(cachedIconImage).toHaveBeenCalledTimes(1);
    expect(cachedAutoIcon).toHaveBeenCalledTimes(1);
    expect(element.querySelectorAll('img')).toHaveLength(2);
  } finally {
    now.mockRestore();
    __resetProjectIconCacheForTests();
    await act(async () => root.unmount());
  }
});

it.each([null, 'pc-remote'])('preserves Host-delegated project icon reads for device %s', async (deviceId) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  const projectKey = 'local:/repo';
  const manualImage = 'data:image/png;base64,YQ==';
  const autoImage = 'data:image/png;base64,Yg==';
  const automatic = { image: autoImage, source: 'local', kind: 'local', candidate: false };
  const iconImage = vi.fn(async () => manualImage);
  const autoIcon = vi.fn(async () => automatic);
  const cachedIconImage = vi.fn();
  const cachedAutoIcon = vi.fn();
  const invoke = vi.fn(async (_device: string, channel: string) =>
    channel === 'sidebar-settings:get-project-icon-image' ? manualImage : automatic,
  );
  Object.assign(window, {
    electronAPI: {
      hostClientMode: true,
      deviceLink: { invoke },
      localDb: { projectAliases: { iconImage, autoIcon, cachedIconImage, cachedAutoIcon } },
    },
  });
  const element = document.createElement('div');
  const root = createRoot(element);
  const props = { projectKey, projectName: 'Repo', deviceId };
  try {
    await act(async () => root.render(
      <>
        <ProjectIcon {...props} value={`cindy-media://blobs/${'a'.repeat(64)}.png`} />
        <ProjectIcon {...props} value={null} />
      </>,
    ));
    expect(cachedIconImage).not.toHaveBeenCalled();
    expect(cachedAutoIcon).not.toHaveBeenCalled();
    if (deviceId) {
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenCalledWith(deviceId, 'sidebar-settings:get-project-icon-image', [{ projectKey }], { background: true });
      expect(invoke).toHaveBeenCalledWith(deviceId, 'sidebar-settings:get-project-auto-icon', [{ projectKey }], { background: true });
      expect(iconImage).not.toHaveBeenCalled();
      expect(autoIcon).not.toHaveBeenCalled();
    } else {
      expect(invoke).not.toHaveBeenCalled();
      expect(iconImage).toHaveBeenCalledExactlyOnceWith({ projectKey });
      expect(autoIcon).toHaveBeenCalledExactlyOnceWith({ projectKey });
    }
    expect(Array.from(element.querySelectorAll('img'), (image) => image.getAttribute('src'))).toEqual([manualImage, autoImage]);
  } finally {
    await act(async () => root.unmount());
    __resetProjectIconCacheForTests();
  }
});

it.each(['expired', 'none'] as const)('backs off remounts after a local automatic refresh returns %s', async (result) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  h.owner = { id: 'local-backoff-' + result };
  const baseTime = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(baseTime);
  const fallback = {
    image: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png',
    source: 'icon.png', kind: 'local', candidate: false, cacheExpiresAt: baseTime - 1,
  };
  const fresh = { ...fallback, image: 'cindy-media://blobs/' + 'b'.repeat(64) + '.png', cacheExpiresAt: baseTime + 120_000 };
  const cachedAutoIcon = vi.fn().mockResolvedValueOnce(result === 'expired' ? fallback : null).mockResolvedValue(fresh);
  Object.assign(window, { electronAPI: { localDb: { projectAliases: { cachedAutoIcon } } } });
  const element = document.createElement('div');
  const root = createRoot(element);
  const render = () => act(async () => root.render(<ProjectIcon value={null} projectKey="local:/repo" projectName="Repo" />));
  const remount = async (elapsedMs: number) => {
    await act(async () => root.render(null));
    now.mockReturnValue(baseTime + elapsedMs);
    await render();
  };
  try {
    await render();
    await remount(59_999);
    expect(cachedAutoIcon).toHaveBeenCalledTimes(1);
    expect(element.querySelector('img')?.getAttribute('src')).toBe(result === 'expired' ? fallback.image : undefined);
    await remount(60_000);
    expect(cachedAutoIcon).toHaveBeenCalledTimes(2);
    expect(element.querySelector('img')?.getAttribute('src')).toBe(fresh.image);
    await remount(119_999);
    expect(cachedAutoIcon).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    await act(async () => root.unmount());
    __resetProjectIconCacheForTests();
  }
});

it('shows a stale disk icon while one shared refresh publishes the new image', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  h.owner = { id: 'stale-desktop' };
  const stale = {
    image: `cindy-media://blobs/${'a'.repeat(64)}.png`,
    source: 'local', kind: 'local', candidate: false, cacheExpiresAt: Date.now() - 1,
  };
  const fresh = { ...stale, image: `cindy-media://blobs/${'b'.repeat(64)}.png`, cacheExpiresAt: Date.now() + 60_000 };
  let finish!: (value: typeof fresh) => void;
  const cachedAutoIcon = vi.fn(({ fetch }: { fetch: boolean }) => fetch
    ? new Promise<typeof fresh>((resolve) => { finish = resolve; })
    : Promise.resolve(stale));
  Object.assign(window, { electronAPI: { localDb: { projectAliases: { cachedAutoIcon } } } });
  const element = document.createElement('div');
  const root = createRoot(element);
  const props = { value: null, projectKey: '/repo', projectName: 'Repo', deviceId: 'pc' };
  const images = () => Array.from(element.querySelectorAll('img'), (image) => image.getAttribute('src'));
  try {
    await act(async () => root.render(<><ProjectIcon {...props} /><ProjectIcon {...props} /></>));
    expect(images()).toEqual([stale.image, stale.image]);
    expect(cachedAutoIcon.mock.calls.map(([arg]) => arg.fetch)).toEqual([false, true]);
    await act(async () => finish(fresh));
    expect(images()).toEqual([fresh.image, fresh.image]);
  } finally {
    await act(async () => root.unmount());
    __resetProjectIconCacheForTests();
  }
});

it.each(['manual', 'automatic'] as const)('revalidates a failed %s file URL once and reuses the restored URL', async (kind) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  h.owner = { id: 'evicted-desktop' };
  const url = `cindy-media://blobs/${'f'.repeat(64)}.png`;
  const cachedIconImage = vi.fn(async () => url);
  const cachedAutoIcon = vi.fn(async () => ({
    image: url, source: 'local', kind: 'local', candidate: false, cacheExpiresAt: Date.now() + 60_000,
  }));
  const resolver = kind === 'manual' ? cachedIconImage : cachedAutoIcon;
  Object.assign(window, { electronAPI: { localDb: { projectAliases: { cachedIconImage, cachedAutoIcon } } } });
  const element = document.createElement('div');
  const root = createRoot(element);
  const props = { value: kind === 'manual' ? url : null, projectKey: '/repo', projectName: 'Repo', deviceId: 'pc' };
  const render = () => root.render(<><ProjectIcon {...props} /><ProjectIcon {...props} /></>);
  const failImages = () => Array.from(element.querySelectorAll('img')).forEach((image) => image.dispatchEvent(new Event('error')));
  try {
    await act(async () => render());
    expect(element.querySelectorAll('img')).toHaveLength(2);
    expect(resolver).toHaveBeenCalledTimes(1);
    await act(async () => failImages());
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(Array.from(element.querySelectorAll('img'), (image) => image.getAttribute('src'))).toEqual([url, url]);
    await act(async () => failImages());
    expect(element.querySelectorAll('img')).toHaveLength(0);
    expect(resolver).toHaveBeenCalledTimes(2);
    await act(async () => root.render(null));
    await act(async () => render());
    expect(resolver).toHaveBeenCalledTimes(3);
    expect(element.querySelectorAll('img')).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    __resetProjectIconCacheForTests();
  }
});

it.each(['empty', 'denied'] as const)('removes cached images after a %s refresh', async (result) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window, { electronAPI: { deviceLink: { invoke: h.read } } });
  h.owner = { id: result };
  h.read.mockResolvedValue('data:image/png;base64,YQ==');
  const element = document.createElement('div');
  const root = createRoot(element);
  const props = { value: `cindy-media://blobs/${'c'.repeat(64)}.png`, projectKey: '/repo', projectName: 'Repo', deviceId: 'pc' };
  const render = () => root.render(<><ProjectIcon {...props} /><ProjectIcon {...props} /></>);
  const now = vi.spyOn(Date, 'now');
  try {
    await act(async () => render());
    expect(element.querySelectorAll('img')).toHaveLength(2);
    await act(async () => root.render(null));
    now.mockReturnValue(Date.now() + 61_000);
    let finish!: () => void;
    h.read.mockImplementation(() => new Promise((resolve, reject) => {
      finish = () => result === 'empty' ? resolve(null) : reject(new Error('PERMISSION_DENIED'));
    }));
    await act(async () => render());
    expect(element.querySelectorAll('img')).toHaveLength(2);
    await act(async () => finish());
    expect(element.querySelectorAll('img')).toHaveLength(0);
    expect(element.querySelectorAll('[data-project-monogram]')).toHaveLength(2);
  } finally {
    now.mockRestore();
    await act(async () => root.unmount());
  }
});

it('rejects non-image icon URIs returned over IPC and falls back to the monogram', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  h.owner = { id: 'unsafe-uri' };
  h.read.mockResolvedValue('javascript:alert(1)');
  Object.assign(window, { electronAPI: { deviceLink: { invoke: h.read } } });
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <ProjectIcon
          value={`cindy-media://blobs/${'e'.repeat(64)}.png`}
          projectKey="local:/repo"
          projectName="Repo"
          deviceId="pc"
        />,
      ),
    );
    expect(element.querySelectorAll('img')).toHaveLength(0);
    expect(element.querySelectorAll('[data-project-monogram]')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    __resetProjectIconCacheForTests();
  }
});

it('accepts host-returned base64 PNG icons up to 300,000 decoded bytes (>300,000 data-URL chars)', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  __resetProjectIconCacheForTests();
  h.owner = { id: 'large-host-png' };
  const largePng = `data:image/png;base64,${'A'.repeat(320_000)}`;
  h.read.mockResolvedValue(largePng);
  Object.assign(window, { electronAPI: { hostClientMode: true, deviceLink: { invoke: h.read } } });
  const element = document.createElement('div');
  const root = createRoot(element);
  try {
    await act(async () =>
      root.render(
        <ProjectIcon
          value={`cindy-media://blobs/${'d'.repeat(64)}.png`}
          projectKey="local:/repo"
          projectName="Repo"
          deviceId="pc"
        />,
      ),
    );
    expect(element.querySelector('img')?.getAttribute('src')).toBe(largePng);
  } finally {
    await act(async () => root.unmount());
    __resetProjectIconCacheForTests();
  }
});
