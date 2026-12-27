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
    ['There is not enough space on the disk.', 'bots.import.diskFull'],
    ['The disk is full.', 'bots.import.diskFull'],
    ['permission denied', 'bots.import.permissionDenied'],
    ['Access is denied.', 'bots.import.permissionDenied'],
    ['read ECONNRESET', 'settings.providers.local.pullError.refused'],
    ['Get https://registry.example/v2/blobs: read: connection reset by peer', 'settings.providers.local.pullError.generic'],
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

describe('Ollama failure reasons reported before a generic rejection', () => {
  const retry = 'settings.providers.local.retryDownload';
  const conflict = 'settings.providers.local.conflict';
  const generic = 'settings.providers.local.pullError.generic';
  const diskFull = 'bots.import.diskFull';
  const notReady = () => new Error('[PRECONDITION_FAILED] LOCAL_OLLAMA_NOT_READY');
  const failed = (error: string, name = model.libraryName): LocalModelPullProgress => ({
    name, status: 'error', phase: 'error', done: true, error,
  });
  const toasts = () => vi.mocked(toast.error).mock.calls.map(([message]) => message);
  const begin = async () => {
    const attempt = deferred<{ ok: boolean }>();
    pull.mockReturnValueOnce(attempt.promise);
    await mount();
    fireEvent.click(download());
    return attempt;
  };

  it.each([
    ['write: no space left on device', diskFull],
    ['write: There is not enough space on the disk.', diskFull],
    ['open: permission denied', 'bots.import.permissionDenied'],
    ['open: Access is denied.', 'bots.import.permissionDenied'],
    ['ollama pull interrupted', 'settings.providers.local.pullError.refused'],
    ['read ECONNRESET', 'settings.providers.local.pullError.refused'],
    ['ollama /api/pull failed (404): not-found', 'settings.providers.local.pullError.not-found'],
  ])('shows %s on the card and in the toast', async (message, hint) => {
    const attempt = await begin();
    act(() => {
      onProgress(progress(40));
      onProgress(failed(message));
    });
    await act(async () => attempt.reject(notReady()));
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.getByText(retry)).toBeTruthy();
    expect(toasts()).toEqual([hint]);
  });

  it.each([
    ['no progress', []],
    ['an unclear reason', [progress(40), failed('unexpected EOF')]],
    ['a number inside a digest', [progress(40), failed('blob sha256:ab401cd404ef: unexpected EOF')]],
    ['another model', [progress(40), failed('no space left on device', 'other:latest')]],
    ['a failure from before this attempt began', [failed('no space left on device')]],
    ['a failure followed by a restart', [progress(40), failed('no space left on device'), progress(0, 'starting')]],
  ])('keeps the conflict hint with %s', async (_label, events) => {
    const attempt = await begin();
    act(() => { for (const event of events) onProgress(event); });
    await act(async () => attempt.reject(notReady()));
    expect(toasts()).toEqual([conflict]);
    expect(screen.getByText(generic)).toBeTruthy();
  });

  it.each([
    'unexpected EOF after 404 MB',
    'copied 401 of 900 bytes: unexpected EOF',
    'read 440404 bytes: unexpected EOF',
    'context canceled: propagated from parent',
    'aggregated checksum mismatch',
    'max retries exceeded for hf.co/example/gated-model',
  ])('keeps the conflict hint when the reported text is no clear refusal: %s', async (message) => {
    const attempt = await begin();
    act(() => {
      onProgress(progress(40));
      onProgress(failed(message));
    });
    await act(async () => attempt.reject(notReady()));
    expect(toasts()).toEqual([conflict]);
    expect(screen.getByText(generic)).toBeTruthy();
  });

  it.each([
    ['ollama /api/pull failed (404)', 'not-found'],
    ['ollama /api/pull failed (401)', 'unauthorized'],
    ['pull model manifest: 404: {}', 'not-found'],
    ['pull model manifest: 401: {}', 'unauthorized'],
    ['unexpected status code 404', 'not-found'],
    ['HTTP 401', 'unauthorized'],
    ['server returned HTTP 404.', 'not-found'],
    ['file does not exist', 'not-found'],
    ['access denied', 'unauthorized'],
    ['access to this gated repo is restricted', 'unauthorized'],
    ['GatedRepo', 'unauthorized'],
    ['connection refused', 'refused'],
  ])('still explains a clear refusal: %s', async (message, kind) => {
    const attempt = await begin();
    act(() => {
      onProgress(progress(40));
      onProgress(failed(message));
    });
    await act(async () => attempt.reject(notReady()));
    const hint = `settings.providers.local.pullError.${kind}`;
    expect(toasts()).toEqual([hint]);
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it('does not replace other precondition failures with a reported reason', async () => {
    const attempt = await begin();
    act(() => {
      onProgress(progress(40));
      onProgress(failed('no space left on device'));
    });
    await act(async () => attempt.reject(new Error('[PRECONDITION_FAILED] managed provider id conflict')));
    expect(toasts()).toEqual([conflict]);
    expect(screen.queryByText(diskFull)).toBeNull();
  });

  it('does not reuse the reason of an earlier attempt', async () => {
    const first = await begin();
    act(() => {
      onProgress(progress(40));
      onProgress(failed('no space left on device'));
    });
    await act(async () => first.reject(notReady()));
    pull.mockRejectedValueOnce(notReady());
    await act(async () => { fireEvent.click(screen.getByText(retry)); });
    expect(toasts()).toEqual([diskFull, conflict]);
    expect(screen.queryByText(diskFull)).toBeNull();
  });

  it('drops the reason once the account changes', async () => {
    const attempt = await begin();
    act(() => onProgress(progress(40)));
    await act(async () => setDataOwnerGeneration('other'));
    act(() => onProgress(failed('no space left on device')));
    await act(async () => attempt.reject(notReady()));
    expect(toasts()).toEqual([]);
    await act(async () => setDataOwnerGeneration(null));
  });

  it('does not let an unfinished download of the previous account affect the next one', async () => {
    const first = await begin();
    act(() => onProgress(progress(40)));
    await act(async () => setDataOwnerGeneration('other'));
    const second = deferred<{ ok: boolean }>();
    pull.mockReturnValueOnce(second.promise);
    fireEvent.click(download());
    expect(pull).toHaveBeenCalledTimes(2);
    await act(async () => first.reject(notReady()));
    act(() => {
      onProgress(progress(10));
      onProgress(failed('no space left on device'));
    });
    await act(async () => second.reject(notReady()));
    expect(toasts()).toEqual([diskFull]);
    expect(screen.getByText(diskFull)).toBeTruthy();
    await act(async () => setDataOwnerGeneration(null));
  });

  it('classifies a very long unbroken reason without stalling', async () => {
    const attempt = await begin();
    const started = performance.now();
    act(() => {
      onProgress(progress(40));
      onProgress(failed('a'.repeat(200_000) + ' no space left on device'));
    });
    await act(async () => attempt.reject(notReady()));
    expect(toasts()).toEqual([diskFull]);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('matches the toast to the failure after the page was reopened', async () => {
    const attempt = await begin();
    act(() => onProgress(progress(40)));
    cleanup();
    await mount();
    act(() => onProgress(failed('no space left on device')));
    await act(async () => attempt.reject(notReady()));
    expect(screen.getByText(diskFull)).toBeTruthy();
    expect(toasts()).toEqual([diskFull]);
  });
});

describe('Ollama failure reasons across list refreshes', () => {
  const diskFull = 'bots.import.diskFull';
  const resume = () => screen.getByRole('button', { name: 'settings.providers.local.resumeDownload' });
  const cancel = () => screen.getByRole('button', { name: 'settings.providers.local.cancelDownload' });
  const at = (completed: number, phase: LocalModelPullProgress['phase'] = 'downloading') =>
    ({ ...progress(completed, phase), completed, total: 100, done: phase === 'paused' });
  const refreshWith = async (...pulls: LocalModelPullProgress[]) => {
    list.mockResolvedValue(snapshot(pulls));
    await act(async () => onCatalog());
  };
  const failAt = async (completed: number) => {
    const attempt = deferred<{ ok: boolean }>();
    pull.mockReturnValueOnce(attempt.promise);
    await mount();
    fireEvent.click(download());
    act(() => onProgress(at(completed)));
    await act(async () => attempt.reject(new Error('no space left on device')));
    expect(screen.getByText(diskFull)).toBeTruthy();
  };

  it('keeps the reason beside the checkpoint and still resumes', async () => {
    await failAt(40);
    await refreshWith(at(30, 'paused'));
    await refreshWith(at(30, 'paused'));
    expect(screen.getByText(diskFull)).toBeTruthy();
    expect(screen.getByTestId('progress').textContent).toBe('30');
    expect(cancel()).toBeTruthy();
    fireEvent.click(resume());
    expect(pull).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(diskFull)).toBeNull();
    act(() => onProgress(at(45, 'paused')));
    await refreshWith(at(45, 'paused'));
    expect(resume()).toBeTruthy();
    expect(screen.queryByText(diskFull)).toBeNull();
  });

  it('discards the checkpoint together with the reason', async () => {
    await failAt(40);
    await refreshWith(at(30, 'paused'));
    discard.mockResolvedValueOnce(undefined);
    list.mockResolvedValue(snapshot());
    await act(async () => { fireEvent.click(cancel()); });
    expect(discard).toHaveBeenCalledWith(model.libraryName);
    expect(abort).not.toHaveBeenCalled();
    expect(screen.queryByText(diskFull)).toBeNull();
    expect(download()).toBeTruthy();
  });

  it.each([[[at(60, 'paused')]], [[at(30, 'paused')], [at(35, 'paused')]], [[at(30, 'paused')], [], [at(30, 'paused')]]])(
    'does not attach the reason to a checkpoint from other work (%#)',
    async (...lists) => {
      await failAt(40);
      for (const pulls of lists) await refreshWith(...pulls);
      expect(resume()).toBeTruthy();
      expect(screen.queryByText(diskFull)).toBeNull();
    },
  );

  it('does not carry the reason into the next account', async () => {
    await failAt(40);
    list.mockResolvedValue(snapshot([at(20, 'paused')]));
    await act(async () => setDataOwnerGeneration('other'));
    expect(resume()).toBeTruthy();
    expect(screen.queryByText(diskFull)).toBeNull();
    await act(async () => setDataOwnerGeneration(null));
    await refreshWith(at(20, 'paused'));
    expect(screen.queryByText(diskFull)).toBeNull();
  });

  it('hides the failure of the previous account before its list arrives', async () => {
    await failAt(40);
    list.mockReturnValue(new Promise(() => undefined));
    await act(async () => setDataOwnerGeneration('other'));
    expect(screen.queryByText(diskFull)).toBeNull();
    expect(download()).toBeTruthy();
    await act(async () => setDataOwnerGeneration(null));
  });

  it('keeps the bytes of a newer attempt when an older list arrives empty', async () => {
    const old = deferred<ReturnType<typeof snapshot>>();
    const attempt = deferred<{ ok: boolean }>();
    pull.mockReturnValueOnce(attempt.promise);
    await mount();
    list.mockReturnValueOnce(old.promise);
    act(() => onCatalog());
    fireEvent.click(download());
    act(() => onProgress(at(40)));
    await act(async () => attempt.reject(new Error('no space left on device')));
    await act(async () => old.resolve(snapshot()));
    await refreshWith(at(30, 'paused'));
    expect(resume()).toBeTruthy();
    expect(screen.getByText(diskFull)).toBeTruthy();
  });

  it('uses one progress subscription per page and releases it on close', async () => {
    const maker = window.electronAPI.maker;
    const release = vi.fn();
    const subscribe = vi.fn((_listener: Parameters<typeof maker.onLocalModelPullProgress>[0]) => release);
    maker.onLocalModelPullProgress = subscribe;
    await mount();
    fireEvent.click(download());
    expect(pull).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    cleanup();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('keeps the failure reason on a paused manual download', async () => {
    const attempt = deferred<{ ok: boolean }>();
    pull.mockReturnValueOnce(attempt.promise);
    await mount();
    const input = document.getElementById('ollama-manual-download')!;
    fireEvent.change(input, { target: { value: 'custom:7b' } });
    const buttons = screen.getAllByText(downloadLabel);
    fireEvent.click(buttons[buttons.length - 1]!);
    act(() => onProgress({ ...at(40), name: 'custom:7b' }));
    await act(async () => attempt.reject(new Error('no space left on device')));
    list.mockResolvedValue(snapshot([{ ...at(30, 'paused'), name: 'custom:7b' }]));
    await act(async () => onCatalog());
    expect(screen.getByText(diskFull)).toBeTruthy();
    expect(resume()).toBeTruthy();
  });

  it('leaves an ordinary pause without a failure reason', async () => {
    await mount();
    await refreshWith(at(30, 'paused'));
    expect(resume()).toBeTruthy();
    expect(document.querySelector('article [role="status"]')).toBeNull();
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

describe('Ollama requests that outlive a generation of the same account', () => {
  const button = (action: string) =>
    screen.queryByRole('button', { name: `settings.providers.local.${action}Download` });
  const paused = { ...progress(25, 'paused'), done: true };
  const renew = () => setDataOwnerGeneration('account', 2);

  beforeEach(() => setDataOwnerGeneration('account', 1));
  afterEach(() => {
    cleanup();
    setDataOwnerGeneration(null);
  });

  const expectResumable = () => {
    expect(screen.getByTestId('progress').textContent).toBe('25');
    expect(toast.error).not.toHaveBeenCalled();
    fireEvent.click(button('resume')!);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(pull).toHaveBeenCalledWith(model.libraryName);
  };

  it('keeps waiting for cancellation cleanup after the same account reloads', async () => {
    const running = deferred<{ stopped: 'cancel' }>();
    const cleanup = deferred<void>();
    const retryAttempt = deferred<{ ok: true }>();
    pull.mockReturnValueOnce(running.promise).mockReturnValueOnce(retryAttempt.promise);
    abort.mockReturnValueOnce(cleanup.promise);
    await mount();
    const input = document.querySelector('#ollama-manual-download')!;
    fireEvent.change(input, { target: { value: model.libraryName } });
    fireEvent.click(screen.getAllByText(downloadLabel).at(-1)!);
    expect(pull).toHaveBeenCalledWith(model.libraryName);
    act(() => onProgress(progress(25)));
    fireEvent.click(button('cancel')!);
    expect(abort).toHaveBeenCalledWith('cancel', model.libraryName);
    await act(async () => {
      onProgress({ ...progress(25, 'cancelled'), done: true });
      running.resolve({ stopped: 'cancel' });
    });
    await act(async () => renew());
    const manual = screen.getAllByText(downloadLabel).at(-1)!.closest('button')!;
    expect(manual.disabled).toBe(true);
    fireEvent.click(manual);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('settings.providers.local.cancelDownload');
    list.mockResolvedValue(snapshot());
    await act(async () => cleanup.resolve());
    const retry = screen.getAllByText(downloadLabel).at(-1)!.closest('button')!;
    expect(retry.disabled).toBe(false);
    fireEvent.click(retry);
    expect(pull).toHaveBeenCalledTimes(2);
    expect(pull).toHaveBeenLastCalledWith(model.libraryName);
  });

  it.each([
    ['pause', 'resolves', 'before'],
    ['pause', 'resolves', 'after'],
    ['pause', 'rejects', 'before'],
    ['pause', 'rejects', 'after'],
    ['cancel', 'resolves', 'before'],
    ['cancel', 'resolves', 'after'],
    ['cancel', 'rejects', 'before'],
    ['cancel', 'rejects', 'after'],
  ])('keeps the paused download when an old %s %s %s the new list arrives', async (action, outcome, order) => {
    const old = deferred<void>();
    const next = deferred<ReturnType<typeof snapshot>>();
    abort.mockReturnValueOnce(old.promise);
    list.mockResolvedValueOnce(snapshot([progress(25)])).mockReturnValueOnce(next.promise);
    await mount();
    fireEvent.click(button(action)!);
    expect(abort).toHaveBeenCalledWith(action, model.libraryName);
    await act(async () => renew());
    const settle = () => act(async () => {
      if (outcome === 'rejects') old.reject(new Error('offline'));
      else old.resolve();
    });
    list.mockResolvedValue(snapshot([paused]));
    if (order === 'before') await settle();
    await act(async () => next.resolve(snapshot([paused])));
    if (order === 'after') await settle();
    expectResumable();
    expect(list).toHaveBeenCalledTimes(2);
  });

  const beginPause = async () => {
    const pause = deferred<void>();
    abort.mockReturnValueOnce(pause.promise);
    list.mockResolvedValueOnce(snapshot([progress(25)]));
    await mount();
    fireEvent.click(button('pause')!);
    expect(abort).toHaveBeenCalledWith('pause', model.libraryName);
    return pause;
  };

  it.each([
    ['resolves', 'before'],
    ['resolves', 'after'],
    ['rejects', 'before'],
    ['rejects', 'after'],
  ])('recovers a hidden checkpoint when pause %s %s the empty list arrives', async (outcome, order) => {
    const pause = await beginPause();
    const next = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(next.promise).mockResolvedValueOnce(snapshot([{ ...paused, name: 'test' }]));
    if (outcome === 'resolves') act(() => onProgress(paused));
    await act(async () => renew());
    const settle = () => act(async () => {
      if (outcome === 'rejects') pause.reject(new Error('owner changed'));
      else pause.resolve();
    });
    if (order === 'before') await settle();
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve(snapshot()));
    if (order === 'after') {
      expect(screen.queryByTestId('progress')).toBeNull();
      await settle();
    }
    expectResumable();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('restores only the missing checkpoint when the old pull and pause both settle', async () => {
    const running = deferred<{ stopped: 'pause' }>();
    const pause = deferred<void>();
    pull.mockReturnValueOnce(running.promise);
    abort.mockReturnValueOnce(pause.promise);
    await mount();
    fireEvent.click(download());
    act(() => onProgress(progress(25)));
    fireEvent.click(button('pause')!);
    await act(async () => renew());
    const other = { ...progress(60), name: 'other:latest' };
    act(() => onProgress(other));
    list.mockResolvedValueOnce(snapshot([paused, { ...other, percent: 10 }]));
    await act(async () => {
      running.resolve({ stopped: 'pause' });
      pause.resolve();
    });
    expect(list).toHaveBeenCalledTimes(3);
    expect(screen.getAllByTestId('progress').map((el) => el.textContent)).toEqual(['25', '60']);
    expect(button('resume')).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(['other account', 'progress', 'success', 'unmount'])('skips pause recovery after %s', async (event) => {
    const pause = await beginPause();
    await act(async () => setDataOwnerGeneration(event === 'other account' ? 'other' : 'account', 2));
    if (event === 'progress') act(() => onProgress(progress(60)));
    if (event === 'success') act(() => onProgress(progress(100, 'success')));
    if (event === 'unmount') cleanup();
    list.mockResolvedValue(snapshot([paused]));
    await act(async () => pause.resolve());
    expect(list).toHaveBeenCalledTimes(2);
    expect(button('resume')).toBeNull();
    if (event === 'progress') expect(screen.getByTestId('progress').textContent).toBe('60');
  });

  it.each(['progress', 'list', 'account'])('ignores a late recovered checkpoint after newer %s', async (event) => {
    const pause = await beginPause();
    await act(async () => renew());
    const recovery = deferred<ReturnType<typeof snapshot>>();
    list.mockReturnValueOnce(recovery.promise);
    await act(async () => pause.resolve());
    expect(list).toHaveBeenCalledTimes(3);
    if (event === 'progress') act(() => onProgress(progress(60)));
    else {
      list.mockResolvedValueOnce(snapshot([progress(60)]));
      await act(async () => event === 'list' ? onCatalog() : setDataOwnerGeneration('other'));
    }
    await act(async () => recovery.resolve(snapshot([paused])));
    expect(screen.getByTestId('progress').textContent).toBe('60');
    expect(button('resume')).toBeNull();
  });

  it('ignores an old list that arrives before the new generation renders', async () => {
    const old = deferred<ReturnType<typeof snapshot>>();
    abort.mockResolvedValueOnce(undefined);
    list.mockResolvedValueOnce(snapshot([progress(25)])).mockReturnValueOnce(old.promise);
    await mount();
    await act(async () => { fireEvent.click(button('pause')!); });
    expect(list).toHaveBeenCalledTimes(2);
    list.mockResolvedValue(snapshot([paused]));
    await act(async () => {
      old.resolve({ ...snapshot(), catalogDirty: true } as ReturnType<typeof snapshot>);
      renew();
    });
    expect(changed).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(3);
    expectResumable();
  });

  it('loads the current list once when an old runtime start completes', async () => {
    const start = deferred<{ kind: 'ready' }>();
    Object.assign(window.electronAPI.maker, { localModelStart: () => start.promise });
    const stopped = (pulls: LocalModelPullProgress[] = []) => ({ ...snapshot(pulls), status: { kind: 'stopped' } });
    list.mockResolvedValueOnce(stopped()).mockResolvedValueOnce(stopped([paused]));
    await mount();
    fireEvent.click(screen.getByText('settings.providers.local.start'));
    await act(async () => renew());
    const other = { ...model, id: 'other', name: 'Other model', libraryName: 'other:latest' };
    list.mockResolvedValue({
      ...snapshot([paused]),
      catalog: [model, other],
      featured: [model, other],
      models: [{ name: other.libraryName }],
    });
    await act(async () => start.resolve({ kind: 'ready' }));
    expect(list).toHaveBeenCalledTimes(3);
    fireEvent.change(document.getElementById('ollama-model-search')!, { target: { value: 'Other' } });
    expect(screen.getByText('settings.providers.local.alreadyInstalled')).toBeTruthy();
    fireEvent.change(document.getElementById('ollama-model-search')!, { target: { value: '' } });
    expectResumable();
  });
});
