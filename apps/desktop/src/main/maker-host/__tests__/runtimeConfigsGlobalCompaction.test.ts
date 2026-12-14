import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { buildPiSettingsJsonContent } from '../../../../../../packages/maker-core/src/agents/pi/index.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-runtime-compaction-'));
let ownerId = 'test-owner';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tempRoot) },
}));

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
  },
}));

vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => TEST_XD_GATEWAY_BASE_URL };
});

vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => ownerId,
  ownerGeneration: () => 1,
  isOwnerBoundaryPending: () => false,
  hasCommittedOwner: () => Boolean(ownerId),
  ownerScopedPath: (...parts: string[]) => path.join(tempRoot, ownerId, ...parts),
}));

import { createAgentRuntimeConfigs, buildPiRuntimeConfig } from '../runtimeConfigsCore.js';
import { createClaudeModelResolvers, createCodexModelResolvers, createPiModelResolvers } from '../engineModelResolvers.js';
import {
  __testing,
  readGlobalModelCompactionPct,
  writeGlobalModelCompactionWithRefresh,
  writeModelCompactionWithRefresh,
} from '../model-context-limit-store.js';
import type { MemorySettings } from '../memory-settings-store.js';

const PREFS = path.join(tempRoot, ownerId, 'model-context-limit-prefs.json');
const REFRESH = async () => {};
const memorySettings: MemorySettings = { maker: false, claudeCode: false, codex: false, pi: false };

function buildConfigs() {
  const configs = createAgentRuntimeConfigs({
    readMemorySettings: () => memorySettings,
    userDataPath: () => tempRoot,
    ripgrepCandidates: () => [],
    codexBinaryPath: () => undefined,
  });
  return {
    claude: configs.buildClaudeRuntimeConfig(() => 'http://127.0.0.1:9'),
    pi: buildPiRuntimeConfig({
      readMemorySettings: () => memorySettings,
      ripgrepPath: path.join(tempRoot, 'rg'),
      userDataPath: tempRoot,
      endpoint: () => undefined,
      remoteEndpoint: () => 'https://remote.test',
    }),
  };
}

function engineCompactionResolvers() {
  const ports = { getCatalog: () => BUNDLED_CATALOG, resolveContextProviderId: () => 'openai' };
  return [
    createClaudeModelResolvers(ports).resolveModelCompactionPct,
    createCodexModelResolvers({
      ...ports, getCodexHome: () => '/nonexistent/codex-home', getCodexBinaryPath: () => '/nonexistent/codex',
    }).resolveModelCompactionPct,
    createPiModelResolvers(ports).resolveModelCompactionPct,
  ];
}

describe('runtime compaction wiring for the global percentage', () => {
  afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  beforeEach(() => {
    ownerId = 'test-owner';
    fs.mkdirSync(path.dirname(PREFS), { recursive: true });
    if (fs.existsSync(PREFS)) fs.unlinkSync(PREFS);
    __testing.invalidate();
  });

  it('feeds the global policy to the Claude and Pi runtime configs live, defaulting to 90', async () => {
    const { claude, pi } = buildConfigs();
    expect(claude.autoCompactThresholdPct).toBe(90);
    expect(pi.piAutoCompactThresholdPct).toBe(90);
    await writeGlobalModelCompactionWithRefresh(60, REFRESH, REFRESH);
    expect(claude.autoCompactThresholdPct).toBe(60);
    expect(pi.piAutoCompactThresholdPct).toBe(60);
    await writeGlobalModelCompactionWithRefresh(null, REFRESH, REFRESH);
    expect(claude.autoCompactThresholdPct).toBe(90);
    expect(pi.piAutoCompactThresholdPct).toBe(90);
    expect(readGlobalModelCompactionPct()).toBeNull();
  });

  it('keeps the Pi reserveTokens conversion while the wired global moves the compaction line', async () => {
    const { pi } = buildConfigs();
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, pi.piAutoCompactThresholdPct)).compaction.reserveTokens)
      .toBe(100_000);
    await writeGlobalModelCompactionWithRefresh(60, REFRESH, REFRESH);
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, pi.piAutoCompactThresholdPct)).compaction.reserveTokens)
      .toBe(400_000);
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, pi.piAutoCompactThresholdPct, [], 500_000)).compaction.reserveTokens)
      .toBe(700_000);
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, undefined)).compaction).toBeUndefined();
  });

  it('resolves the three engines as model override over global over default through their deps factories', async () => {
    const resolvers = engineCompactionResolvers();
    const values = () => resolvers.map((resolve) => resolve(null, 'gpt'));
    expect(values()).toEqual([90, 90, 90]);
    await writeGlobalModelCompactionWithRefresh(60, REFRESH, REFRESH);
    expect(values()).toEqual([60, 60, 60]);
    expect(resolvers[0]!(null, 'chatgpt/gpt')).toBe(60);
    await writeModelCompactionWithRefresh([{ providerId: 'openai', modelId: 'gpt' }], 80, REFRESH, REFRESH);
    expect(values()).toEqual([80, 80, 80]);
    await writeModelCompactionWithRefresh([{ providerId: 'openai', modelId: 'gpt' }], null, REFRESH, REFRESH);
    expect(values()).toEqual([60, 60, 60]);
    await writeGlobalModelCompactionWithRefresh(null, REFRESH, REFRESH);
    expect(values()).toEqual([90, 90, 90]);
  });
});
