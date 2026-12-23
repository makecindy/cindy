// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { LocalModelPullProgress } from '../../shared/localModelRuntime';
import { OllamaProviderDetail } from '../components/settings/OllamaProviderDetail';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../components/settings/LocalOllamaInstall', () => ({
  LocalOllamaInstall: () => null,
  offersManagedOllamaInstall: () => false,
}));
vi.mock('../components/ui/download-meter', () => ({
  DownloadMeter: ({ progress }: { progress: { percent: number | null } }) => (
    <div data-testid="progress">{progress.percent ?? 'starting'}</div>
  ),
}));

const model = {
  id: 'test',
  name: 'Test model',
  libraryName: 'test:latest',
  aliases: [],
  minUnifiedMemoryGb: 8,
  sizeBytes: 1024,
};
const progress = (
  percent: number,
  phase: LocalModelPullProgress['phase'] = 'downloading',
): LocalModelPullProgress => ({
  name: model.libraryName,
  status: phase!,
  phase,
  percent,
  done: phase === 'success',
});
const snapshot = (pulls: LocalModelPullProgress[] = []) => ({
  status: { kind: 'ready' },
  models: [],
  catalog: [model],
  featured: [model],
  memoryGb: 128,
  pulls,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((r, fail) => {
    resolve = r;
    reject = fail;
  });
  return { promise, resolve, reject };
}
let onProgress: (value: LocalModelPullProgress) => void;
let onCatalog: () => void;
const list = vi.fn();
const pull = vi.fn();
const abort = vi.fn();
const discard = vi.fn();
const changed = vi.fn();
const downloadLabel = 'settings.providers.local.downloadAdd';
const download = () =>
  screen.getAllByText(downloadLabel).find((el) => !el.hasAttribute('disabled'))!;

beforeEach(() => {
  list.mockReset().mockResolvedValue(snapshot());
  pull.mockReset().mockReturnValue(new Promise(() => undefined));
  abort.mockReset();
  discard.mockReset();
  vi.mocked(toast.error).mockClear();
  changed.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      maker: {
        localModelList: list,
        localModelPull: pull,
        localModelAbort: abort,
        localModelDiscardPaused: discard,
        onProvidersChanged: (cb: typeof onCatalog) => {
          onCatalog = cb;
          return () => undefined;
        },
        onLocalModelPullProgress: (cb: typeof onProgress) => {
          onProgress = cb;
          return () => undefined;
        },
        onLocalModelStatus: () => () => undefined,
      },
    },
  });
});
afterEach(cleanup);
const mount = async () => {
  await act(async () => {
    render(<OllamaProviderDetail onChanged={changed} />);
  });
};

describe('Ollama catalog download errors', () => {
  const retry = 'settings.providers.local.retryDownload';

  it.each([
    ['manifest unknown', 'settings.providers.local.pullError.not-found'],
    ['unauthorized', 'settings.providers.local.pullError.unauthorized'],
    ['no space left on device', 'bots.import.diskFull'],
    ['permission denied', 'bots.import.permissionDenied'],
    ['', 'settings.providers.local.pullError.generic'],
  ])('keeps the hint for %s until retry starts', async (message, hint) => {
    pull.mockRejectedValueOnce(new Error(message));
    await mount();
    await act(async () => {
      fireEvent.click(download());
    });
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.queryByTestId('progress')).toBeNull();
    fireEvent.click(screen.getByText(retry));
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.getByTestId('progress').textContent).toBe('starting');
  });

  it('keeps errors scoped to the failed tag', async () => {
    const variant = { ...model, id: 'small', libraryName: 'test:small' };
    list.mockResolvedValue({
      ...snapshot([{ ...progress(70, 'error'), done: true, error: 'not-found' }]),
      catalog: [model, variant],
      featured: [variant],
    });
    await mount();
    fireEvent.click(download());
    expect(pull).toHaveBeenCalledWith('test:small');
    expect(screen.getByText('settings.providers.local.pullError.not-found')).toBeTruthy();
    expect(screen.getByTestId('progress').textContent).toBe('starting');
  });

  it('suppresses stale failures for installed models in search', async () => {
    list.mockResolvedValue({
      ...snapshot([{ ...progress(70, 'error'), done: true, error: 'not-found' }]),
      models: [{ name: 'test' }],
    });
    await mount();
    fireEvent.change(document.getElementById('ollama-model-search')!, { target: { value: 'test' } });
    expect(screen.getByText('settings.providers.local.alreadyInstalled')).toBeTruthy();
    expect(screen.queryByText('settings.providers.local.pullError.not-found')).toBeNull();
    expect(screen.queryByText(retry)).toBeNull();
  });
});

describe('Ollama cancellation', () => {
  const cancel = () => screen.getByRole('button', { name: 'settings.providers.local.cancelDownload' });
  const manual = (value: string) => {
    fireEvent.change(document.getElementById('ollama-manual-download')!, { target: { value } });
    return screen.getAllByText(downloadLabel).at(-1)!.closest('button')!;
  };

  it.each(['test', 'custom'])('waits for cleanup after %s stops, including its default tag', async (name) => {
    const first = deferred<{ stopped: string }>();
    const cleanup = deferred<void>();
    const retry = deferred<{ ok: boolean }>();
    pull.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
    abort.mockReturnValueOnce(cleanup.promise);
    await mount();
    fireEvent.click(manual(name));
    act(() => onProgress({ ...progress(34), name }));
    fireEvent.click(cancel());
    expect(abort).toHaveBeenCalledWith('cancel', name === 'test' ? model.libraryName : name);
    list.mockResolvedValue(snapshot([{ ...progress(34, 'paused'), name, done: true }]));
    await act(async () => {
      onProgress({ ...progress(34, 'cancelled'), name, done: true });
      first.resolve({ stopped: 'cancel' });
    });
    await act(async () => onCatalog());
    for (const alias of [name, `${name}:latest`]) {
      const button = manual(alias);
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(screen.queryByRole('button', { name: 'settings.providers.local.resumeDownload' })).toBeNull();
    expect(pull).toHaveBeenCalledTimes(1);
    expect(manual('test:other').disabled).toBe(false);
    const lateList = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(lateList.promise);
    await act(async () => cleanup.resolve());
    const button = manual(`${name}:latest`);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(pull).toHaveBeenCalledTimes(2);
    act(() => {
      onProgress({ ...progress(65), name });
      onProgress({ ...progress(34, 'cancelled'), name, done: true });
    });
    await act(async () => lateList.resolve(snapshot()));
    expect(screen.getByTestId('progress').textContent).toBe('65');
    list.mockResolvedValue({ ...snapshot(), models: [{ name }] });
    await act(async () => retry.resolve({ ok: true }));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('progress')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('restores the checkpoint on failed cleanup and guards a second discard until it succeeds', async () => {
    const cleanup = deferred<void>();
    const second = deferred<void>();
    abort.mockReturnValueOnce(cleanup.promise);
    discard.mockReturnValueOnce(second.promise);
    list.mockResolvedValueOnce(snapshot([progress(25)]));
    await mount();
    fireEvent.click(cancel());
    act(() => onProgress({ ...progress(25, 'cancelled'), done: true }));
    list.mockResolvedValue(snapshot([{ ...progress(25, 'paused'), done: true }]));
    await act(async () => cleanup.reject(new Error('still writing')));
    expect(toast.error).toHaveBeenCalledWith('settings.providers.local.pullFailed');
    expect(screen.getByRole('button', { name: 'settings.providers.local.resumeDownload' })).toBeTruthy();
    fireEvent.click(cancel());
    expect(discard).toHaveBeenCalledWith(model.libraryName);
    expect(manual('test').disabled).toBe(true);
    list.mockResolvedValue(snapshot());
    await act(async () => second.resolve());
    fireEvent.click(download());
    expect(pull).toHaveBeenCalledTimes(1);
  });

  it('keeps the active download when cancellation fails before the pull stops', async () => {
    abort.mockRejectedValueOnce(new Error('offline'));
    await mount();
    fireEvent.click(download());
    act(() => onProgress(progress(25)));
    list.mockResolvedValueOnce(snapshot([progress(25)]));
    await act(async () => { fireEvent.click(cancel()); });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('progress').textContent).toBe('25');
    expect(cancel()).toBeTruthy();
  });

  it.each(['offline', 'stopped', 'empty', 'newer'] as const)(
    'reconciles a listed download after a failed cancellation (%s)',
    async (state) => {
      const removing = deferred<void>();
      abort.mockReturnValueOnce(removing.promise);
      list.mockResolvedValueOnce(snapshot([progress(25)]));
      await mount();
      fireEvent.click(cancel());
      if (state === 'stopped') act(() => onProgress({ ...progress(25, 'cancelled'), done: true }));
      if (state === 'newer') act(() => onProgress(progress(48)));
      if (state !== 'empty') list.mockRejectedValueOnce(new Error('offline'));
      await act(async () => removing.reject(new Error('abort failed')));
      expect(toast.error).toHaveBeenCalledTimes(1);
      if (state === 'stopped' || state === 'empty') {
        expect(screen.queryByTestId('progress')).toBeNull();
      } else {
        expect(screen.getByTestId('progress').textContent).toBe(state === 'newer' ? '48' : '25');
        expect(cancel()).toBeTruthy();
      }
    },
  );

  it.each([false, true])('keeps paused downloads if discard and refresh fail (reopen %s)', async (reopen) => {
    const removing = deferred<void>();
    discard.mockReturnValueOnce(removing.promise);
    list.mockResolvedValue(snapshot([{ ...progress(25, 'paused'), done: true }]));
    await mount();
    fireEvent.click(cancel());
    if (reopen) {
      cleanup();
      await mount();
    }
    list.mockRejectedValueOnce(new Error('offline'));
    await act(async () => removing.reject(new Error('still writing')));
    expect(toast.error).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.local.resumeDownload' }));
    expect(pull).toHaveBeenCalledWith(model.libraryName);
  });

  it('keeps cleanup scoped to the current account across settings navigation', async () => {
    const removing = deferred<void>();
    discard.mockReturnValueOnce(removing.promise);
    list.mockResolvedValue(snapshot([{ ...progress(25, 'paused'), done: true }]));
    await mount();
    fireEvent.click(cancel());
    cleanup();
    await mount();
    expect(manual('test').disabled).toBe(true);
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('settings.providers.local.cancelDownload');
    list.mockResolvedValue(snapshot());
    await act(async () => setDataOwnerGeneration('other'));
    expect(manual('test').disabled).toBe(false);
    fireEvent.click(manual('test'));
    act(() => onProgress(progress(47)));
    await act(async () => removing.reject(new Error('owner changed')));
    expect(screen.getByTestId('progress').textContent).toBe('47');
    expect(toast.error).not.toHaveBeenCalled();
    await act(async () => setDataOwnerGeneration(null));
  });

  it.each([false, true])('keeps newer progress after a cancellation settles (failed %s)', async (failed) => {
    const removing = deferred<void>();
    abort.mockReturnValueOnce(removing.promise);
    list.mockResolvedValueOnce(snapshot([progress(35)]));
    await mount();
    fireEvent.click(cancel());
    act(() => {
      onProgress({ ...progress(35, 'cancelled'), done: true });
      onProgress(progress(12));
    });
    await act(async () => {
      if (failed) removing.reject(new Error('cleanup failed'));
      else removing.resolve();
    });
    expect(screen.getByTestId('progress').textContent).toBe('12');
  });
});

describe('Ollama download snapshot ordering', () => {
  it('does not replace a newly started download with a late empty list', async () => {
    await mount();
    const old = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(old.promise);
    act(() => onCatalog());
    fireEvent.click(download());
    expect(screen.getByTestId('progress').textContent).toBe('starting');
    await act(async () => old.resolve(snapshot()));
    expect(screen.getByTestId('progress').textContent).toBe('starting');
  });

  it('keeps newer progress while still restoring unrelated paused downloads', async () => {
    const old = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(old.promise);
    await mount();
    act(() => onProgress(progress(40)));
    await act(async () =>
      old.resolve(
        snapshot([progress(5), { ...progress(12, 'paused'), name: 'other:latest', done: true }]),
      ),
    );
    expect(screen.getAllByTestId('progress').map((el) => el.textContent)).toEqual(['40', '12']);
  });

  it('does not resurrect a completed download from a late list', async () => {
    const old = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(old.promise);
    await mount();
    act(() => {
      onProgress(progress(40));
      onProgress(progress(100, 'success'));
    });
    await act(async () => old.resolve(snapshot([progress(5)])));
    expect(screen.queryByTestId('progress')).toBeNull();
  });

  it('ignores an older list that finishes after a newer refresh', async () => {
    const old = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(snapshot([progress(60)]));
    await mount();
    await act(async () => onCatalog());
    await act(async () => old.resolve(snapshot([progress(5)])));
    expect(screen.getByTestId('progress').textContent).toBe('60');
  });

  it('keeps a local start while the pull IPC has not registered it yet', async () => {
    await mount();
    fireEvent.click(download());
    await act(async () => onCatalog());
    expect(screen.getByTestId('progress').textContent).toBe('starting');
  });

  it.each([false, true])('keeps the resumed pull guarded after the old refresh (fails=%s)', async (fails) => {
    await mount();
    const first = deferred<{ stopped: boolean }>();
    pull.mockReturnValueOnce(first.promise);
    fireEvent.click(download());
    act(() => onProgress({ ...progress(25, 'paused'), done: true }));
    const old = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(old.promise);
    await act(async () => first.resolve({ stopped: true }));
    const input = document.querySelector('#ollama-manual-download')!;
    fireEvent.change(input, { target: { value: 'test' } });
    const manual = screen.getAllByText(downloadLabel).at(-1)!;
    fireEvent.click(manual);
    expect(pull).toHaveBeenCalledTimes(2);
    act(() => onProgress(progress(40)));
    await act(async () => {
      if (fails) old.reject(new Error('list unavailable'));
      else old.resolve(snapshot([progress(25, 'paused')]));
    });
    fireEvent.click(manual);
    expect(pull).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('progress').textContent).toBe('40');
  });

  it('dispatches once when the same model is submitted twice', async () => {
    await mount();
    const input = document.querySelector('#ollama-manual-download')!;
    fireEvent.change(input, { target: { value: 'test' } });
    const buttons = screen.getAllByText(downloadLabel);
    const manual = buttons[buttons.length - 1]!;
    fireEvent.click(manual);
    fireEvent.click(manual);
    expect(pull).toHaveBeenCalledTimes(1);
    act(() => onProgress(progress(25)));
    fireEvent.click(manual);
    expect(screen.getByTestId('progress').textContent).toBe('25');
    expect(pull).toHaveBeenCalledTimes(1);
  });

  it('offers managed Ollama install on Linux with accurate archive size hint', async () => {
    const actual = await vi.importActual<typeof import('../components/settings/LocalOllamaInstall')>(
      '../components/settings/LocalOllamaInstall',
    );
    expect(actual.offersManagedOllamaInstall('linux')).toBe(true);
    expect(actual.offersManagedOllamaInstall('linux', true)).toBe(true);
    expect(actual.offersManagedOllamaInstall('linux', false)).toBe(false);
    expect(actual.offersManagedOllamaInstall('freebsd')).toBe(false);
    expect(actual.managedOllamaInstallSizeHint('linux')).toBe('1.7GB');
    expect(actual.managedOllamaInstallSizeHint('win32')).toBe('1.4GB');
    expect(actual.managedOllamaInstallSizeHint('darwin')).toBe('150MB');
  });
});

describe('Ollama recommendations on NVIDIA unified memory', () => {
  const hardware = {
    kind: 'nvidia-unified' as const,
    gpuName: 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)',
    dedicatedGb: 62.5,
    systemGb: 64,
    overflowGb: 128,
  };
  const sized = (id: string, minUnifiedMemoryGb: number) => ({
    ...model,
    id,
    name: id,
    libraryName: `${id}:latest`,
    minUnifiedMemoryGb,
  });

  it('shows the VRAM basis, marks overflow models and warns only beyond combined memory', async () => {
    list.mockResolvedValue({
      ...snapshot(),
      catalog: [sized('fits', 32), sized('borrows', 96), sized('too-big', 192)],
      featured: [],
      memoryGb: 64,
      hardware,
    });
    await mount();
    expect(screen.getByText('settings.providers.local.hostProfileNvidiaUnified')).toBeTruthy();
    expect(screen.queryByText('settings.providers.local.hostProfileGeneric')).toBeNull();
    expect(screen.getAllByText('settings.providers.local.systemMemoryOverflow')).toHaveLength(1);
    expect(screen.getAllByText('settings.providers.local.memoryWarning')).toHaveLength(1);
  });

  it('keeps the existing memory line and warning without detected hardware', async () => {
    list.mockResolvedValue({
      ...snapshot(),
      catalog: [sized('fits', 32), sized('borrows', 96)],
      featured: [],
      memoryGb: 63,
    });
    await mount();
    expect(screen.getByText('settings.providers.local.hostProfileGeneric')).toBeTruthy();
    expect(screen.queryByText('settings.providers.local.systemMemoryOverflow')).toBeNull();
    expect(screen.getAllByText('settings.providers.local.memoryWarning')).toHaveLength(1);
  });
});
