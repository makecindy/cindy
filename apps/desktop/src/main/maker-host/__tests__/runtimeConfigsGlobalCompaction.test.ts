/*
 * 测试价值
 * - 生产入口与可观察结果：#12517 的运行时接线 —— desktop 与 Node Host 共用的
 *   runtimeConfigsCore（Claude `autoCompactThresholdPct` / Pi `piAutoCompactThresholdPct`
 *   getter）和三个引擎运行期真正注入的 deps 解析工厂（engineModelResolvers 的
 *   Claude/Codex/Pi resolveModelCompactionPct），以及 Pi settings.json 的原生
 *   reserveTokens 换算。全局比例写入后,同一份 config 对象无需重建即可读到新值。
 * - 规则依据：issue #12517 —— 全局比例是所有未单独设置模型的默认值；解析序为
 *   模型覆盖 > 全局 > 内置 90;Pi 落到原生 `compaction.reserveTokens`,Codex /
 *   Claude Code 走同一份解析,不改协议。
 * - 最小失败输入：全局 60 时 getter/解析器仍回 90(漏接);模型覆盖 80 被全局 60
 *   吞掉(优先级倒挂);Pi reserveTokens 不随全局变化或换算公式被改。
 * - tier：unit（只构造 runtime config 与解析器、经真实 owner 偏好文件读写,不起子进程）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
// The exact conversion Pi's settings.json writer uses (agents/pi/index.ts) — imported
// directly so a changed formula fails here, not only in maker-core's own suite.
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

// runtime-configs reads the model-access endpoint; the fixture isolates credential IO.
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

/** The same per-engine deps factories the desktop and the Node Host inject at runtime. */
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
    // 恢复继承(全局清空)后,同一份 config 对象回到内置 90,不需要重建。
    await writeGlobalModelCompactionWithRefresh(null, REFRESH, REFRESH);
    expect(claude.autoCompactThresholdPct).toBe(90);
    expect(pi.piAutoCompactThresholdPct).toBe(90);
    expect(readGlobalModelCompactionPct()).toBeNull();
  });

  it('keeps the Pi reserveTokens conversion while the wired global moves the compaction line', async () => {
    const { pi } = buildConfigs();
    // 内置 90:1M 窗口保留 10% —— 换算公式未被本次接线改动。
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, pi.piAutoCompactThresholdPct)).compaction.reserveTokens)
      .toBe(100_000);
    await writeGlobalModelCompactionWithRefresh(60, REFRESH, REFRESH);
    // 全局 60:同一个 getter 值经同一公式提前压缩线(保留 40%)。
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, pi.piAutoCompactThresholdPct)).compaction.reserveTokens)
      .toBe(400_000);
    // 任务级预算小于窗口时,保留量仍从预算推(1M - 500K×60%),与窗口无关。
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, pi.piAutoCompactThresholdPct, [], 500_000)).compaction.reserveTokens)
      .toBe(700_000);
    // 没有 host 比例时保持 Pi 原生默认:不写 compaction 键(分支不得被误触发)。
    expect(JSON.parse(buildPiSettingsJsonContent(1_000_000, undefined)).compaction).toBeUndefined();
  });

  it('resolves the three engines as model override over global over default through their deps factories', async () => {
    const resolvers = engineCompactionResolvers();
    const values = () => resolvers.map((resolve) => resolve(null, 'gpt'));
    expect(values()).toEqual([90, 90, 90]);
    await writeGlobalModelCompactionWithRefresh(60, REFRESH, REFRESH);
    expect(values()).toEqual([60, 60, 60]);
    // Claude Code 在同一连接下用带前缀的 wire id,解析后落在同一个规范键上。
    expect(resolvers[0]!(null, 'chatgpt/gpt')).toBe(60);
    // 模型覆盖压过全局;恢复继承后回到全局,再清全局回到内置 90。
    await writeModelCompactionWithRefresh([{ providerId: 'openai', modelId: 'gpt' }], 80, REFRESH, REFRESH);
    expect(values()).toEqual([80, 80, 80]);
    await writeModelCompactionWithRefresh([{ providerId: 'openai', modelId: 'gpt' }], null, REFRESH, REFRESH);
    expect(values()).toEqual([60, 60, 60]);
    await writeGlobalModelCompactionWithRefresh(null, REFRESH, REFRESH);
    expect(values()).toEqual([90, 90, 90]);
  });
});
