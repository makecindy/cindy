import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { findPluginSceneRecommendations, readDirectPluginSceneSubmission, readPluginSceneSignals } from '../sceneRecommendations.js';
import { claimSceneRecommendations, hiddenSceneRecommendationIds, muteSceneRecommendation } from '../sceneRecommendationPrefs.js';
import sceneFixture from '../../../../../../packages/plugin-protocol/src/__tests__/fixtures/scene-wire.v3.json';

const userData = vi.hoisted(() => ({ root: '', owner: 'alice', generation: 1 }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ generation: userData.generation }),
  ownerScopedUserDataPath: (...parts: string[]) => join(userData.root, userData.owner, ...parts),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info() {}, warn() {} }),
}));

describe('task plugin recommendations', () => {
  // Unit. D7 only accepts a new manual input. A draft, retry or scheduled input
  // with the same attachment and URL must never reach market discovery.
  it('extracts only attachment names and exact web hostnames from fresh manual input', () => {
    const message = {
      text: '请看 [资料](https://Docs.Example.COM.:8443/private#fragment)，以及 https://资料.example/a。',
      files: [{ name: 'REPORT.TAR.GZ' }, { name: 'README' }],
    };
    expect(readPluginSceneSignals(message, false)).toBeNull();
    expect(readPluginSceneSignals({ ...message, autoResume: true }, true)).toBeNull();
    expect(readPluginSceneSignals({ ...message, originalSyntheticTrigger: 'continue' }, true)).toBeNull();
    expect(readPluginSceneSignals({ ...message, origin: { kind: 'scheduler' } }, true)).toBeNull();
    expect(readPluginSceneSignals({ text: 'report.pdf example.com http://localhost:3000/a http://127.0.0.1/a' }, true)).toBeNull();
    expect(readPluginSceneSignals(message, true)).toEqual({
      fileNames: ['REPORT.TAR.GZ'],
      hostnames: ['docs.example.com', new URL('https://资料.example').hostname],
    });
    const stored = { clientId: 'direct', content: JSON.stringify(message) };
    expect(readDirectPluginSceneSubmission({ persistUserMessage: stored })?.signals)
      .toEqual(readPluginSceneSignals(message, true));
    expect(readDirectPluginSceneSubmission({ persistUserMessage: { ...stored, automaticReplaySourceClientId: 'old' } })).toBeNull();
  });

  // Unit, shared scene-server data. The transfer order intentionally differs
  // from rank and only unhandled signals survive local installation suppression.
  it('matches the shared scene wire in rank order, including mixed handled input', async () => {
    const { ranking } = sceneFixture;
    const signals = readPluginSceneSignals({ text: ranking.localInput.urls.join(' '),
      files: ranking.localInput.fileNames.map(name => ({ name })) }, true);
    if (!signals) throw new Error('shared fixture provides scene inputs');
    const loadIndex = async () => ranking.pages.map(page => page.plugins).flat().map(row => ({
      ...row, extensions: row.fileExtensions ?? [], hostnames: row.linkHosts ?? [],
    }));
    const ids = async (installed: Parameters<typeof findPluginSceneRecommendations>[1]) =>
      (await findPluginSceneRecommendations(signals, installed, new Set(), loadIndex)).map(item => item.pluginId);
    expect(await ids([])).toEqual(ranking.expected);
    expect(await ids([{ pluginId: null, enabled: true, extensions: ['.gz'], hostnames: [] }]))
      .toEqual(ranking.expectedWithFileHandledByEnabledInstall);
  });

  const plugin = (pluginId: string, extension: string, hostnames: string[] = [], official = false, heatRank: number | null = null) => ({
    pluginId, name: pluginId, releaseId: `${pluginId}-release`, extensions: [extension], hostnames, official, heatRank,
  });

  // Unit. Existing approved file openers can suppress the request. Disabled
  // installations still cannot be offered as a first install.
  it('queries without task data only for uncovered inputs and ranks matching rows locally', async () => {
    const loadIndex = vi.fn(async () => [
      plugin('opened', '.docx'), plugin('disabled', '.tar.gz'),
      plugin('suffix-only', '.pdf', ['example.com']),
      plugin('seen', '.tar.gz'), plugin('muted', '.tar.gz'),
      plugin('z-tied', '.tar.gz', [], false, 2), plugin('second', '.pdf', ['docs.example.com'], false, 1),
      plugin('third', '.tar.gz', [], false, 2), plugin('first', '.tar.gz', [], true, 3),
    ]);
    const doc = { fileNames: ['report.docx'], hostnames: [] };
    const installed = [
      { pluginId: 'opened', enabled: true, extensions: ['.docx'], hostnames: [] },
      { pluginId: 'disabled', enabled: false, extensions: ['.tar.gz'], hostnames: [] },
    ];
    const hiddenIds = new Set(['seen', 'muted']);
    await expect(findPluginSceneRecommendations(doc, installed, hiddenIds, loadIndex)).resolves.toEqual([]);
    expect(loadIndex).not.toHaveBeenCalled();
    const mixed = { fileNames: ['report.docx', 'archive.TAR.GZ'], hostnames: ['docs.example.com'] };
    await expect(findPluginSceneRecommendations(mixed, installed, hiddenIds, loadIndex)).resolves.toEqual([
      { pluginId: 'first', name: 'first', releaseId: 'first-release' },
      { pluginId: 'second', name: 'second', releaseId: 'second-release' },
      { pluginId: 'third', name: 'third', releaseId: 'third-release' },
    ]);
    expect(loadIndex.mock.calls).toEqual([[]]);
  });

  // Unit, with the real preferences boundary. One task consumes a candidate
  // once, muting is account-local, and a stale operation cannot write to a new owner.
  it('remembers seen candidates per task and muted plugins per local owner', async () => {
    userData.root = await mkdtemp(join(tmpdir(), 'cindy-scene-recommendations-'));
    const items = [{ pluginId: 'tool', releaseId: 'one', name: 'Tool' }];
    const current = () => {
      if (userData.owner !== 'alice') throw new Error('owner changed');
    };
    try {
      expect(await claimSceneRecommendations('a', items, current)).toEqual(items);
      expect(await claimSceneRecommendations('a', items, current)).toEqual([]);
      expect(hiddenSceneRecommendationIds('a')).toEqual(new Set(['tool']));
      expect(hiddenSceneRecommendationIds('b')).toEqual(new Set());
      await muteSceneRecommendation('tool', current);
      expect(await claimSceneRecommendations('b', items, current)).toEqual([]);
      userData.owner = 'bob';
      userData.generation += 1;
      await expect(muteSceneRecommendation('tool', current)).rejects.toThrow('owner changed');
      expect(hiddenSceneRecommendationIds('a')).toEqual(new Set());
      userData.owner = 'alice';
      userData.generation += 1;
      expect(hiddenSceneRecommendationIds('b')).toEqual(new Set(['tool']));
    } finally {
      await rm(userData.root, { recursive: true, force: true });
    }
  });
});
