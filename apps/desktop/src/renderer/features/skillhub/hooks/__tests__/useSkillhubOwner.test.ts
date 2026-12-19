// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { toast, type ToastOptions } from '@/lib/toast';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/toast', () => ({ toast: {
  warning: vi.fn(() => 'cleanup-notice'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn(),
} }));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'publisher', mode: 'cloud' }) }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: [], isLoading: false }) }));
vi.mock('@/features/cc-agent/useRegisterCCAgentSidebar', () => ({ useRegisterCCAgentSidebar: vi.fn() }));
import { useSkillhubStoreSync } from '../../SkillhubFeatureLayout';

import {
  bootstrapSkillhub,
  refresh,
  reset,
  setSkillhubDataOwner,
  syncProjects,
  useSkillhub,
} from '../useSkillhub';

type SkillhubApi = Window['electronAPI']['skillhub'];
type Reply<K extends keyof Pick<SkillhubApi, 'sync' | 'reconcileMineRegistry'>> = Awaited<ReturnType<SkillhubApi[K]>>;

function localSkill(root: string, name: string): SkillhubSkill {
  const absolutePath = `${root}/${name}`;
  return {
    id: `skill:global:${name}`,
    urlKey: `skill/global/${name}`,
    kind: 'skill',
    scope: 'global',
    engine: 'claude-code',
    linkedEngines: [],
    name,
    absolutePath,
    mdPath: `${absolutePath}/SKILL.md`,
    files: [],
    registryEntry: null,
  };
}

describe('SkillHub data-owner bootstrap', () => {
  const scan = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    scan.mockResolvedValue({
      success: true,
      skills: [],
      sources: [],
      learnSkillEnabled: true,
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      skillhub: {
        scan,
        onLocalStateChanged: vi.fn(() => vi.fn()),
      },
      onAuthStateChange: vi.fn(() => vi.fn()),
    };
  });

  it('starts a fresh local scan when cloud auth switches to local mode', async () => {
    setSkillhubDataOwner('cloud-owner');
    bootstrapSkillhub();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(1));

    setSkillhubDataOwner('local-v1');
    bootstrapSkillhub();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2));

    expect(scan).toHaveBeenLastCalledWith({ projects: [] });
  });

  it('restores cleanup notices from scanning and invalidates old actions across owner changes', async () => {
    reset();
    const retry = vi.fn(async () => ({ complete: true }));
    window.electronAPI.skillhub.retryUninstallCleanup = retry;
    scan.mockResolvedValue({ success: true, skills: [], sources: [], pendingCleanups: [{ token: 'receipt', name: 'example' }] });
    await refresh();
    await refresh();
    expect(toast.warning).toHaveBeenCalledOnce();
    const firstAction = (vi.mocked(toast.warning).mock.calls[0]![1] as ToastOptions).action!;
    setSkillhubDataOwner('another-owner');
    firstAction.onClick();
    expect(retry).not.toHaveBeenCalled();
    await refresh();
    const newAction = (vi.mocked(toast.warning).mock.calls.at(-1)![1] as ToastOptions).action!;
    newAction.onClick();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    expect(retry).toHaveBeenCalledWith('receipt');
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith('skillhub.management.cleanupComplete'));
    reset();
  });

  it('makes a stale refresh wait for and return the newest scan result', async () => {
    reset();
    let resolveFirst!: (value: { success: true; skills: SkillhubSkill[]; sources: [] }) => void;
    let resolveSecond!: (value: { success: true; skills: SkillhubSkill[]; sources: [] }) => void;
    scan
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
    const latestSkill = { id: 'skill:global:latest', name: 'latest' } as SkillhubSkill;

    const first = refresh();
    const second = refresh();
    let firstSettled = false;
    void first.then(() => { firstSettled = true; });

    resolveFirst({ success: true, skills: [], sources: [] });
    await Promise.resolve();
    expect(firstSettled).toBe(false);

    resolveSecond({ success: true, skills: [latestSkill], sources: [] });
    await expect(second).resolves.toEqual([latestSkill]);
    await expect(first).resolves.toEqual([latestSkill]);
  });

  it('keeps Learn availability aligned with its preference when scanning fails', async () => {
    reset();
    scan.mockResolvedValue({
      success: false,
      error: 'scan failed',
      learnSkillEnabled: false,
    });
    const { result } = renderHook(() => useSkillhub());

    await act(async () => {
      await refresh();
    });

    expect(result.current.learnSkillEnabled).toBe(false);
  });

  it.each([
    { success: false, error: 'Scan timed out' },
    { success: true, skills: [], sources: [{ kind: 'skill', scope: 'global', path: '', status: { state: 'error', message: 'Scan timed out' } }] },
  ])('keeps the last list on a failed manual scan (IPC success: $success)', async (failure) => {
    reset();
    const { result, unmount } = renderHook(useSkillhub);
    const projects = [{ projectRoot: '/project', hash: 'project-hash' }];
    const previous = { id: 'project-skill', description: 'Before' } as SkillhubSkill;
    scan.mockResolvedValueOnce({ success: true, skills: [previous], sources: [] });
    await act(async () => syncProjects([{ ...projects[0], displayName: 'Project' }]));
    expect(result.current.skills).toEqual([previous]);
    const marketInput = result.current.marketSyncSkills;
    const failed = Promise.withResolvers<unknown>();
    scan.mockImplementationOnce(() => failed.promise);

    act(() => {
      void result.current.rescan();
      void result.current.rescan();
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.skills).toEqual([previous]);
    expect(scan.mock.calls).toEqual([[{ projects }], [{ projects }]]);
    await act(async () => failed.resolve(failure));
    expect(result.current).toMatchObject({ skills: [previous], loading: false, error: 'Scan timed out' });

    const updated = { ...previous, description: 'After' };
    scan.mockResolvedValueOnce({ success: true, skills: [updated], sources: [] });
    await act(async () => { await result.current.rescan(); });
    expect(result.current).toMatchObject({ skills: [updated], loading: false, error: null });
    expect(result.current.marketSyncSkills).toBe(marketInput);
    unmount();
    reset();
  });

  it.each([
    { operation: 'a folder rename', root: '/home/user/.claude/skills', name: 'renamed-skill' },
    { operation: 'a move that preserves the slug', root: '/home/user/.agents/skills', name: 'published-skill' },
  ])('uses the refreshed path when ownership arrives after $operation', async ({ root, name }) => {
    const original = localSkill('/home/user/.claude/skills', 'published-skill');
    const updated = localSkill(root, name);
    const firstSync = Promise.withResolvers<Reply<'sync'>>();
    const registryWrite = Promise.withResolvers<Reply<'reconcileMineRegistry'>>();
    const ownership: SkillhubSyncResult = {
      name: original.name,
      exists: true,
      isMine: true,
      canManage: true,
      authorId: 'publisher',
      latestVersion: '1.0.0',
      visibility: 'PUBLIC',
      publishedAt: '2026-01-01T00:00:00Z',
      downloads: 0,
      latestPublishedFromDeviceId: null,
    };
    const reply = { success: true, results: [ownership] };
    const sync = vi.fn<SkillhubApi['sync']>().mockReturnValueOnce(firstSync.promise).mockResolvedValue(reply);
    const reconcileMineRegistry = vi.fn<SkillhubApi['reconcileMineRegistry']>().mockReturnValue(registryWrite.promise);
    Object.assign(window.electronAPI.skillhub, { sync, reconcileMineRegistry });
    scan
      .mockResolvedValueOnce({ success: true, skills: [original] })
      .mockResolvedValueOnce({ success: true, skills: [updated] });

    reset();
    setSkillhubDataOwner('publisher');
    await act(async () => bootstrapSkillhub());
    const { result, unmount } = renderHook(() => {
      useSkillhubStoreSync();
      return useSkillhub();
    });
    onTestFinished(() => {
      unmount();
      reset();
    });
    expect(sync).toHaveBeenCalledExactlyOnceWith({ skills: [{ slug: original.name }] });

    await act(async () => { await result.current.rescan(); });
    expect(result.current.skills).toEqual([updated]);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(reconcileMineRegistry).not.toHaveBeenCalled();

    await act(async () => firstSync.resolve(reply));
    expect(scan).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenCalledTimes(1);
    if (name !== original.name) {
      expect(reconcileMineRegistry).not.toHaveBeenCalled();
      const reappeared = localSkill('/home/user/.agents/skills', original.name);
      scan.mockResolvedValueOnce({ success: true, skills: [reappeared] });
      await act(async () => { await result.current.rescan(); });
      expect(result.current.skills).toEqual([reappeared]);
      expect(reconcileMineRegistry).not.toHaveBeenCalled();
      expect(scan).toHaveBeenCalledTimes(3);
      expect(sync).toHaveBeenCalledTimes(1);
    } else {
      expect(reconcileMineRegistry).toHaveBeenCalledExactlyOnceWith([{
        name,
        absolutePath: updated.absolutePath,
        version: '1.0.0',
        authorId: 'publisher',
      }]);

      const registryEntry: StoredInstall = {
        version: '1.0.0', authorId: 'publisher', origin: 'published', folderHash: '', installedAt: 1, updatedAt: 1,
      };
      scan.mockResolvedValueOnce({ success: true, skills: [{ ...updated, registryEntry }] });
      await act(async () => registryWrite.resolve({ success: true, added: 1, flipped: 0, failures: [] }));
      expect(result.current.skills[0]?.registryEntry).toEqual(registryEntry);
      expect(scan).toHaveBeenCalledTimes(3);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(reconcileMineRegistry).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['background', 'manual'] as const)('publishes partial results and clears their diagnostics after a healthy %s refresh', async (trigger) => {
    reset();
    const skill = { id: 'global', name: 'global' } as SkillhubSkill;
    const sources = [{ kind: 'skill', scope: 'project', path: '/denied',
      status: { state: 'error', message: 'not owned' } }];
    scan.mockResolvedValueOnce({ success: true, skills: [skill], sources });
    const { result } = renderHook(() => useSkillhub());
    const scanAgain = trigger === 'manual' ? result.current.rescan : refresh;
    await act(async () => { await scanAgain(); });
    expect(result.current).toMatchObject({ skills: [skill], sources, error: null });
    await act(async () => { await scanAgain(); });
    expect(result.current.sources).toEqual([]);
  });
});
