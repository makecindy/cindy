import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../../../shared/ghost';
import {
  __resetGithubReleaseUpdatesForTest,
  GITHUB_RELEASE_CHECK_TTL_MS,
  checkGithubRelease,
  ensureGithubReleaseChecks,
  githubReleaseTarget,
  githubReleaseUpdatesFor,
  runGithubReleaseUpdate,
  type GithubReleaseTarget,
} from '../lib/githubReleaseUpdates';

function ghost(id: string, version = '0.1.0'): InstalledGhost {
  return {
    enabled: true,
    dir: `/plugins/_ns/local/${id}`,
    namespace: 'local',
    namespaceState: 'confirmed',
    manifest: { id, name: id, version, githubRelease: `example/${id}`, settingsHtml: 'settings.html' },
  } as InstalledGhost;
}

const available = (version: string, assetId: number) => ({
  status: 'available',
  release: { version, assetId, sha256: 'a'.repeat(64), size: 1, prerelease: false },
});

const githubRelease = vi.fn();

function targets(ghosts: InstalledGhost[]): GithubReleaseTarget[] {
  return ghosts.map((item) => githubReleaseTarget(item)!);
}

beforeEach(() => {
  __resetGithubReleaseUpdatesForTest();
  dataOwnerTesting.reset();
  setDataOwnerGeneration('owner-a');
  githubRelease.mockReset();
  vi.stubGlobal('window', { electronAPI: { ghosts: { githubRelease } } });
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('GitHub Release update checks for the Plugin page', () => {
  it('reads each plugin one at a time and reuses the answer until the TTL passes', async () => {
    const ghosts = [ghost('zcode'), ghost('dsh')];
    let finishFirst!: (value: unknown) => void;
    githubRelease
      .mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ status: 'current', release: available('0.1.0', 3).release });

    ensureGithubReleaseChecks(targets(ghosts));
    ensureGithubReleaseChecks(targets(ghosts));
    expect(githubRelease).toHaveBeenCalledTimes(1);

    finishFirst(available('0.1.1', 7));
    await vi.waitFor(() => expect(githubRelease).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(githubReleaseUpdatesFor(ghosts)).toEqual([
        { instanceId: targets(ghosts)[0]!.instanceId, ghostId: 'zcode', fromVersion: '0.1.0', version: '0.1.1', assetId: 7 },
      ]));

    ensureGithubReleaseChecks(targets(ghosts));
    expect(githubRelease).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + GITHUB_RELEASE_CHECK_TTL_MS);
    githubRelease.mockResolvedValue({ status: 'current', release: available('0.1.1', 7).release });
    ensureGithubReleaseChecks(targets(ghosts));
    await vi.waitFor(() => expect(githubRelease).toHaveBeenCalledTimes(4));
  });

  it('stops queued checks when the page is no longer visible and resumes on return', async () => {
    const ghosts = [ghost('zcode'), ghost('dsh')];
    let visible = true;
    let finishFirst!: (value: unknown) => void;
    githubRelease
      .mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce(available('0.1.1', 8));

    ensureGithubReleaseChecks(targets(ghosts), () => visible);
    visible = false;
    finishFirst(available('0.1.1', 7));
    await vi.waitFor(() => expect(githubReleaseUpdatesFor(ghosts)).toHaveLength(1));
    expect(githubRelease).toHaveBeenCalledTimes(1);

    visible = true;
    ensureGithubReleaseChecks(targets(ghosts), () => visible);
    await vi.waitFor(() => expect(githubReleaseUpdatesFor(ghosts)).toHaveLength(2));
    expect(githubRelease).toHaveBeenCalledTimes(2);
  });

  it('keeps the update offer available for retry after a failed install', async () => {
    const ghosts = [ghost('zcode')];
    const [target] = targets(ghosts);
    githubRelease.mockResolvedValueOnce(available('0.1.1', 7)).mockResolvedValueOnce({ status: 'unavailable' });
    await checkGithubRelease(target!);

    await expect(runGithubReleaseUpdate({ target: target!, assetId: 7, progressKey: 'zcode' }))
      .resolves.toEqual({ status: 'unavailable' });
    expect(githubReleaseUpdatesFor(ghosts)).toMatchObject([{ version: '0.1.1', assetId: 7 }]);
  });

  it('discards an in-flight update reply when the account changes', async () => {
    const [target] = targets([ghost('zcode')]);
    let finishUpdate!: (value: unknown) => void;
    githubRelease.mockReturnValueOnce(new Promise((resolve) => { finishUpdate = resolve; }));

    const update = runGithubReleaseUpdate({ target: target!, assetId: 7, progressKey: 'zcode' });
    setDataOwnerGeneration('owner-b');
    finishUpdate(available('0.1.2', 8));

    await expect(update).resolves.toEqual({ status: 'unavailable' });
    expect(githubRelease).toHaveBeenCalledTimes(1);
  });

  it('asks again after "sign in to GitHub" and never shows another account\'s answer', async () => {
    const ghosts = [ghost('zcode')];
    githubRelease.mockResolvedValueOnce({ status: 'sign-in' }).mockResolvedValueOnce(available('0.1.1', 7));

    ensureGithubReleaseChecks(targets(ghosts));
    expect(githubRelease).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(githubReleaseUpdatesFor(ghosts)).toEqual([]);

    ensureGithubReleaseChecks(targets(ghosts));
    await vi.waitFor(() => expect(githubReleaseUpdatesFor(ghosts)).toHaveLength(1));

    setDataOwnerGeneration('owner-b');
    expect(githubReleaseUpdatesFor(ghosts)).toEqual([]);
  });
});
