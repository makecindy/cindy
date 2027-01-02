// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import {
  _clearLocalGeneratedFileStatCache,
  GeneratedFilesCard,
  seedLocalGeneratedFilesFromStatCache,
} from '../GeneratedFilesCard';
import { SessionQuickSendProvider, type SessionQuickSend } from '../SessionQuickSendContext';
import type { GeneratedFileRef } from '@/lib/generatedFiles';

vi.mock('../useFileChipContextMenu', () => ({
  useFileChipContextMenu: () => ({ menu: null, onContextMenu: vi.fn(),
    onActivate: (_event: unknown, openDefault: () => void) => openDefault(),
  }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const START = 1_000_000;
const report: GeneratedFileRef = {
  path: 'C:\\work\\report.md',
  name: 'report.md',
  source: 'tool',
  ready: true,
};

function stubStat(statPath: ReturnType<typeof vi.fn>) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { fsBrowse: { statPath } },
  });
}

function renderCard(props: {
  renderItemKey: string;
  files?: readonly GeneratedFileRef[];
  turnStartMs: number;
  turnEndMs?: number | null;
  botArtifacts?: boolean;
  onVisibilityChange?: (checkKey: string, visible: boolean) => void;
}) {
  return render(cardElement(props));
}

function cardElement(props: {
  renderItemKey: string;
  files?: readonly GeneratedFileRef[];
  turnStartMs: number;
  turnEndMs?: number | null;
  botArtifacts?: boolean;
  onVisibilityChange?: (checkKey: string, visible: boolean) => void;
}) {
  return (
    <ChatSessionFileProvider
      value={{ sessionId: 'local-task', workingDir: 'C:\\work', origin: { kind: 'local' } }}
    >
      <GeneratedFilesCard
        renderItemKey={props.renderItemKey}
        files={props.files ?? [report]}
        turnStartMs={props.turnStartMs}
        turnEndMs={props.turnEndMs ?? null}
        botArtifacts={props.botArtifacts}
        onVisibilityChange={props.onVisibilityChange}
      />
    </ChatSessionFileProvider>
  );
}

afterEach(() => {
  cleanup();
  _clearLocalGeneratedFileStatCache();
  __resetInstalledGhostsStoreForTest();
  vi.unstubAllGlobals();
});

describe('local generated files remount', () => {
  it('keeps the first paint empty until a path has been checked once', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValue({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    stubStat(statPath);
    renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    expect(screen.queryByText('report.md')).toBeNull();
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
  });

  it('renders a remounted card immediately when an earlier history page moves the turn start', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValue({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    stubStat(statPath);
    const first = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    renderCard({ renderItemKey: 'genfiles-older', turnStartMs: START - 60_000 });
    expect(screen.getByText('report.md')).toBeTruthy();
    await waitFor(() => expect(statPath).toHaveBeenCalledTimes(2));
  });

  it('removes a seeded chip when the re-check finds the file gone', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 })
      .mockResolvedValueOnce({ kind: 'missing' });
    stubStat(statPath);
    const first = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    expect(screen.getByText('report.md')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('report.md')).toBeNull());
  });

  it('keeps a seeded chip non-interactive until its re-check lands', async () => {
    const pendingStat: Array<(stat: unknown) => void> = [];
    const statPath = vi.fn(
      () =>
        new Promise((resolve) => {
          pendingStat.push(resolve);
        }),
    );
    stubStat(statPath);
    const first = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    await waitFor(() => expect(pendingStat).toHaveLength(1));
    pendingStat[0]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    const seeded = screen.getByText('report.md').closest('button');
    expect(seeded).not.toBeNull();
    expect(seeded!.disabled).toBe(true);
    await waitFor(() => expect(pendingStat).toHaveLength(2));
    pendingStat[1]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() =>
      expect(screen.getByText('report.md').closest('button')!.disabled).toBe(false),
    );
  });

  it('does not render a stale bot image thumbnail while its seeded chip is pending', async () => {
    const picture: GeneratedFileRef = {
      path: 'C:\\work\\pic.png',
      name: 'pic.png',
      source: 'tool',
      ready: true,
    };
    const pendingStat: Array<(stat: unknown) => void> = [];
    const statPath = vi.fn(
      () =>
        new Promise((resolve) => {
          pendingStat.push(resolve);
        }),
    );
    stubStat(statPath);
    const first = renderCard({
      renderItemKey: 'genfiles-a',
      files: [picture],
      turnStartMs: START,
      botArtifacts: true,
    });
    await waitFor(() => expect(pendingStat).toHaveLength(1));
    pendingStat[0]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() => expect(screen.getByText('pic.png')).toBeTruthy());
    first.unmount();

    renderCard({
      renderItemKey: 'genfiles-a',
      files: [picture],
      turnStartMs: START,
      botArtifacts: true,
    });
    expect(screen.getByText('pic.png')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    await waitFor(() => expect(pendingStat).toHaveLength(2));
    pendingStat[1]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() => expect(document.querySelector('img')).not.toBeNull());
  });

  it('does not let a stale cancelled stat overwrite a fresher cache verdict', async () => {
    const pendingStat: Array<(stat: unknown) => void> = [];
    const statPath = vi.fn(
      () =>
        new Promise((resolve) => {
          pendingStat.push(resolve);
        }),
    );
    stubStat(statPath);

    const { rerender, unmount } = render(
      cardElement({ renderItemKey: 'genfiles-a', turnStartMs: START, turnEndMs: null }),
    );
    await waitFor(() => expect(pendingStat).toHaveLength(1));

    rerender(
      cardElement({ renderItemKey: 'genfiles-a', turnStartMs: START, turnEndMs: START + 10_000 }),
    );
    await waitFor(() => expect(pendingStat).toHaveLength(2));

    pendingStat[1]({ kind: 'missing' });
    await waitFor(() => expect(screen.queryByText('report.md')).toBeNull());

    pendingStat[0]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await Promise.resolve();
    expect(screen.queryByText('report.md')).toBeNull();
    unmount();

    render(
      cardElement({ renderItemKey: 'genfiles-b', turnStartMs: START, turnEndMs: START + 10_000 }),
    );
    expect(screen.queryByText('report.md')).toBeNull();
  });

  it('does not report a seeded-but-pending chip as a confirmed visibility', async () => {
    const pendingStat: Array<(stat: unknown) => void> = [];
    const statPath = vi.fn(
      () =>
        new Promise((resolve) => {
          pendingStat.push(resolve);
        }),
    );
    stubStat(statPath);
    const first = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    await waitFor(() => expect(pendingStat).toHaveLength(1));
    pendingStat[0]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    const onVisibilityChange = vi.fn();
    renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START, onVisibilityChange });
    expect(screen.getByText('report.md')).toBeTruthy();
    expect(onVisibilityChange).not.toHaveBeenCalled();
    await waitFor(() => expect(pendingStat).toHaveLength(2));
    pendingStat[1]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() => expect(onVisibilityChange).toHaveBeenCalledWith(expect.any(String), true));
  });

  it('re-checks a seeded path when another file finishes during the first check', async () => {
    const notes: GeneratedFileRef = {
      path: 'C:\\work\\notes.md',
      name: 'notes.md',
      source: 'tool',
      ready: true,
    };
    const pending: Array<(stat: unknown) => void> = [];
    const statPath = vi.fn((path: string) =>
      path === notes.path
        ? Promise.resolve({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 })
        : new Promise((resolve) => {
            pending.push(resolve);
          }),
    );
    stubStat(statPath);
    const first = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    await waitFor(() => expect(pending).toHaveLength(1));
    pending[0]({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    const second = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    expect(screen.getByText('report.md')).toBeTruthy();
    await waitFor(() => expect(pending).toHaveLength(2));
    second.rerender(cardElement({ renderItemKey: 'genfiles-a', turnStartMs: START, files: [report, notes] }));
    await waitFor(() => expect(pending).toHaveLength(3));
    pending[2]({ kind: 'missing' });
    await waitFor(() => expect(screen.queryByText('report.md')).toBeNull());
    expect(screen.getByText('notes.md')).toBeTruthy();
  });

  it('applies the current turn window to cached stats', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValue({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    stubStat(statPath);
    const first = renderCard({
      renderItemKey: 'genfiles-a',
      turnStartMs: START,
      turnEndMs: START + 60_000,
    });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    expect(seedLocalGeneratedFilesFromStatCache([report], START + 120_000, null)).toBeNull();
    expect(seedLocalGeneratedFilesFromStatCache([report], START - 60_000, START + 60_000)).toEqual([
      report,
    ]);
  });

  it('does not seed from local stats for remote sessions', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValue({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    const chatStat = vi.fn(() => new Promise(() => {}));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { fsBrowse: { statPath }, fileBrowser: { chatStat } },
    });
    const first = renderCard({ renderItemKey: 'genfiles-a', turnStartMs: START });
    await waitFor(() => expect(screen.getByText('report.md')).toBeTruthy());
    first.unmount();

    render(
      <ChatSessionFileProvider
        value={{
          sessionId: 'remote-task',
          workingDir: 'C:\\work',
          origin: { kind: 'device', deviceId: 'host' },
        }}
      >
        <GeneratedFilesCard
          renderItemKey="genfiles-a"
          files={[report]}
          turnStartMs={START}
          turnEndMs={null}
        />
      </ChatSessionFileProvider>,
    );
    expect(screen.queryByText('report.md')).toBeNull();
  });
});

describe('delivered plugin package install readiness', () => {
  const deliveredPlugin: GeneratedFileRef = {
    path: 'C:\\work\\demo.cindy',
    name: 'demo.cindy',
    source: 'tool',
    delivered: true,
    ready: true,
  };
  const deliveredReadme: GeneratedFileRef = {
    path: 'C:\\work\\README.md',
    name: 'README.md',
    source: 'tool',
    delivered: true,
    ready: true,
  };
  const quickSend: SessionQuickSend = {
    send: vi.fn(async () => true),
  };

  function stubPluginApis(statPath: ReturnType<typeof vi.fn>) {
    const inspect = vi.fn(async () => ({
      manifest: { id: 'demo-plugin', name: 'Demo Plugin', version: '1.0.0' },
      packageSha256: 'demo-sha256',
    }));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        fsBrowse: { statPath },
        ghosts: {
          inspect,
          listSync: () => ({ ghosts: [] }),
          onChanged: () => () => {},
        },
      },
    });
    return { inspect };
  }

  function renderDelivered(options: {
    files: readonly GeneratedFileRef[];
    localConfirmed: boolean;
    writableSession: SessionQuickSend | null;
  }) {
    return (
      <MemoryRouter>
        <ChatSessionFileProvider
          value={{
            sessionId: 'local-task',
            workingDir: 'C:\\work',
            origin: { kind: 'local' },
            localConfirmed: options.localConfirmed,
          }}
        >
          <SessionQuickSendProvider value={options.writableSession}>
            <GeneratedFilesCard
              renderItemKey="genfiles-delivery-pkg"
              files={options.files}
              turnStartMs={START}
              turnEndMs={null}
            />
          </SessionQuickSendProvider>
        </ChatSessionFileProvider>
      </MemoryRouter>
    );
  }

  it('stats and shows the plugin install card when quickSend becomes available alongside another delivery', async () => {
    let finishStat!: (stat: { kind: 'file'; birthtimeMs: number; mtimeMs: number }) => void;
    const statPath = vi.fn(
      () =>
        new Promise<{ kind: 'file'; birthtimeMs: number; mtimeMs: number }>((resolve) => {
          finishStat = resolve;
        }),
    );
    const { inspect } = stubPluginApis(statPath);
    const files = [deliveredPlugin, deliveredReadme];

    const { rerender } = render(
      renderDelivered({ files, localConfirmed: true, writableSession: null }),
    );
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);
    expect(screen.getAllByText('README.md')).toHaveLength(1);
    expect(statPath).not.toHaveBeenCalled();

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: quickSend }));

    await waitFor(() => expect(statPath).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path));
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);
    expect(screen.getAllByText('README.md')).toHaveLength(1);

    await act(async () => {
      finishStat({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    });

    await waitFor(() => expect(screen.getByText('Demo Plugin')).toBeTruthy());
    expect(inspect).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path);
    expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toBeTruthy();
    expect(screen.queryByText('demo.cindy')).toBeNull();
    expect(screen.getAllByText('README.md')).toHaveLength(1);
  });

  it('stats and shows the plugin install card when localConfirmed becomes true alongside another delivery', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValue({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    const { inspect } = stubPluginApis(statPath);
    const files = [deliveredPlugin, deliveredReadme];

    const { rerender } = render(
      renderDelivered({ files, localConfirmed: false, writableSession: quickSend }),
    );
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);
    expect(screen.getAllByText('README.md')).toHaveLength(1);
    expect(statPath).not.toHaveBeenCalled();

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: quickSend }));

    await waitFor(() => expect(statPath).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path));
    await waitFor(() => expect(screen.getByText('Demo Plugin')).toBeTruthy());
    expect(inspect).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path);
    expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toBeTruthy();
    expect(screen.queryByText('demo.cindy')).toBeNull();
    expect(screen.getAllByText('README.md')).toHaveLength(1);
  });

  it('restores the delivery row without losing or duplicating cards when install readiness turns off', async () => {
    const statPath = vi
      .fn()
      .mockResolvedValue({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    stubPluginApis(statPath);
    const files = [deliveredPlugin, deliveredReadme];

    const { rerender } = render(
      renderDelivered({ files, localConfirmed: true, writableSession: quickSend }),
    );
    await waitFor(() => expect(screen.getByText('Demo Plugin')).toBeTruthy());
    expect(screen.getAllByText('README.md')).toHaveLength(1);

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: null }));

    await waitFor(() => expect(screen.queryByText('Demo Plugin')).toBeNull());
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);
    expect(screen.getAllByText('README.md')).toHaveLength(1);

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: quickSend }));

    await waitFor(() => expect(screen.getByText('Demo Plugin')).toBeTruthy());
    expect(statPath).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('demo.cindy')).toBeNull();
    expect(screen.getAllByText('README.md')).toHaveLength(1);
  });

  it('keeps a single delivered plugin package visible until stat finishes and upgrades it to the install card', async () => {
    let finishStat!: (stat: { kind: 'file'; birthtimeMs: number; mtimeMs: number }) => void;
    const statPath = vi.fn(
      () =>
        new Promise<{ kind: 'file'; birthtimeMs: number; mtimeMs: number }>((resolve) => {
          finishStat = resolve;
        }),
    );
    const { inspect } = stubPluginApis(statPath);
    const files = [deliveredPlugin];

    const { rerender } = render(
      renderDelivered({ files, localConfirmed: true, writableSession: null }),
    );
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: quickSend }));

    await waitFor(() => expect(statPath).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path));
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);

    await act(async () => {
      finishStat({ kind: 'file', birthtimeMs: START + 5_000, mtimeMs: START + 5_000 });
    });

    await waitFor(() => expect(screen.getByText('Demo Plugin')).toBeTruthy());
    expect(inspect).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path);
    expect(screen.queryByText('demo.cindy')).toBeNull();
  });

  it('keeps ordinary delivered files unchanged without statting them when install readiness toggles', async () => {
    const statPath = vi.fn();
    stubPluginApis(statPath);
    const files = [deliveredReadme];

    const { rerender } = render(
      renderDelivered({ files, localConfirmed: false, writableSession: null }),
    );
    expect(screen.getAllByText('README.md')).toHaveLength(1);

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: quickSend }));
    expect(screen.getAllByText('README.md')).toHaveLength(1);

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: null }));
    expect(screen.getAllByText('README.md')).toHaveLength(1);
    expect(statPath).not.toHaveBeenCalled();
  });

  it('clears the held delivery row when stat reports the plugin package missing', async () => {
    let finishStat!: (stat: { kind: 'missing' }) => void;
    const statPath = vi.fn(
      () =>
        new Promise<{ kind: 'missing' }>((resolve) => {
          finishStat = resolve;
        }),
    );
    stubPluginApis(statPath);
    const files = [deliveredPlugin, deliveredReadme];

    const { rerender } = render(
      renderDelivered({ files, localConfirmed: true, writableSession: null }),
    );
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);

    rerender(renderDelivered({ files, localConfirmed: true, writableSession: quickSend }));
    await waitFor(() => expect(statPath).toHaveBeenCalledExactlyOnceWith(deliveredPlugin.path));
    expect(screen.getAllByText('demo.cindy')).toHaveLength(1);

    await act(async () => {
      finishStat({ kind: 'missing' });
    });

    await waitFor(() => expect(screen.queryByText('demo.cindy')).toBeNull());
    expect(screen.queryByText('Demo Plugin')).toBeNull();
    expect(screen.getAllByText('README.md')).toHaveLength(1);
  });
});
