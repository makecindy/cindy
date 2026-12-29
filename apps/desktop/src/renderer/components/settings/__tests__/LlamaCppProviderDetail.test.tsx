// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
import { toast } from '@/lib/toast';
import { LlamaCppProviderDetail } from '../LlamaCppProviderDetail';

const variant = {
  repo: 'owner/model',
  file: 'model.gguf',
  quantization: 'Q4_K_M',
  sizeBytes: 1234,
  verifiedAt: '2026-09-25',
};
const catalog = [
  {
    id: 'model',
    name: 'Test model',
    aliases: [],
    descriptions: { en: 'Shared model description' },
    variants: [variant],
  },
];
afterEach(cleanup);
function api(installed = false) {
  const maker = {
    llamaCppStatus: vi
      .fn()
      .mockResolvedValue({ installed, supported: true, running: installed, models: [], catalog }),
    llamaCppInstall: vi.fn().mockResolvedValue(undefined),
    llamaCppFiles: vi.fn().mockResolvedValue([{ name: 'model.gguf', size: 1234 }]),
    llamaCppDownload: vi.fn().mockResolvedValue(undefined),
    llamaCppStart: vi.fn().mockResolvedValue(undefined),
    llamaCppStop: vi.fn(),
    llamaCppCancel: vi.fn().mockResolvedValue(undefined),
  };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker } });
  return maker;
}
describe('llama.cpp uses the Ollama detail flow', () => {
  it('clears a transient polling error after status recovers', async () => {
    const maker = api(true);
    maker.llamaCppStatus.mockRejectedValueOnce(new Error('temporary I/O failure'));
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull(), { timeout: 2500 });
    expect(screen.getByText('Test model')).toBeTruthy();
  });
  it('explains and blocks configuration in a borrowing instance', async () => {
    const maker = api(true);
    maker.llamaCppStatus.mockResolvedValue({
      installed: true,
      supported: true,
      running: true,
      canConfigure: false,
      models: [],
      catalog,
    });
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    await screen.findByText('settings.providers.llamacpp.ownedElsewhere');
    const download = screen.getByRole('button', {
      name: 'settings.providers.local.downloadAdd',
    });
    expect((download as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(download);
    expect(maker.llamaCppDownload).not.toHaveBeenCalled();
  });
  it.each([true, false, undefined])(
    'only exposes owner controls with explicit capability %s',
    async (canManageRuntime) => {
      const maker = api(true);
      maker.llamaCppStatus.mockResolvedValue({
        installed: true,
        supported: true,
        running: true,
        canManageRuntime,
        models: [],
        catalog,
      });
      render(<LlamaCppProviderDetail onChanged={() => {}} />);
      await screen.findByText('Test model');
      const manage = screen.queryByText('settings.providers.llamacpp.manageRuntime');
      if (canManageRuntime === true) {
        expect(manage).toBeTruthy();
        fireEvent.click(manage!);
        fireEvent.click(
          screen.getByRole('button', { name: 'settings.providers.llamacpp.restart' }),
        );
        await waitFor(() => expect(maker.llamaCppStart).toHaveBeenCalledOnce());
        expect(
          screen.getByRole('button', { name: 'settings.providers.llamacpp.stop' }),
        ).toBeTruthy();
      } else {
        expect(manage).toBeNull();
        expect(maker.llamaCppStart).not.toHaveBeenCalled();
        expect(maker.llamaCppStop).not.toHaveBeenCalled();
      }
    },
  );
  it('only exposes pause when supported and resumes the same download after reopening', async () => {
    const maker = api(true);
    const snapshot = {
      installed: true,
      supported: true,
      running: true,
      canPauseDownload: true,
      models: [],
      catalog,
      operation: { kind: 'download', model: variant, completed: 50, total: 100, paused: false },
    };
    maker.llamaCppStatus.mockImplementation(async () => structuredClone(snapshot));
    maker.llamaCppCancel.mockImplementation(async (action) => {
      snapshot.operation.paused = action === 'pause';
    });
    const first = render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.local.pauseDownload' }),
    );
    expect(
      await screen.findByRole('button', { name: 'settings.providers.local.resumeDownload' }),
    ).toBeTruthy();
    first.unmount();
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.local.resumeDownload' }),
    );
    await waitFor(() => expect(maker.llamaCppCancel).toHaveBeenLastCalledWith('resume'));
    expect(maker.llamaCppDownload).not.toHaveBeenCalled();
    expect(maker.llamaCppStart).not.toHaveBeenCalled();
  });
  it('installs without starting the service; model use owns startup', async () => {
    const maker = api();
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    expect(await screen.findByText('Test model')).toBeTruthy();
    expect(screen.getByText('Shared model description')).toBeTruthy();
    expect(
      screen
        .getByRole('button', { name: 'settings.providers.local.downloadAdd' })
        .hasAttribute('disabled'),
    ).toBe(true);
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.providers.local.installInCindy' }),
    );
    await waitFor(() => expect(maker.llamaCppStatus).toHaveBeenCalledTimes(2));
    expect(maker.llamaCppStart).not.toHaveBeenCalled();
    expect(maker.llamaCppInstall).toHaveBeenCalledOnce();
    expect(maker.llamaCppDownload).not.toHaveBeenCalled();
  });
  it('allows downloads while stopped without a manual startup step', async () => {
    const maker = api(true);
    maker.llamaCppStatus.mockResolvedValue({
      installed: true,
      supported: true,
      running: false,
      models: [],
      catalog,
    });
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    const button = await screen.findByRole('button', {
      name: 'settings.providers.local.downloadAdd',
    });
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: 'settings.providers.local.start' })).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(maker.llamaCppDownload).toHaveBeenCalledOnce());
    expect(maker.llamaCppStart).not.toHaveBeenCalled();
  });
  it('puts progress and cancellation in the model card and finishes without a second apply action', async () => {
    const maker = api(true);
    let finish!: () => void;
    maker.llamaCppDownload.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const onChanged = vi.fn();
    render(<LlamaCppProviderDetail onChanged={onChanged} />);
    const name = await screen.findByText('Test model');
    const card = name.closest('article')!;
    fireEvent.click(
      within(card).getByRole('button', { name: 'settings.providers.local.downloadAdd' }),
    );
    const activeCard = screen.getByText('Test model').closest('article')!;
    expect(
      screen.queryByRole('button', { name: 'settings.providers.local.pauseDownload' }),
    ).toBeNull();
    expect(within(activeCard).getByRole('progressbar')).toBeTruthy();
    fireEvent.click(
      within(activeCard).getByRole('button', { name: 'settings.providers.local.cancelDownload' }),
    );
    expect(maker.llamaCppCancel).toHaveBeenCalledOnce();
    maker.llamaCppStatus.mockResolvedValue({
      installed: true,
      supported: true,
      running: true,
      models: [{ ...variant, id: 'downloaded', size: 1234 }],
      catalog,
    });
    await act(async () => finish());
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('settings.providers.llamacpp.applyModels')).toBeNull();
    expect(maker.llamaCppStart).not.toHaveBeenCalled();
    fireEvent.change(
      screen.getByRole('textbox', { name: 'settings.providers.local.searchPlaceholder' }),
      { target: { value: 'Test' } },
    );
    expect(screen.getByText('settings.providers.local.alreadyInstalled')).toBeTruthy();
  });
  it('offers retry on the failed card and does not add or start a failed download', async () => {
    const maker = api(true);
    maker.llamaCppDownload.mockRejectedValueOnce(
      new Error('[PRECONDITION_FAILED] DOWNLOAD_CHECKSUM'),
    );
    const changed = vi.fn();
    render(<LlamaCppProviderDetail onChanged={changed} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.local.downloadAdd' }),
    );
    const retry = await screen.findByRole('button', {
      name: 'settings.providers.local.retryDownload',
    });
    expect(changed).not.toHaveBeenCalled();
    expect(maker.llamaCppStart).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(maker.llamaCppDownload).toHaveBeenCalledTimes(2));
  });
  it('restores a download in its card after leaving and reopening details', async () => {
    const maker = api(true);
    maker.llamaCppStatus.mockResolvedValue({
      installed: true,
      supported: true,
      running: true,
      models: [],
      catalog,
      operation: {
        kind: 'download',
        model: variant,
        completed: 50,
        total: 100,
        bytesPerSecond: 25,
      },
    });
    const { unmount } = render(<LlamaCppProviderDetail onChanged={() => {}} />);
    await waitFor(() =>
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50'),
    );
    unmount();
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    await waitFor(() =>
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50'),
    );
    expect(screen.getByRole('progressbar').closest('article')?.textContent).toContain('Test model');
  });
  const retryName = { name: 'settings.providers.local.retryDownload' };
  const addName = { name: 'settings.providers.local.downloadAdd' };
  const failedKey = 'settings.providers.llamacpp.failed';
  it.each([
    ['[PRECONDITION_FAILED] DISK_SPACE', 'bots.import.diskFull'],
    ['[PRECONDITION_FAILED] MODEL_INCOMPLETE', 'settings.providers.llamacpp.downloadError.incomplete'],
    ['[PRECONDITION_FAILED] DOWNLOAD_CHECKSUM', 'settings.providers.llamacpp.downloadError.checksum'],
    ['[PRECONDITION_FAILED] MODEL_NOT_FOUND', 'settings.providers.llamacpp.downloadError.unavailable'],
    ['[PRECONDITION_FAILED] DOWNLOAD_NETWORK', 'settings.providers.llamacpp.downloadError.network'],
    ['[PRECONDITION_FAILED] DOWNLOAD_TIMEOUT', 'settings.providers.llamacpp.downloadError.timeout'],
    ['[PRECONDITION_FAILED] DOWNLOAD_FORBIDDEN', 'settings.providers.llamacpp.downloadError.forbidden'],
    ['[PRECONDITION_FAILED] DOWNLOAD_NOT_FOUND', 'settings.providers.llamacpp.downloadError.notFound'],
    ['[PRECONDITION_FAILED] DOWNLOAD_BLOCKED', 'settings.providers.llamacpp.downloadError.blocked'],
    ['[PRECONDITION_FAILED] DOWNLOAD_SIZE', 'settings.providers.llamacpp.downloadError.size'],
    ['[PRECONDITION_FAILED] RUNTIME_OWNED_ELSEWHERE', 'settings.providers.llamacpp.ownedElsewhere'],
    ['[INVALID_PARAMS] INVALID_MODEL', 'settings.providers.llamacpp.invalid'],
    ['[PRECONDITION_FAILED] LLAMACPP_OPERATION_FAILED', failedKey],
    ['[PRECONDITION_FAILED] constructor', failedKey],
    ['[PRECONDITION_FAILED] DISK_SPACE at /synthetic/path https://example.invalid/x', failedKey],
    ['DISK_SPACE /synthetic/path', failedKey],
  ])('shows the same controlled reason on the card and in the toast for %s', async (message, key) => {
    vi.mocked(toast.error).mockClear();
    const maker = api(true);
    maker.llamaCppDownload.mockRejectedValueOnce(new Error(message));
    const { container } = render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', addName));
    const card = (await screen.findByRole('button', retryName)).closest('article')!;
    expect(within(card).getByText(key)).toBeTruthy();
    expect(vi.mocked(toast.error).mock.calls).toEqual([[key]]);
    expect(container.textContent).not.toMatch(/synthetic|example\.invalid|DISK_SPACE/);
  });
  it('clears the old reason on retry and shows only the latest one', async () => {
    const maker = api(true);
    let reject!: (cause: Error) => void;
    maker.llamaCppDownload
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DISK_SPACE'))
      .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole('button', addName));
    await screen.findByText('bots.import.diskFull');
    fireEvent.click(await screen.findByRole('button', retryName));
    expect(screen.queryByText('bots.import.diskFull')).toBeNull();
    await act(async () => reject(new Error('[PRECONDITION_FAILED] DOWNLOAD_CHECKSUM')));
    expect(await screen.findByText('settings.providers.llamacpp.downloadError.checksum')).toBeTruthy();
    expect(screen.queryByText('bots.import.diskFull')).toBeNull();
  });
  it('keeps each reason on the download it belongs to and stays quiet on cancel', async () => {
    const maker = api(true);
    const second = { ...variant, repo: 'owner/other', file: 'other.gguf' };
    maker.llamaCppStatus.mockResolvedValue({
      installed: true, supported: true, running: true, models: [],
      catalog: [...catalog, { ...catalog[0], id: 'other', name: 'Other model', variants: [second] }],
    });
    maker.llamaCppDownload
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] DISK_SPACE'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MODEL_INCOMPLETE'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] OPERATION_CANCELLED'));
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.change(
      await screen.findByRole('textbox', { name: 'settings.providers.local.searchPlaceholder' }),
      { target: { value: 'model' } },
    );
    const card = (name: string) => screen.getByText(name).closest('article')!;
    await screen.findByText('Other model');
    fireEvent.click(within(card('Test model')).getByRole('button', addName));
    await within(card('Test model')).findByText('bots.import.diskFull');
    fireEvent.click(within(card('Other model')).getByRole('button', addName));
    await within(card('Other model')).findByText('settings.providers.llamacpp.downloadError.incomplete');
    expect(screen.queryByText('bots.import.diskFull')).toBeNull();
    expect(within(card('Test model')).getByRole('button', addName)).toBeTruthy();
    vi.mocked(toast.error).mockClear();
    fireEvent.click(within(card('Other model')).getByRole('button', retryName));
    await waitFor(() => expect(within(card('Other model')).getByRole('button', addName)).toBeTruthy());
    expect(screen.queryByText('settings.providers.llamacpp.downloadError.incomplete')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });
  it('shows the reason on a manually chosen file as well', async () => {
    const maker = api(true);
    maker.llamaCppStatus.mockResolvedValue({
      installed: true, supported: true, running: true, models: [], catalog: [],
    });
    maker.llamaCppDownload.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MODEL_NOT_FOUND'));
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.change(await screen.findByPlaceholderText('owner/model-GGUF'), {
      target: { value: 'owner/model' },
    });
    const find = screen.getByRole('button', { name: 'settings.providers.llamacpp.findFiles' });
    await waitFor(() => expect((find as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(find);
    const add = await screen.findByRole('button', addName);
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(add);
    expect(await screen.findByText('settings.providers.llamacpp.downloadError.unavailable')).toBeTruthy();
  });
  it.each([
    ['MODEL_NOT_FOUND', 'settings.providers.llamacpp.downloadError.unavailable'],
    ['MODEL_INCOMPLETE', 'settings.providers.llamacpp.downloadError.incomplete'],
  ])('shows the specific reason when looking up files fails with %s', async (reason, key) => {
    vi.mocked(toast.error).mockClear();
    const maker = api(true);
    maker.llamaCppStatus.mockResolvedValue({
      installed: true, supported: true, running: true, models: [], catalog: [],
    });
    maker.llamaCppFiles.mockRejectedValueOnce(new Error(`[PRECONDITION_FAILED] ${reason}`));
    render(<LlamaCppProviderDetail onChanged={() => {}} />);
    fireEvent.change(await screen.findByPlaceholderText('owner/model-GGUF'), {
      target: { value: 'owner/model' },
    });
    const find = screen.getByRole('button', { name: 'settings.providers.llamacpp.findFiles' });
    await waitFor(() => expect((find as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(find);
    expect((await screen.findByRole('alert')).textContent).toBe(key);
    await waitFor(() => expect(vi.mocked(toast.error).mock.calls).toEqual([[key]]));
  });
});
