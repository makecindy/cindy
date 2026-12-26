import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { fetchChatFileWithToasts } from '@/lib/remoteFileOpen';
import { toast } from '@/lib/toast';
import { refreshLocalThemes } from '@/themes/local-themes';
import { importCindyFile, openCindyPackageFile } from '../importCindyFile';
import type { CindyFileOpenResult } from '../../../shared/cindyFile';

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/remoteFileOpen', () => ({ fetchChatFileWithToasts: vi.fn() }));
vi.mock('@/themes/local-themes', () => ({ refreshLocalThemes: vi.fn(async () => ({ success: true, themes: [], diagnostics: [] })) }));

const t = ((key: string) => key) as never;
function setup(result: CindyFileOpenResult, ghosts: unknown[] = []) {
  const install = vi.fn(async () => ({ ghost: { manifest: { name: 'Legacy' } } }));
  const update = vi.fn(async () => ({ ghost: { manifest: { name: 'Legacy', version: '1.0.1' } } }));
  const inspect = vi.fn(async () => ({ manifest: { id: 'legacy', name: 'Legacy' }, packageSha256: 'a'.repeat(64) }));
  const open = vi.fn(async () => result);
  vi.stubGlobal('window', { electronAPI: { cindyFiles: { open }, ghosts: { inspect, install, update, listSync: () => ({ ghosts }) } } });
  return { open, inspect, install, update };
}
afterEach(() => {
  dataOwnerGenerationTesting.reset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Cindy file import routing', () => {
  it('does not claim a pending file for the wrong account and starts it on rollback', async () => {
    const { open, install } = setup({ type: 'plugin' });
    const pending = { id: 'pending-file', filePath: '/tmp/legacy.cindy', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 } };
    setDataOwnerGeneration(null, 1);
    await importCindyFile(pending, { t });
    expect(open).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-a', 1);
    await importCindyFile(pending, { t });
    expect(open).toHaveBeenCalledExactlyOnceWith({ pendingInstallId: pending.id });
    expect(install).toHaveBeenCalledOnce();
  });

  it('silently ignores a pending file that main refused to claim', async () => {
    const { install } = setup({ type: 'cancelled' });
    setDataOwnerGeneration('owner-a', 1);
    await importCindyFile({ id: 'pending-file', filePath: '/tmp/legacy.cindy', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 } }, { t });
    expect(install).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('checks the selected bytes at plugin inspection even for a pending file with a stale display path', async () => {
    const selection = { filePath: '/tmp/selected.cindy', packageSha256: 'b'.repeat(64) };
    const { inspect, install, update } = setup({ type: 'plugin', selection });
    setDataOwnerGeneration('owner-a', 1);
    await importCindyFile({ id: 'pending', filePath: '/tmp/old.cindy', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 } }, { t });
    expect(inspect).toHaveBeenCalledExactlyOnceWith(selection.filePath);
    expect(install).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('cindyFiles.invalid');
  });

  it('forwards the reviewed hash from a downloaded session file and stops after a generation change', async () => {
    const selection = { filePath: '/tmp/cache.cindy', packageSha256: 'a'.repeat(64) };
    const { inspect, install } = setup({ type: 'plugin', selection });
    setDataOwnerGeneration('owner-a', 1);
    await importCindyFile(selection.filePath, { t });
    expect(install).toHaveBeenCalledExactlyOnceWith(selection.filePath, { enable: true, expectedPackageSha256: selection.packageSha256 });
    inspect.mockImplementationOnce(async () => {
      setDataOwnerGeneration('owner-b', 2);
      return { packageSha256: selection.packageSha256, manifest: { id: 'legacy', name: 'Legacy' } };
    });
    await importCindyFile(selection.filePath, { t });
    expect(install).toHaveBeenCalledOnce();
  });

  it('keeps legacy plugin installation and its package hash unchanged', async () => {
    const { inspect, install } = setup({ type: 'plugin' });
    await importCindyFile('/tmp/legacy.cindy', { t });
    expect(inspect).toHaveBeenCalledWith('/tmp/legacy.cindy');
    expect(install).toHaveBeenCalledWith('/tmp/legacy.cindy', { enable: true, expectedPackageSha256: 'a'.repeat(64) });
    expect(refreshLocalThemes).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('settings.ghosts.toast.installed');
  });

  it('asks main to confirm before an opened file replaces an installed local plugin', async () => {
    const installed = {
      manifest: { id: 'legacy', name: 'Legacy', version: '1.0.0' },
      namespace: 'local', namespaceState: 'confirmed', dir: '/plugins/_ns/local/legacy',
      approval: { state: 'approved', revision: 'r1' },
    };
    const { install, update } = setup({ type: 'plugin' }, [installed]);
    await importCindyFile('/tmp/legacy.cindy', { t });
    expect(install).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledExactlyOnceWith('/tmp/legacy.cindy', expect.objectContaining({
      expectedPackageSha256: 'a'.repeat(64),
      expectedInstalledApproval: 'approved:r1',
      alwaysConfirm: true,
    }));
  });

  it('refreshes installed themes and opens appearance without plugin side effects', async () => {
    const { install, inspect } = setup({ type: 'theme', names: ['Mist'] });
    const openThemes = vi.fn();
    await importCindyFile('/tmp/mist.cindy', { t, openThemes });
    expect(refreshLocalThemes).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledWith('cindyFiles.themeInstalled');
    expect(openThemes).toHaveBeenCalledExactlyOnceWith('/settings?tab=appearance&section=settings.appearance.localThemes.title');
    expect(install).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each(['unsupported', 'invalid', 'failed'] as const)('reports %s without falling back to plugins', async (type) => {
    const { install, inspect } = setup({ type });
    await importCindyFile('/tmp/future.cindy', { t });
    expect(toast.error).toHaveBeenCalledWith(`cindyFiles.${type}`);
    expect(refreshLocalThemes).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
  });

  it('distinguishes a failed list refresh from an already completed installation', async () => {
    setup({ type: 'theme', names: ['Mist'] });
    vi.mocked(refreshLocalThemes).mockRejectedValueOnce(new Error('List unavailable'));
    const openThemes = vi.fn();
    await importCindyFile('/tmp/mist.cindy', { t, openThemes });
    expect(toast.error).toHaveBeenCalledWith('cindyFiles.refreshFailed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(openThemes).toHaveBeenCalledOnce();
  });

  it('opens local .cindy packages directly and ignores non-package paths', async () => {
    const { open, inspect, install } = setup({ type: 'plugin' });
    expect(await openCindyPackageFile('/repo/.cindy', undefined, { t })).toBe(false);
    expect(await openCindyPackageFile('/cache/0123456789abcdef0123-v2-0123456789abcdef0123-.cindy', undefined, { t })).toBe(false);
    expect(await openCindyPackageFile('/repo/eval-lab.cindy#bak', undefined, { t })).toBe(false);
    expect(await openCindyPackageFile('/repo/readme.md', undefined, { t })).toBe(false);
    expect(open).not.toHaveBeenCalled();

    expect(await openCindyPackageFile('/repo/eval-lab-1.0.0.cindy', undefined, { t })).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith('/repo/eval-lab-1.0.0.cindy');
    expect(inspect).toHaveBeenCalledExactlyOnceWith('/repo/eval-lab-1.0.0.cindy');
    expect(install).toHaveBeenCalledExactlyOnceWith('/repo/eval-lab-1.0.0.cindy', {
      enable: true,
      expectedPackageSha256: 'a'.repeat(64),
    });
    expect(fetchChatFileWithToasts).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'device', deviceId: 'remote-mac' } as const,
    { kind: 'ssh', remoteHostId: 'ssh-box' } as const,
  ])('fetches remote .cindy packages to local cache before importing (%j)', async (origin) => {
    const { open, inspect, install } = setup({ type: 'plugin' });
    vi.mocked(fetchChatFileWithToasts).mockResolvedValueOnce('/cache/eval-lab-1.0.0.cindy');
    const opened = await openCindyPackageFile(
      '/remote/eval-lab-1.0.0.cindy',
      { origin, workingDir: '/remote' },
      { t },
    );
    expect(opened).toBe(true);
    expect(fetchChatFileWithToasts).toHaveBeenCalledExactlyOnceWith(
      origin,
      '/remote',
      '/remote/eval-lab-1.0.0.cindy',
    );
    expect(open).toHaveBeenCalledExactlyOnceWith('/cache/eval-lab-1.0.0.cindy');
    expect(inspect).toHaveBeenCalledExactlyOnceWith('/cache/eval-lab-1.0.0.cindy');
    expect(install).toHaveBeenCalledOnce();
  });

  it('aborts cleanly when remote .cindy fetch is cancelled or fails', async () => {
    const { open } = setup({ type: 'plugin' });
    vi.mocked(fetchChatFileWithToasts).mockResolvedValueOnce(null);
    const opened = await openCindyPackageFile(
      '/remote/eval-lab-1.0.0.cindy',
      { origin: { kind: 'device', deviceId: 'remote-mac' }, workingDir: '/remote' },
      { t },
    );
    expect(opened).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent clicks on the same .cindy package while in flight', async () => {
    const deferred = Promise.withResolvers<CindyFileOpenResult>();
    const open = vi.fn(() => deferred.promise);
    vi.stubGlobal('window', {
      electronAPI: {
        cindyFiles: { open },
        ghosts: {
          inspect: vi.fn(async () => ({ manifest: { id: 'eval-lab', name: 'Eval' }, packageSha256: 'b'.repeat(64) })),
          install: vi.fn(async () => ({ ghost: { manifest: { name: 'Eval' } } })),
          listSync: () => ({ ghosts: [] }),
        },
      },
    });
    const first = openCindyPackageFile('/repo/eval-lab.cindy', undefined, { t });
    const second = openCindyPackageFile('/repo/eval-lab.cindy', undefined, { t });
    expect(await second).toBe(false);
    deferred.resolve({ type: 'plugin' });
    expect(await first).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('delegates via openPath when the current window lacks cindyFiles preload', async () => {
    const openPath = vi.fn(async () => ({ success: true }));
    vi.stubGlobal('window', { electronAPI: { openPath } });
    expect(await openCindyPackageFile('/repo/eval-lab.cindy', undefined, { t })).toBe(true);
    expect(openPath).toHaveBeenCalledExactlyOnceWith('/repo/eval-lab.cindy');
  });

  it('drops remote package import if data owner changes while fetching', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const { open, install } = setup({ type: 'plugin' });
    const pendingFetch = Promise.withResolvers<string | null>();
    vi.mocked(fetchChatFileWithToasts).mockReturnValueOnce(pendingFetch.promise);
    const task = openCindyPackageFile(
      '/remote/eval-lab-1.0.0.cindy',
      { origin: { kind: 'device', deviceId: 'remote-mac' }, workingDir: '/remote' },
      { t },
    );
    setDataOwnerGeneration('owner-b', 2);
    pendingFetch.resolve('/cache/eval-lab-1.0.0.cindy');
    expect(await task).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it('drops plugin install handoff if data owner changes while cindyFiles.open is in flight', async () => {
    setDataOwnerGeneration('owner-a', 1);
    const deferred = Promise.withResolvers<CindyFileOpenResult>();
    const inspect = vi.fn();
    vi.stubGlobal('window', {
      electronAPI: {
        cindyFiles: { open: vi.fn(() => deferred.promise) },
        ghosts: { inspect, install: vi.fn(), listSync: () => ({ ghosts: [] }) },
      },
    });
    const task = importCindyFile('/tmp/legacy.cindy', { t });
    setDataOwnerGeneration('owner-b', 2);
    deferred.resolve({ type: 'plugin' });
    await task;
    expect(inspect).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)('ignores stale plugin inspection when it settles by %s', async (outcome) => {
    setDataOwnerGeneration('owner-a', 1);
    const { inspect, install } = setup({ type: 'plugin' });
    const inspected = await inspect();
    inspect.mockClear();
    const inspection = Promise.withResolvers<typeof inspected>();
    inspect.mockReturnValueOnce(inspection.promise);
    const task = importCindyFile('/tmp/legacy.cindy', { t });
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
    setDataOwnerGeneration('owner-b', 2);
    if (outcome === 'resolve') inspection.resolve(inspected);
    else inspection.reject(new Error('Inspection cancelled'));
    await task;
    expect(install).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
