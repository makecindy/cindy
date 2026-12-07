import { testModelChoiceStore } from '../../maker-ipc/__tests__/helpers/modelChoiceStore';
/**
 * 测试价值
 * - 生产入口与可观察结果：computeModelGroupSwitchOffer(model-groups:switch-offer 的实现)——撞配额横幅里提议换到谁，
 *   或不提议；以及 sessionBindings 落盘后读回的记录。
 * - 规则依据：docs/product-rules/model-groups.md §6.1；docs/dev-rules/credentials-and-local-storage.md「模型组任务记录」
 *   (按账号存放、有上限、损坏不阻断)。
 * - 现有覆盖缺口：pick.test.ts 只覆盖新任务选谁，不覆盖「排除正在用的账号后还剩谁」与哪些任务不该提议。
 * - 最小失败输入：同一供应商连接的另一个模型(同一份配额)被提议；配额已用完、停用或不可选的被提议；
 *   用户已自己换过模型仍提议；目标 / 定时 / 远程 / 共享任务被提议；另一台电脑上的来源被提议(会把运行中的任务挪走)；
 *   记录文件不是 JSON；旧版经模式留下的记录；第 2001 条记录。
 * - tier：unit，注入依赖的纯函数；记录用临时目录里的真实文件，账号目录经 mock 指过去。
 * - 实测耗时：单独运行约 1 秒（pnpm exec vitest run src/main/model-groups/__tests__/switchOffer.test.ts）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupTraceQuota,
} from '../../../shared/modelGroups.js';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver, modelGroupQuotaKey } from '../resolver.js';
import { effectiveModelGroupsConfig } from '../sourceRoutes.js';
import { computeModelGroupSwitchOffer, isModelGroupRecoverySource, type ModelGroupSwitchOfferSessionRow } from '../switchOffer.js';

const paths = vi.hoisted(() => ({ file: '', owner: 'owner-1' as string | null }));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => paths.owner,
  ownerScopedPath: () => paths.file,
}));

import {
  bindModelGroupSession,
  markModelGroupSessionTaskEffort,
  clearModelGroupSessionState,
  isModelGroupSessionDetached,
  isModelGroupSessionDetachedForDispatch,
  MODEL_GROUP_SESSION_BINDINGS_MAX,
  modelGroupBindingMatchesTarget,
  projectModelGroupSessionBinding,
  readModelGroupSessionBinding,
  readActiveModelGroupBindingForDispatch,
  readModelGroupBindingForDispatch,
  readModelGroupRoutedAccount,
  subscribeModelGroupSessionBindings,
  unbindModelGroupSession,
} from '../sessionBindings.js';
import { createModelGroupHandlers } from '../handlersCore.js';
import * as modelGroupStore from '../store.js';
import { runDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts, type RunModelGroupBeforeSendSessionRow } from '../applyTurnRouting.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  projectPendingModelGroupTarget,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../../maker-ipc/sessionAgentSwitchHandler.js';

import {
  clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot,
  recordSessionRuntimeRouteChange,
} from '../../maker-ipc/sessionRuntimeControl.js';

const NOW = Date.UTC(2026, 10, 11, 4);
const HOUR = 3_600_000;
const used = (usedPercent: number): ModelGroupTraceQuota[] =>
  [{ usedPercent, resetAtMs: NOW + 20 * HOUR, windowMs: 7 * 24 * HOUR }];

/** 0 正在用；1 同一个连接的另一个模型；2 另一个引擎的订阅；3 同引擎另一个账号。 */
const CANDIDATES: ModelGroupCandidate[] = [
  { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
  { agentKind: 'codex', providerId: 'acct-a', model: 'gpt-mini' },
  { agentKind: 'cc', providerId: 'anthropic', model: 'opus' },
  { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
];
const route = (strategy: ModelGroupRoute['strategy'], off: number[] = []): ModelGroupRoute => ({
  id: 'r1', name: '主力编程', strategy,
  candidates: CANDIDATES.map((candidate, index) => (off.includes(index) ? { ...candidate, off: true } : candidate)),
});
const fact = (sourceName: string, windows: ModelGroupTraceQuota[] | null, available = true): ModelGroupCandidateFacts =>
  ({ available, modelName: 'M', sourceName, windows });
/** 正在用的 0 撞了上限；1 同一个连接、额度窗口没读到(按选法本会排在前面)；2、3 都还有配额。 */
const FACTS = [fact('A', used(100)), fact('A', null), fact('Claude', used(10)), fact('B', used(30))];

const ROW: ModelGroupSwitchOfferSessionRow = {
  source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
  remoteHostId: null, agentDeviceId: null, orcaRole: null,
};
const CURRENT = modelGroupCandidateKey({ agentKind: 'codex', providerId: 'acct-a', model: 'gpt' });

function deps(overrides: {
  config?: ModelGroupsConfig;
  facts?: ModelGroupCandidateFacts[];
  row?: Partial<ModelGroupSwitchOfferSessionRow>;
  pickedKey?: string | null;
  shared?: boolean;
  goal?: boolean;
} = {}) {
  const pickedKey = overrides.pickedKey === undefined ? CURRENT : overrides.pickedKey;
  return {
    readBinding: vi.fn(() => (pickedKey ? { selection: { type: 'route' as const, id: 'r1' }, pickedKey, at: 1 } : null)),
    readSession: vi.fn(async () => ({ ...ROW, ...overrides.row })),
    isShared: () => overrides.shared === true,
    hasGoal: async () => overrides.goal === true,
    config: () => overrides.config ?? { routes: [route('order')] },
    candidateFacts: vi.fn(async (_route: ModelGroupRoute) => overrides.facts ?? FACTS),
    now: () => NOW,
  };
}

describe('computeModelGroupSwitchOffer', () => {
  // §4.5 / #12440, unit: a mode can be switched off after dispatch; the automatic
  // candidate lookup must decline while a manual banner can still offer the same source.
  it('honors a disabled group during recovery and keeps the manual switch offer', async () => {
    const d = deps({ config: { routes: [{ ...route('order'), autoSwitch: false }] } });
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
    })).toBeNull();
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'anthropic' });
  });

  // §6.1, unit (2026-11-29 user report "clicking the offer does nothing"): the banner click now applies through the
  // automatic takeover's switch. That lookup must land on the very source the banner named, even when the route's
  // auto-switch is off, instead of the automatic same-engine-first ladder (acct-b) or nothing at all.
  it('applies the clicked banner offer through recovery with the manual order, even with auto-switch off', async () => {
    for (const autoSwitch of [undefined, false] as const) {
      const d = deps({ config: { routes: [{ ...route('order'), ...(autoSwitch === false ? { autoSwitch } : {}) }] } });
      const banner = await computeModelGroupSwitchOffer(d, 's1');
      const clicked = await computeModelGroupSwitchOffer(d, 's1', {
        current: CANDIDATES[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(), manual: true,
      });
      expect(banner).toMatchObject({ agentKind: 'cc', providerId: 'anthropic', model: 'opus' });
      expect(clicked).toMatchObject({ agentKind: banner!.agentKind, providerId: banner!.providerId, model: banner!.model });
    }
    // The automatic takeover keeps its same-engine-first order.
    expect(await computeModelGroupSwitchOffer(deps(), 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
    })).toMatchObject({ providerId: 'acct-b' });
  });

  // §4.2 / §6.1, unit (2026-11-29 user report): the provider group refused its whole pool for this model
  // (REMOTE_AGENT_GROUP_USAGE_LIMIT). The banner offered the same provider on another own computer, which the group took
  // back and refused again, so the click did nothing. Same provider on own computers is skipped; a share is another quota.
  it('skips the same provider on other own computers after the provider group refused the whole pool', async () => {
    const groupRoute: ModelGroupRoute = {
      id: 'r1', name: '主力编程', strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'fable', accountId: 'sub3' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'fable', agentDeviceId: 'share:friend' },
        { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
      ],
    };
    const facts = [fact('Claude', null), fact('Claude · sub3', used(10)), fact('Friend', used(10)), fact('B', used(10))];
    const d = deps({
      config: { routes: [groupRoute] }, facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'mini' },
      pickedKey: modelGroupCandidateKey(groupRoute.candidates[0]),
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ model: 'fable', accountId: 'sub3' });
    expect(await computeModelGroupSwitchOffer(d, 's1', undefined, { providerGroupExhausted: true }))
      .toMatchObject({ providerId: 'anthropic', agentDeviceId: 'share:friend' });
    // The automatic takeover gets the same fact from the coordinator's verified group quota error.
    const auto = await computeModelGroupSwitchOffer(d, 's1', {
      current: groupRoute.candidates[0], visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
      providerGroupExhausted: true,
    });
    expect(auto?.agentDeviceId).toBe('share:friend');
    expect(auto?.accountId).toBeUndefined();
  });

  // Production entry: computeModelGroupSwitchOffer with locationUnavailable=true.
  // Gap: when a remote computer is offline, skipping only one provider still tried other providers on the same dead device. Tier: unit.
  it('skips every candidate on an offline remote location in one hop without affecting local locations', async () => {
    const multiLocationRoute: ModelGroupRoute = {
      id: 'r1', name: '多机路由', strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'offline-mini' },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt', agentDeviceId: 'offline-mini' },
        { agentKind: 'cc', providerId: 'anthropic', model: 'opus' },
      ],
    };
    const facts = [fact('Mini Claude', used(10)), fact('Mini Codex', used(10)), fact('Local Claude', used(10))];
    const d = deps({
      config: { routes: [multiLocationRoute] }, facts,
      row: { agentKind: 'cc', providerId: 'anthropic', model: 'opus', agentDeviceId: 'offline-mini' },
      pickedKey: modelGroupCandidateKey(multiLocationRoute.candidates[0]),
    });
    const recorded: string[] = [];
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: multiLocationRoute.candidates[0],
      visited: new Set(),
      accountUnavailable: true,
      locationUnavailable: true,
      recordUnavailable: (c) => recorded.push(`${c.agentDeviceId ?? 'local'}:${c.providerId}:${c.model}`),
    });
    expect(offer).toMatchObject({ providerId: 'anthropic', model: 'opus' });
    expect(offer?.agentDeviceId).toBeUndefined();
    expect(recorded).toContain('offline-mini:openai:gpt');

    // Local tasks have no remote location; locationUnavailable must never exclude other local providers.
    const localOffer = await computeModelGroupSwitchOffer(deps(), 's1', {
      current: CANDIDATES[0],
      visited: new Set(),
      accountUnavailable: true,
      locationUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(localOffer).toMatchObject({ providerId: 'acct-b' });
  });

  it.each(['high', undefined])('keeps the route effort only when the fallback supports it: %s', async effort => {
    const d = deps({
      config: { routes: [{ ...route('order'), effort: 'high' }] },
      facts: FACTS.map(fact => ({ ...fact, effort })),
    });
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: false, recordUnavailable: vi.fn(),
    });
    expect(offer?.providerId).toBe('acct-a');
    expect(offer?.effort).toBe(effort);
  });

  it('replays an image turn on the next vision candidate when the route has an image exception', async () => {
    const d = deps({
      config: { routes: [{ ...route('order'), exceptions: [{ when: { type: 'image' }, use: 'vision' }] }] },
      facts: FACTS.map((fact, index) => ({ ...fact, acceptsImage: index === 0 || index === 3 })),
    });
    const offer = await computeModelGroupSwitchOffer(d, 's1', {
      current: CANDIDATES[0], visited: new Set(), accountUnavailable: false, hasImages: true, recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'acct-b', model: 'gpt' });
  });

  // Unit: after the initially bound account fails, a second failure must advance
  // past both visited routes, even when the session row still holds the baseline.
  it('advances an automatic recovery past both failed candidates', async () => {
    const visited = new Set<string>();
    const recover = (index: number, accountUnavailable: boolean) => computeModelGroupSwitchOffer(deps(), 's1', {
      current: CANDIDATES[index], accountUnavailable, visited,
      recordUnavailable: candidate => visited.add(modelGroupCandidateKey(candidate)),
    });
    // The activity line names the source it moved away from (model-groups.md §4.6).
    // Same engine first (model-groups.md §4.2): the other Codex account, then Claude once no Codex source is left.
    expect(await recover(0, true)).toMatchObject({ providerId: 'acct-b', crossEngine: false, fromLabel: 'M · A' });
    expect(await recover(3, false)).toMatchObject({ providerId: 'anthropic', crossEngine: true, fromLabel: 'M · B' });
    expect(await recover(2, false)).toBeNull();
    visited.clear();
    // Crosses engines only when no source on the same engine is usable.
    const crossDeps = deps({ facts: [FACTS[0], FACTS[1], FACTS[2], fact('B', used(100))] });
    expect(await computeModelGroupSwitchOffer(crossDeps, 's1', {
      current: CANDIDATES[0], accountUnavailable: true, visited: new Set(), recordUnavailable: vi.fn(),
    })).toMatchObject({ providerId: 'anthropic', crossEngine: true });
    expect(await recover(0, false)).toMatchObject({ providerId: 'acct-a', model: 'gpt-mini' });
  });

  it.each([
    // The banner offer follows the route's own order (§6.1); only automatic takeover prefers the same engine.
    ['skips the same account and offers the next source, across engines', {}, { providerId: 'anthropic', agentKind: 'cc', crossEngine: true, sourceName: 'Claude' }],
    ['skips a source whose quota is used up', { facts: [FACTS[0], FACTS[1], fact('Claude', used(100)), FACTS[3]] }, { providerId: 'acct-b', crossEngine: false }],
    ['skips a source the route has turned off', { config: { routes: [route('order', [2])] } }, { providerId: 'acct-b' }],
    ['skips a source that cannot be picked now', { facts: [FACTS[0], FACTS[1], fact('Claude', null, false), FACTS[3]] }, { providerId: 'acct-b' }],
    ['rotate counts on from the source in use', {
      config: { routes: [route('rotate')] }, row: { providerId: 'anthropic', agentKind: 'cc', model: 'opus' },
      pickedKey: modelGroupCandidateKey({ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }),
      facts: [fact('A', used(10)), fact('A', used(10)), fact('Claude', used(100)), fact('B', used(10))],
    }, { providerId: 'acct-b', crossEngine: true }],
  ] as const)('%s', async (_name, input, expected) => {
    const offer = await computeModelGroupSwitchOffer(deps(input as Parameters<typeof deps>[0]), 's1');
    expect(offer).toMatchObject({ groupName: '主力编程', selection: { type: 'route', id: 'r1' }, ...expected });
  });

  it('prefers the same location first, then falls back to sources on another computer or share', async () => {
    // 1 在另一台电脑上、还有配额；2 在本机也有配额：优先同位置 2，避免无谓跨机。
    const remote: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-c', model: 'gpt', agentDeviceId: 'dev-2' };
    const candidates = [CANDIDATES[0], remote, CANDIDATES[3]];
    const d = deps({ config: { routes: [{ ...route('order'), candidates }] }, facts: [FACTS[0], fact('C', used(10)), FACTS[3]] });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'acct-b', crossEngine: false });
    // 同位置已无可用来源时，跨位置交接到另一台电脑或分享来源(2026-11-27 全面接替)。
    const onlyRemote = deps({ config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], remote] }] }, facts: [FACTS[0], fact('C', used(10))] });
    expect(await computeModelGroupSwitchOffer(onlyRemote, 's1')).toMatchObject({
      providerId: 'acct-c',
      agentDeviceId: 'dev-2',
      crossLocation: true,
    });
  });

  it('uses the configured recovery route for a local Worker after account exhaustion', async () => {
    const d = deps({ row: { orcaRole: 'worker' } });
    expect(await computeModelGroupSwitchOffer(d, 's1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: vi.fn(),
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toMatchObject({ providerId: 'acct-b' });
  });

  it('gives the same answer when asked again (no rotate cursor or decision is advanced)', async () => {
    const d = deps({ config: { routes: [route('rotate')] } });
    const first = await computeModelGroupSwitchOffer(d, 's1');
    expect(await computeModelGroupSwitchOffer(d, 's1')).toEqual(first);
    expect(first).toMatchObject({ providerId: 'anthropic' });
  });

  it.each([
    ['every other source is used up or the same account', { facts: [FACTS[0], FACTS[1], fact('Claude', used(100)), fact('B', used(100))] }],
    ['the route was deleted', { config: { routes: [] } }],
    ['a locked review task', { row: { source: 'review' } }],
  ] as const)('offers nothing for %s', async (_name, input) => {
    const d = deps(input as Parameters<typeof deps>[0]);
    expect(await computeModelGroupSwitchOffer(d, 's1')).toBeNull();
  });

  // 2026-11-27 用户裁决：智能路由在任务中间与所有任务形态统一接替(含目标、共享任务、IM、伙伴、协同、远程 Agent、SSH)。
  it.each([
    ['a goal task', { goal: true }],
    ['a shared task', { shared: true }],
    ['an IM task', { row: { source: 'feishu' } }],
    ['a companion', { row: { source: 'bot' } }],
    ['a collaboration lead', { row: { orcaRole: 'lead' } }],
    ['an automation task', { row: { source: 'scheduler' } }],
  ] as const)('offers recovery for %s', async (_name, input) => {
    const d = deps(input as Parameters<typeof deps>[0]);
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'anthropic' });
    expect(isModelGroupRecoverySource('scheduler')).toBe(true);
    expect(isModelGroupRecoverySource('bot')).toBe(true);
    expect(isModelGroupRecoverySource('review')).toBe(false);
  });

  it('keeps SSH tasks on local/SSH-compatible sources and blocks cross-device candidates', async () => {
    const remote: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-c', model: 'gpt', agentDeviceId: 'dev-2' };
    const d = deps({
      row: { remoteHostId: 'host-1' },
      config: { routes: [{ ...route('order'), candidates: [CANDIDATES[0], remote, CANDIDATES[3]] }] },
      facts: [FACTS[0], fact('C', used(10)), FACTS[3]],
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({ providerId: 'acct-b' });
    expect(d.candidateFacts).toHaveBeenCalledWith(
      expect.objectContaining({ candidates: expect.arrayContaining([expect.objectContaining({ agentDeviceId: 'dev-2', off: true })]) }),
      undefined,
      { sshHostId: 'host-1' },
    );
  });

  it('recovers a task currently running on another computer back to a healthy local or remote source', async () => {
    const remoteCurrent: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-a', model: 'gpt', agentDeviceId: 'dev-2' };
    const localBackup: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' };
    const d = deps({
      row: { agentDeviceId: 'dev-2' },
      pickedKey: modelGroupCandidateKey(remoteCurrent),
      config: { routes: [{ ...route('order'), candidates: [remoteCurrent, localBackup] }] },
      facts: [fact('A · dev-2', used(100)), fact('B', used(10))],
    });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toMatchObject({
      providerId: 'acct-b',
      crossLocation: true,
    });
  });

  it('offers nothing without a record and does not read the task', async () => {
    const d = deps({ pickedKey: null });
    expect(await computeModelGroupSwitchOffer(d, 's1')).toBeNull();
    expect(d.readSession).not.toHaveBeenCalled();
  });

  it('offers nothing while the task is on another model, and offers again once it is on the recorded one', async () => {
    // 跨引擎的换模型只登记了「下一条消息再换」时，任务行还是旧模型；记录不能因此丢掉。
    const elsewhere = deps({ row: { providerId: 'acct-b' } });
    expect(await computeModelGroupSwitchOffer(elsewhere, 's1')).toBeNull();
    expect(elsewhere.candidateFacts).not.toHaveBeenCalled();
    expect(await computeModelGroupSwitchOffer(deps(), 's1')).not.toBeNull();
  });

  // 生产入口与可观察结果：computeModelGroupSwitchOffer 在插件引擎候选间判断同引擎 vs 跨引擎切换。
  // 规则依据：2026-11-27 模型组支持 acp 插件引擎候选；同一插件引擎换模型为同引擎(crossEngine=false)，
  // 不同插件引擎(providerId 不同)或插件↔内置为跨引擎(crossEngine=true)。
  // 覆盖缺口：此前 isModelGroupAgentKind 拒绝 'acp'，且 isSameEngine 只比较 agentKind 未区分不同插件 providerId。
  // 最小失败输入与 tier：unit，两个不同 acp-plugin providerId 的候选在自动接替与横幅提议中互相切换。
  it('treats distinct plugin engines as cross-engine and same plugin engine models as same-engine', async () => {
    const dshA: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-v4' };
    const dshB: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-r1' };
    const agy: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' };
    const acpRoute: ModelGroupRoute = {
      id: 'r1',
      name: '插件主力',
      strategy: 'order',
      candidates: [dshA, agy, dshB],
    };
    const acpDeps = deps({
      config: { routes: [acpRoute] },
      row: { agentKind: 'acp', providerId: dshA.providerId, model: dshA.model },
      pickedKey: modelGroupCandidateKey(dshA),
      facts: [fact('DSH', used(100)), fact('AGY', used(20)), fact('DSH', used(20))],
    });
    // Manual banner skips same account (dshA & dshB share providerId) and offers agy as crossEngine=true.
    const bannerOffer = await computeModelGroupSwitchOffer(acpDeps, 's1');
    expect(bannerOffer).toMatchObject({
      agentKind: 'acp',
      providerId: agy.providerId,
      model: agy.model,
      crossEngine: true,
    });
    // Non-account-wide recovery prefers same plugin engine (dshB, crossEngine=false) before crossing to agy.
    const sameEngineRecovery = await computeModelGroupSwitchOffer(acpDeps, 's1', {
      current: dshA,
      visited: new Set(),
      accountUnavailable: false,
      recordUnavailable: vi.fn(),
    });
    expect(sameEngineRecovery).toMatchObject({
      agentKind: 'acp',
      providerId: dshB.providerId,
      model: dshB.model,
      crossEngine: false,
    });
  });
});

function bindPendingRoute(
  registry: ReturnType<typeof createPendingAgentSwitchRegistry>,
  sessionId: string,
  route: { agentKind: 'codex'; providerId: string; model: string; agentDeviceId?: string },
) {
  const handlers = createModelGroupHandlers({
    isDeviceLink: () => false,
    deviceLinkOrigin: () => undefined,
    markPendingModelGroupPick: registry.markModelGroupPick,
  } as Parameters<typeof createModelGroupHandlers>[0]);
  handlers.bindSession({ sessionId, selection: { type: 'route', id: 'r1' }, route }, () => {});
}

describe('model group session bindings', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-group-bindings-'));
    paths.file = path.join(dir, 'model-group-session-bindings.json');
    paths.owner = 'owner-1';
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('publishes a binding change when unbinding only cancels a deferred route on an already detached task', async () => {
    const sessionId = 'detached-task';
    expect(unbindModelGroupSession(sessionId)).toBe(false);
    const cancelDeferredRouteChoice = vi.fn(async (_sessionId: string) => false).mockResolvedValueOnce(true);
    const handlers = createModelGroupHandlers({
      runtime: () => { throw new Error('Unbind does not use the route runtime'); },
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => null,
      routeNotePorts: {} as never,
      cancelDeferredRouteChoice,
    });
    const changed = vi.fn();
    const unsubscribe = subscribeModelGroupSessionBindings(changed);
    try {
      await expect(handlers.unbindSession({ sessionId })).resolves.toMatchObject({ unbound: true });
      expect(changed).toHaveBeenCalledExactlyOnceWith(sessionId);
      await expect(handlers.unbindSession({ sessionId })).resolves.toMatchObject({ unbound: false });
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  // 回归 #13787：同账号手机／另一台电脑远程控制这台电脑上的任务属于远程控制，模型仍在这台本机运行，
  // 选路不看「允许被远程调用」；只有请求显式带 remoteInvocableOnly（Agent 在这台替另一台电脑上的任务运行）
  // 才收窄到对远程开放的来源。unit，生产 resolve handler + 真实 resolver；最小输入是首选来源未开放远程调用。
  it('routes a remote-controlled task with local sources; only an explicit remote run needs the grant', async () => {
    const closed = { agentKind: 'codex', providerId: 'closed', model: 'gpt' } as const;
    const open = { ...closed, providerId: 'open' };
    const config = () => ({ routes: [{ id: 'r', name: 'Route', strategy: 'order' as const, candidates: [closed, open] }] });
    const view = (id: string) => ({ id, name: id, connected: true, source: 'user',
      agents: ['codex'], routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', efforts: [] }] },
    }) as unknown as ProviderView;
    const remoteInvocable = vi.fn((id: string) => id === 'open');
    const resolver = createModelGroupResolver({
      config, views: async () => [view('closed'), view('open')],
      agents: () => ['codex'], harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      remoteInvocable, scope: () => 'owner', now: () => NOW,
    });
    const handlers = createModelGroupHandlers({
      isDeviceLink: () => true, deviceLinkOrigin: () => 'owner',
      runtime: () => ({ resolver }),
    } as Parameters<typeof createModelGroupHandlers>[0]);
    const resolve = (dryRun: boolean, remoteInvocableOnly?: true) =>
      handlers.resolve({ selection: { type: 'route', id: 'r' }, dryRun, ...(remoteInvocableOnly ? { remoteInvocableOnly } : {}) });
    expect(await resolve(true)).toMatchObject({ outcome: 'routed', route: closed });
    expect(await resolve(false)).toMatchObject({ outcome: 'routed', route: closed });
    expect(remoteInvocable).not.toHaveBeenCalled();
    expect(await resolve(false, true)).toMatchObject({ outcome: 'routed', route: open });
  });

  // Unit, restart regression: existing matching tests keep the in-memory target.
  // Go through the real bind, stored projection, resolver and send-time application
  // with a new switch registry. Disable the previewed source before reopening.
  it.each(['route-last', 'manual-last', 'route-fast-off'] as const)('keeps the last explicit choice (%s)', async (last) => {
    const sessionId = 'restart-choice';
    const selection = { type: 'route' as const, id: 'r' };
    const a = { agentKind: 'pi', providerId: 'a', model: 'model-a' } as const;
    const b = { agentKind: 'pi', providerId: 'b', model: 'model-b', agentDeviceId: 'computer-b' } as const;
    const currentRow = { ...a, source: 'desktop', agentDeviceId: null, fastMode: last === 'route-fast-off' };
    let bExcluded = false;
    const config = () => ({ routes: [{ id: 'r', name: 'Route', strategy: 'order' as const,
      candidates: [{ ...b, ...(bExcluded ? { off: true } : {}) }, a] }] });
    const view = (id: string, model: string) => ({ id, name: id, connected: true, source: 'user',
      agents: ['pi'], routing: { pi: { enabled: true } },
      models: { pi: [{ id: model, name: model, efforts: [] }] },
    }) as unknown as ProviderView;
    const resolver = createModelGroupResolver({
      config, views: async () => [view('a', a.model)], agents: () => ['pi'],
      locations: async () => ({ status: 'ready', locations: [{ agentDeviceId: 'computer-b' }] }),
      remoteViews: async () => ({ views: [view('b', b.model)], stale: false }),
      harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      remoteInvocable: () => false, scope: () => 'owner-1', now: () => NOW,
    });
    const store = testModelChoiceStore(() => 'owner-1');
    const newRegistry = () => createPendingAgentSwitchRegistry(store);
    const first = newRegistry();
    const pickB = () => first.set(sessionId, {
      targetAgentKind: 'pi', providerId: b.providerId, model: b.model, targetAgentDeviceId: b.agentDeviceId,
      rememberRemoteSelection: true,
    });
    const handlers = createModelGroupHandlers({
      isDeviceLink: () => true, deviceLinkOrigin: () => 'owner', runtime: () => ({ resolver }),
      readSessionTarget: async () => currentRow,
      readPendingSessionTarget: (id: string) => projectPendingModelGroupTarget(first.get(id)),
      readSessionModelChoice: store.read,
      saveDeferredRouteChoice: async (...[id, choice, options]: Parameters<NonNullable<Parameters<typeof createModelGroupHandlers>[0]['saveDeferredRouteChoice']>>) => {
        await store.write(id, { kind: 'route', selection: choice, options });
        first.forget(id);
      },
    } as unknown as Parameters<typeof createModelGroupHandlers>[0]);
    await pickB();
    const selected = await handlers.resolve({ selection, existingSession: true });
    expect(selected).toMatchObject({ outcome: 'routed', route: b, supportsDeferredSessionSelection: true });
    const readConfig = vi.spyOn(modelGroupStore, 'readModelGroupsConfigForSelected').mockImplementation(config);
    try {
      await expect(handlers.bindSession({ sessionId, selection, deferSelection: last === 'route-fast-off' ? { fastMode: false } : {} })).resolves.toEqual({ deferred: true });
    } finally {
      readConfig.mockRestore();
    }
    if (last === 'manual-last') await pickB();
    bExcluded = true;

    const reloaded = newRegistry();
    await reloaded.restore?.(sessionId);
    const projection = async () => {
      const saved = await store.read(sessionId);
      return projectModelGroupSessionBinding({
      deferredRoute: saved?.choice.kind === 'route' ? saved.choice.selection : undefined,
      binding: readModelGroupSessionBinding(sessionId), config: config(), current: currentRow,
      pending: projectPendingModelGroupTarget(reloaded.get(sessionId)),
      });
    };
    if (last === 'manual-last') {
      expect(await projection()).toBeNull();
      expect(reloaded.get(sessionId)).toMatchObject({ model: b.model, providerId: b.providerId, targetAgentDeviceId: b.agentDeviceId });
      const dispatch = vi.fn();
      await applyPendingAgentSwitchIfIdle({
        pendingSwitches: reloaded,
        getSessionRow: async () => ({
          id: sessionId, ...currentRow, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null,
        }),
        getLiveSession: () => null,
        closeSession: async () => {},
        listMessagesForHandoff: async () => [],
        applyAgentSwitchToDb: async (_id, change) => {
          dispatch({ providerId: change.providerId, agentDeviceId: change.agentDeviceId });
        },
        setSessionProvider: () => {},
        insertBoundaryMessage: async () => 'boundary-1',
        applyResumeFallbackAtomically: async () => {},
        setPendingHandoff: () => {},
        bootstrapSwitchedSession: async () => {},
        withCloseSuppressed: async (_id, run) => run(),
        log: { info: vi.fn(), warn: vi.fn() },
      }, sessionId);
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ providerId: b.providerId, agentDeviceId: b.agentDeviceId });
      expect(reloaded.get(sessionId)).toBeUndefined();
      return;
    }
    expect(await projection()).toMatchObject({ routeName: 'Route', selection, pendingSwitch: true });
    expect(reloaded.get(sessionId)).toBeUndefined();
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const applySameEngineRoute = vi.fn<Parameters<typeof runModelGroupBeforeSend>[0]['applySameEngineRoute']>(
      async ({ modelChoiceCommit }) => {
        if (modelChoiceCommit) store.land(sessionId, modelChoiceCommit);
        return {};
      },
    );
    await runModelGroupBeforeSend({
      readSession: async () => currentRow,
      readDeferredChoice: store.read,
      commitUnchangedDeferredChoice: async (id, commit) => {
        await store.write(id, { kind: 'applied', binding: commit.binding }, commit.expected);
      },
      settleAppliedChoice: async (id) => {
        const record = await store.read(id);
        if (record?.choice.kind !== 'applied' || !record.choice.binding) throw new Error('missing receipt');
        bindModelGroupSession(id, record.choice.binding.selection, record.choice.binding.pickedKey);
        await store.clear(id, record.raw);
      },
      resolveDeferredSelection: resolver.resolve,
      commitDeferredSelection: resolver.commit,
      evaluateTurnRouting: async () => ({ action: 'keep', reason: 'unbound' }),
      performCrossSwitch, applySameEngineRoute,
    }, sessionId);
    const bound = await readActiveModelGroupBindingForDispatch(sessionId, currentRow);
    expect(bound).toMatchObject({ selection, pickedKey: modelGroupCandidateKey(a) });
    expect(await store.read(sessionId)).toBeNull();
    expect(performCrossSwitch).not.toHaveBeenCalled();
    if (last === 'route-fast-off') {
      // #14225: the same model with Fast enabled must apply an explicit off choice.
      expect(applySameEngineRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fastMode: false }));
    } else {
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    }
  });

  it('keeps only the newest records', () => {
    const bindings = Object.fromEntries(Array.from({ length: MODEL_GROUP_SESSION_BINDINGS_MAX }, (_, n) =>
      [`s${n}`, { selection: { type: 'route', id: 'r1' }, pickedKey: CURRENT, at: n + 1 }]));
    fs.writeFileSync(paths.file, JSON.stringify({ bindings }));
    bindModelGroupSession('new', { type: 'route', id: 'r2' }, CURRENT, 10_000);
    const saved = JSON.parse(fs.readFileSync(paths.file, 'utf8')) as { bindings: Record<string, unknown> };
    expect(Object.keys(saved.bindings)).toHaveLength(MODEL_GROUP_SESSION_BINDINGS_MAX);
    expect(readModelGroupSessionBinding('s0')).toBeNull();
    expect(readModelGroupSessionBinding('new')).toEqual({ selection: { type: 'route', id: 'r2' }, pickedKey: CURRENT, at: 10_000 });
  });

  it('reads a damaged file or a record left by an old mode as no record, and overwrites it on the next write', () => {
    fs.writeFileSync(paths.file, JSON.stringify({ bindings: { s1: { selection: { type: 'mode', id: 'm1' }, pickedKey: CURRENT, at: 1 } } }));
    expect(readModelGroupSessionBinding('s1')).toBeNull();
    fs.writeFileSync(paths.file, '{not json');
    expect(readModelGroupSessionBinding('s1')).toBeNull();
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5);
    expect(readModelGroupSessionBinding('s1')).toMatchObject({ pickedKey: CURRENT });
  });

  it('loads a cold backup for dispatch, caches misses, and publishes writes only to the matching owner', async () => {
    const entry = { selection: { type: 'route' as const, id: 'r1' }, pickedKey: CURRENT, at: 1 };
    fs.writeFileSync(paths.file + '.bak', JSON.stringify({ bindings: { task: entry } }));
    expect(await readModelGroupBindingForDispatch('task')).toEqual(entry);
    fs.unlinkSync(paths.file + '.bak');
    expect(await readModelGroupBindingForDispatch('task')).toEqual(entry);
    expect(await readModelGroupBindingForDispatch('other')).toBeNull();
    bindModelGroupSession('other', entry.selection, CURRENT, 2);
    expect(await readModelGroupBindingForDispatch('other')).toMatchObject({ at: 2 });
    paths.owner = 'owner-2';
    paths.file = path.join(dir, 'other-owner.json');
    expect(await readModelGroupBindingForDispatch('other')).toBeNull();
  });

  // 2026-11-29 / 2026-12-02「只改这一个任务」：记住用户手动选的目标档位（taskEffortLevel），
  // 同路由重绑（发前重选、出错接替）保留原目标档；显式重选路由（taskEffort: false）或换路由时清掉。
  it('keeps taskEffortLevel across same-route rebinds, clears on explicit reset or route change', () => {
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5, { taskEffort: true, taskEffortLevel: 'xhigh' });
    expect(readModelGroupSessionBinding('s1')).toMatchObject({ taskEffort: true, taskEffortLevel: 'xhigh' });
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 6);
    expect(readModelGroupSessionBinding('s1')).toMatchObject({ at: 6, taskEffort: true, taskEffortLevel: 'xhigh' });
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 7, { taskEffort: false });
    expect(readModelGroupSessionBinding('s1')).toEqual({ selection: { type: 'route', id: 'r1' }, pickedKey: CURRENT, at: 7 });
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 8, { taskEffort: true, taskEffortLevel: 'max' });
    bindModelGroupSession('s1', { type: 'route', id: 'r2' }, CURRENT, 9);
    expect(readModelGroupSessionBinding('s1')).toEqual({ selection: { type: 'route', id: 'r2' }, pickedKey: CURRENT, at: 9 });
  });

  // 托管中的任务里用户自己调了深度(set-effort 带 taskChoice)：同样记下标记与目标档位；没有托管绑定时不建绑定。
  it('marks a managed task and remembers its target effort level, and never creates a binding', () => {
    expect(markModelGroupSessionTaskEffort('none', 'high')).toBe(false);
    expect(readModelGroupSessionBinding('none')).toBeNull();
    bindModelGroupSession('s2', { type: 'route', id: 'r1' }, CURRENT, 5);
    expect(markModelGroupSessionTaskEffort('s2', 'xhigh')).toBe(true);
    expect(readModelGroupSessionBinding('s2')).toMatchObject({ pickedKey: CURRENT, taskEffort: true, taskEffortLevel: 'xhigh' });
    // 投影带出 taskEffort / taskEffortLevel / deferredEffort。
    expect(projectModelGroupSessionBinding({
      binding: readModelGroupSessionBinding('s2'),
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toMatchObject({
      routeName: '主力编程',
      taskEffort: true,
      taskEffortLevel: 'xhigh',
    });
    expect(projectModelGroupSessionBinding({
      binding: null,
      deferredRoute: { type: 'route', id: 'r1' },
      deferredEffort: 'max',
      deferredFastMode: true,
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toMatchObject({
      routeName: '主力编程',
      pendingSwitch: true,
      deferredEffort: 'max',
      deferredFastMode: true,
    });
  });

  // 多跳换源恢复原目标档位：即使上一跳因模型上限被钳位到 high，发前重选仍按记住的 taskEffortLevel='xhigh' 传给选路。
  it.each([true, false])('passes stored taskEffortLevel (or current effort) to the next turn only for a marked binding (marked=%s)', async (marked) => {
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, NOW - 1, marked ? { taskEffort: true, taskEffortLevel: 'xhigh' } : {});
    const contexts: unknown[] = [];
    await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch, config: () => ({ routes: [route('expiring')] }), now: () => NOW,
      candidateFacts: async (_route, context) => { contexts.push(context); return FACTS; },
    }, 's1', { source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt', effort: 'high' });
    expect(contexts[0]).toEqual(marked ? { effort: 'xhigh', taskEffort: true } : { effort: 'high' });
  });

  it('neither reads nor writes before an account is signed in', () => {
    paths.owner = null;
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5);
    expect(fs.existsSync(paths.file)).toBe(false);
    expect(readModelGroupSessionBinding('s1')).toBeNull();
  });

  it('unbinds a session binding and projects active route metadata only when current model matches', () => {
    bindModelGroupSession('s1', { type: 'route', id: 'r1' }, CURRENT, 5);
    const stored = readModelGroupSessionBinding('s1');
    expect(projectModelGroupSessionBinding({
      binding: stored,
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' },
    })).toEqual({
      selection: { type: 'route', id: 'r1' },
      routeName: '主力编程',
      autoSwitch: true,
    });
    expect(projectModelGroupSessionBinding({
      binding: stored,
      config: { routes: [route('order')] },
      current: { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
    })).toBeNull();
    expect(unbindModelGroupSession('s1')).toBe(true);
    expect(readModelGroupSessionBinding('s1')).toBeNull();
    expect(isModelGroupSessionDetached('s1')).toBe(true);
    expect(unbindModelGroupSession('s1')).toBe(false);
    clearModelGroupSessionState('s1');
    expect(isModelGroupSessionDetached('s1')).toBe(false);
  });

  // 2026-11-27 回归：进行中任务在 ACP 与智能路由间切换时，pending 目标必须覆盖 current 判断。
  // 生产入口：projectModelGroupSessionBinding / modelGroupBindingMatchesTarget；最小失败输入：
  // 1) 从 ACP 切入智能路由成员(current=acp, pending=codex 成员)应返回 pendingSwitch:true；
  // 2) 从智能路由成员手动改切 ACP(current=codex 成员, pending=acp)不得继续按 current 返回托管态。
  it('uses pending switch target to project managed state across ACP and smart-route transitions', () => {
    bindModelGroupSession('s-pending', { type: 'route', id: 'r1' }, CURRENT, 10);
    const stored = readModelGroupSessionBinding('s-pending');
    const config = { routes: [route('order')] };
    const acpTarget = { agentKind: 'acp', providerId: 'acp-plugin:echo:echo', model: 'default' };
    const codexMember = { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' };

    expect(projectModelGroupSessionBinding({
      binding: stored,
      config,
      current: acpTarget,
      pending: codexMember,
    })).toEqual({
      selection: { type: 'route', id: 'r1' },
      routeName: '主力编程',
      autoSwitch: true,
      pendingSwitch: true,
    });

    expect(projectModelGroupSessionBinding({
      binding: stored,
      config,
      current: codexMember,
      pending: acpTarget,
    })).toBeNull();

    expect(modelGroupBindingMatchesTarget('s-pending', codexMember)).toBe(true);
    expect(modelGroupBindingMatchesTarget('s-pending', acpTarget)).toBe(false);
  });

  // 2026-11-27 回归：
  // 1) 从智能路由成员手动登记切到 ACP(applyNow=false)时，必须立即解绑智能路由并通知刷新；
  // 2) 从 ACP 切入智能路由成员后，下一条消息落地(applyPendingAgentSwitchIfIdle)必须保留绑定而非误解绑。
  it('unbinds on manual pending switch to ACP and preserves binding when landing a routed switch from ACP', async () => {
    const pendingSwitches = createPendingAgentSwitchRegistry();
    let row: {
      id: string;
      agentKind: 'cc' | 'codex' | 'pi' | 'acp';
      model: string;
      providerId: string | null;
      status: 'active';
      remoteHostId: null;
      orcaRole: null;
      sdkSessionId: string | null;
    } = {
      id: 's-switch',
      agentKind: 'codex',
      model: 'gpt',
      providerId: 'acct-a',
      status: 'active',
      remoteHostId: null,
      orcaRole: null,
      sdkSessionId: null,
    };
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      getSessionRow: async () => row,
      getLiveSession: () => null,
      closeSession: async () => {},
      listMessagesForHandoff: async () => [],
      findParkedEngineSession: async () => null,
      applyAgentSwitchToDb: async (_sid, patch) => {
        row = {
          ...row,
          agentKind: patch.agentKind,
          model: patch.model,
          providerId: patch.providerId ?? null,
        };
      },
      setSessionProvider: () => {},
      insertBoundaryMessage: async () => 'boundary-1',
      applyResumeFallbackAtomically: async () => {},
      setPendingHandoff: () => {},
      readPendingHandoffGeneration: () => 0,
      bootstrapSwitchedSession: async () => {},
      withCloseSuppressed: async (_sid, fn) => fn(),
      admitPluginEngineTarget: (input) => ({
        engineKey: 'echo:echo',
        engineName: 'Echo ACP',
        providerId: input.providerId,
        model: input.model || 'default',
        effort: '',
        permissionMode: 'auto',
      }),
      pendingSwitches,
      log: { info: vi.fn(), warn: vi.fn() },
    };

    // 1) 手动从已托管的 Codex 切到 ACP（仅登记意图，未发送）→ 立即解绑。
    bindModelGroupSession('s-switch', { type: 'route', id: 'r1' }, CURRENT, 20);
    expect(readModelGroupSessionBinding('s-switch')).not.toBeNull();
    await performSessionAgentSwitch(deps, {
      sessionId: 's-switch',
      targetAgentKind: 'acp',
      providerId: 'acp-plugin:echo:echo',
      model: 'default',
    });
    expect(readModelGroupSessionBinding('s-switch')).toBeNull();

    // 2) 落地切到 ACP 后，再经智能路由切回 Codex（先登记意图 + 写绑定，再随下一条消息落地）→ 保留绑定。
    await applyPendingAgentSwitchIfIdle(deps, 's-switch');
    expect(row.agentKind).toBe('acp');
    await performSessionAgentSwitch(deps, {
      sessionId: 's-switch',
      targetAgentKind: 'codex',
      providerId: 'acct-a',
      model: 'gpt',
    });
    bindPendingRoute(pendingSwitches, 's-switch', { agentKind: 'codex', providerId: 'acct-a', model: 'gpt' });
    await applyPendingAgentSwitchIfIdle(deps, 's-switch');
    expect(row.agentKind).toBe('codex');
    expect(readModelGroupSessionBinding('s-switch')).toMatchObject({
      selection: { type: 'route', id: 'r1' },
      pickedKey: CURRENT,
    });
  });

  // Unit, model-groups.md §4.4: the first send after selecting an already running
  // remote member must distinguish a direct pick from an explicit smart route bind.
  it.each([
    { agentDeviceId: undefined, routed: false },
    { agentDeviceId: 'computer-a', routed: true },
  ])('lands a same-model selection with $agentDeviceId (routed=$routed)', async ({ agentDeviceId, routed }) => {
    const sessionId = 's-remote';
    const current = { agentKind: 'codex' as const, providerId: 'acct-a', model: 'gpt', agentDeviceId };
    const selection = { type: 'route' as const, id: 'r1' };
    const pickedKey = modelGroupCandidateKey(current);
    bindModelGroupSession(sessionId, selection, pickedKey);
    const pendingSwitches = createPendingAgentSwitchRegistry();
    pendingSwitches.set(sessionId, {
      targetAgentKind: 'codex', providerId: current.providerId, model: current.model, sameAgentSelection: true,
    });
    if (routed) bindPendingRoute(pendingSwitches, sessionId, current);
    expect(Boolean(projectModelGroupSessionBinding({
      binding: readModelGroupSessionBinding(sessionId),
      config: { routes: [route('order')] },
      current,
      pending: projectPendingModelGroupTarget(pendingSwitches.get(sessionId)),
    }))).toBe(routed);
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      pendingSwitches,
      getSessionRow: async () => ({
        id: sessionId, ...current, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null,
      }),
      getLiveSession: () => null,
      closeSession: async () => {},
      listMessagesForHandoff: async () => [],
      applyAgentSwitchToDb: async () => {},
      setSessionProvider: () => {},
      insertBoundaryMessage: async () => 'boundary-1',
      applyResumeFallbackAtomically: async () => {},
      setPendingHandoff: () => {},
      bootstrapSwitchedSession: async () => {},
      withCloseSuppressed: async (_id, run) => run(),
      selectSameAgentModel: async (_id, intent) => {
        if (!intent.preserveModelGroupBinding) unbindModelGroupSession(sessionId);
        return { deferred: false };
      },
      log: { info: vi.fn(), warn: vi.fn() },
    };
    await applyPendingAgentSwitchIfIdle(deps, sessionId);
    expect(Boolean(readModelGroupSessionBinding(sessionId))).toBe(routed);
  });

  // #14225, unit: dispatch a saved route to a different model or computer and
  // observe runtime attribution and the cross-computer history boundary. The
  // pre-send tests previously checked only the target and binding. A normal
  // unavailable-source fallback is the control for the same dispatch adapters.
  it.each(['same engine', 'cross computer', 'automatic'] as const)(
    'records the pre-send route change origin (%s)',
    async (scenario) => {
      const sessionId = 'presend-attribution';
      const selection = { type: 'route', id: 'r1' } as const;
      const from = { agentKind: 'pi', providerId: 'a', model: 'model-a', agentDeviceId: null } as const;
      const target = {
        agentKind: 'pi', providerId: 'b', model: 'model-b',
        agentDeviceId: scenario === 'cross computer' ? 'computer-b' : null,
      } as const;
      const store = testModelChoiceStore(() => 'owner-1');
      if (scenario !== 'automatic') {
        await store.write(sessionId, { kind: 'route', selection, options: {} });
      }
      const insertBoundaryMessage = vi.fn<MakerSessionAgentSwitchHandlerDeps['insertBoundaryMessage']>(async () => 'boundary');
      const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
        getSessionRow: async () => ({ id: sessionId, ...from, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null }),
        getLiveSession: () => null,
        assertAgentDeviceRouteUsable: async () => null,
        closeSession: async () => {},
        listMessagesForHandoff: async () => [],
        applyAgentSwitchToDb: async (id, _patch, commit) => {
          if (commit) store.land(id, commit);
        },
        setSessionProvider: () => {}, insertBoundaryMessage,
        applyResumeFallbackAtomically: async () => {}, setPendingHandoff: () => {},
        bootstrapSwitchedSession: async () => {},
        withCloseSuppressed: async (_id, run) => run(),
        log: { info: vi.fn(), warn: vi.fn() },
      };
      const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async ({
        sessionId: id, model, providerId, routeChangeAttribution, modelChoiceCommit,
      }) => {
        if (modelChoiceCommit) store.land(id, modelChoiceCommit);
        recordSessionRuntimeRouteChange(id, {
          ...routeChangeAttribution, from, to: { ...from, model, providerId },
        });
        return {};
      });

      try {
        const a = { agentKind: from.agentKind, providerId: from.providerId, model: from.model };
        const b = { ...target, agentDeviceId: target.agentDeviceId ?? undefined };
        const evaluateTurnRouting = vi.fn<RunModelGroupBeforeSendPorts['evaluateTurnRouting']>((id, current, turn) =>
          evaluateModelGroupBeforeSend({
            readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey(a), at: NOW }),
            config: () => ({ routes: [{ ...route('order'), candidates: [a, b] }] }),
            candidateFacts: async () => [fact('A', null, false), fact('B', null)],
            now: () => NOW,
          }, id, current, turn),
        );
        const result = await runModelGroupBeforeSend({
          applySameEngineRoute,
          performCrossSwitch: (params) => performSessionAgentSwitch(switchDeps, {
            ...params, applyNow: true, configStaged: true, preserveModelGroupBinding: true,
          }),
          readSession: async () => ({ ...from, source: 'desktop' }),
          readDeferredChoice: store.read,
          resolveDeferredSelection: async () => ({
            outcome: 'routed', groupName: 'Route', route: b,
            modelName: b.model, sourceName: b.providerId, why: 'only', quota: null, trace: [],
          }),
          evaluateTurnRouting,
        }, sessionId);
        const attribution = scenario === 'automatic'
          ? { by: 'model-group', reason: 'preflight-unavailable' }
          : { by: 'user', reason: 'explicit' };
        expect(result.switched).toBe(true);
        expect(evaluateTurnRouting).toHaveBeenCalledTimes(scenario === 'automatic' ? 1 : 0);
        if (scenario === 'cross computer') {
          expect(applySameEngineRoute).not.toHaveBeenCalled();
          expect(insertBoundaryMessage).toHaveBeenCalledTimes(1);
          expect(insertBoundaryMessage.mock.calls[0]?.[1].attribution).toMatchObject(attribution);
        } else {
          expect(applySameEngineRoute).toHaveBeenCalledTimes(1);
          expect(insertBoundaryMessage).not.toHaveBeenCalled();
        }
        expect(getSessionRuntimeControlSnapshot(sessionId).lastRouteChange).toMatchObject({ ...attribution, from, to: target });
      } finally {
        clearSessionRuntimeControlState(sessionId);
      }
    },
  );

  // Unit, #14225: a deleted choice wedged the original queue head; an existing route
  // with no usable source must still block it and identify that route.
  it.each(['missing', 'unavailable'] as const)('handles a saved route resolving to %s', async outcome => {
    const store = testModelChoiceStore(() => 'owner');
    const id = 'saved-route';
    const selection = { type: 'route', id: 'old' } as const;
    await store.write(id, { kind: 'route', selection, options: {} });
    const resolver = createModelGroupResolver({
      config: () => ({ routes: outcome === 'missing' ? [] : [{
        ...route('order'), id: selection.id, name: 'My route', candidates: [{ ...CANDIDATES[0], off: true }],
      }] }),
      views: async () => [], agents: () => ['pi'], harnessInstalled: async () => true,
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const send = runModelGroupBeforeSend({
      readSession: async () => ROW, readDeferredChoice: store.read, clearDeferredChoice: store.clear,
      resolveDeferredSelection: request => resolver.resolve(request),
      applySameEngineRoute: vi.fn(), performCrossSwitch: vi.fn(), evaluateTurnRouting: vi.fn(),
    }, id);
    if (outcome === 'missing') {
      await expect(send).resolves.toEqual({ switched: false });
      expect(await store.read(id)).toBeNull();
    } else {
      await expect(send).rejects.toThrow(/My route.*off/);
      expect((await store.read(id))?.choice.kind).toBe('route');
    }
  });

  // #14699 review, unit: the plain-route cases above cannot represent a model
  // whose expanded entry vanishes while the saved supplier route still exists.
  // Use the real expansion, resolver and send guard so a disconnect cannot send
  // the message on the old model or erase a selection that can recover.
  it('keeps the saved expanded route and blocks sending when its only source disconnects', async () => {
    const store = testModelChoiceStore(() => 'owner');
    const id = 'saved-expanded-route';
    const provider = {
      id: 'acct-b', name: 'B', source: 'user', connected: true, agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', efforts: [] }] },
    } as unknown as ProviderView;
    const config: ModelGroupsConfig = {
      routes: [],
      sourceRoutes: [{ id: 'merged', name: 'Merged', strategy: 'order', sources: [{ providerId: provider.id }] }],
    };
    let views = [provider];
    const readConfig = () => effectiveModelGroupsConfig(config, {
      views, agents: ['codex'], available: () => true,
    }, { forSelected: true });
    const selection = { type: 'route', id: readConfig().routes[0]!.id } as const;
    const raw = await store.write(id, { kind: 'route', selection, options: {} });
    views = [{ ...provider, connected: false }];
    const resolver = createModelGroupResolver({
      config: readConfig, views: async () => views, agents: () => ['codex'], harnessInstalled: async () => true,
      quotaWindows: async () => new Map(), scope: () => 'owner', now: () => NOW,
    });
    const applySameEngineRoute = vi.fn(async () => ({}));
    const send = () => runModelGroupBeforeSend({
      readSession: async () => ROW, readDeferredChoice: store.read, clearDeferredChoice: store.clear,
      resolveDeferredSelection: resolver.resolve, applySameEngineRoute,
      performCrossSwitch: vi.fn(), evaluateTurnRouting: vi.fn(),
    }, id);
    await expect(send()).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*Route unavailable:/);
    expect((await store.read(id))?.raw).toBe(raw);
    expect(applySameEngineRoute).not.toHaveBeenCalled();

    views = [provider];
    await send();
    expect(applySameEngineRoute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: provider.id, modelChoiceCommit: expect.objectContaining({ expected: raw }),
    }));
  });

  // #13658 review (unit): the task row has only the base route, but recovery needs
  // to recognize the binding and preserve the suffix when the provider has several accounts.
  it('keeps the selected account when matching an ordinary task for recovery', async () => {
    const pickedKey = modelGroupCandidateKey({ ...CANDIDATES[0]!, accountId: 'first' });
    const selection = { type: 'route', id: 'r1' } as const;
    bindModelGroupSession('ordinary', selection, pickedKey, 10);
    expect(await readActiveModelGroupBindingForDispatch('ordinary', ROW)).toEqual({ selection, pickedKey, at: 10 });
    expect(await readActiveModelGroupBindingForDispatch('ordinary', { ...ROW, agentDeviceId: 'other-device' })).toBeNull();
    expect(await readActiveModelGroupBindingForDispatch('ordinary', { ...ROW, model: 'gpt-mini' })).toBeNull();
  });

  // #13658 review (unit): during pre-send account handoff, the production dispatch lookup
  // must see the target account inside eager bootstrap, while a rejected switch keeps the old one.
  it.each([false, true])('publishes the account at the pre-send switch commit (committed=%s)', async committed => {
    const sessionId = 'presend-account';
    const selection = { type: 'route', id: 'r1' } as const;
    bindModelGroupSession(sessionId, selection, modelGroupCandidateKey({ ...CANDIDATES[0]!, accountId: 'first' }), 10);
    const bootstrapAccount = vi.fn();
    const result = await runModelGroupBeforeSend({
      readSession: async () => ROW,
      evaluateTurnRouting: async () => ({
        action: 'switch', selection, groupName: 'OpenAI', cause: 'preflight-unavailable',
        target: { ...CANDIDATES[0]!, accountId: 'second', agentDeviceId: null },
        fromLabel: 'first', toLabel: 'second', crossEngine: false, crossLocation: false, crossAccount: true,
      }),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: async ({ commitLocalRoute, skipBootstrap }) => {
        expect(skipBootstrap).toBe(false);
        if (committed) {
          commitLocalRoute?.();
          bootstrapAccount(await readModelGroupRoutedAccount(sessionId, ROW.providerId!));
        }
        return { switched: committed };
      },
    }, sessionId, { bootstrapAfterSwitch: true });
    expect(result.switched).toBe(committed);
    expect(bootstrapAccount.mock.calls).toEqual(committed ? [['second']] : []);
    expect(await readModelGroupRoutedAccount(sessionId, ROW.providerId!)).toBe(committed ? 'second' : 'first');
  });

  // 本机新任务首发不能把已归并旧 ID 当接手来源；只有原生线程已有轮次时才能保留当前旧来源。
  // unit，实际 resolver → 持久路由绑定 → 发送前执行器；最小输入是 A 可选、B 关闭、B 的旧入口仍打开。
  it.each(['saved', 'auto:openai'])('respects account switches at first dispatch of %s', async (id) => {
    const a = { agentKind: 'codex', providerId: 'openai', accountId: 'a', model: 'gpt' } as const;
    const oldB = { agentKind: 'codex', providerId: 'old-b', model: 'gpt' } as const;
    const group: ModelGroupRoute = {
      id, name: 'OpenAI', strategy: 'order',
      candidates: [oldB, { ...a, accountId: 'b', off: true }, a],
    };
    const config = () => ({ routes: [group] });
    const view = (providerId: string) => ({
      id: providerId, name: providerId, connected: true, source: 'user', agents: ['codex'],
      routing: { codex: { enabled: true } },
      models: { codex: [{ id: 'gpt', name: 'GPT', efforts: [] }] },
    }) as unknown as ProviderView;
    let remoteAllowed = true;
    let allowA = true;
    const readLiveRemoteAccess = vi.fn((providerId: string) => providerId === 'old-b' ? remoteAllowed : allowA);
    const resolver = createModelGroupResolver({
      config,
      views: async () => [view('openai'), { ...view('old-b'), subscriptionPoolAlias: true }],
      agents: () => ['codex'], harnessInstalled: async () => true,
      remoteInvocable: (providerId) => readLiveRemoteAccess(providerId),
      localAccount: (_id, accountId) => ({ available: true, label: accountId }),
      // 发前可能读到不同的 cached quota；即使 A 触发预检，也不能以关闭的 B 为后备。
      quotaWindows: async (options) => new Map([
        [modelGroupQuotaKey(undefined, 'openai', 'a'), used(options?.cached ? 100 : 10)],
      ]),
      scope: () => 'owner', now: () => NOW,
    });
    const selection = { type: 'route', id } as const;
    const resolved = await resolver.resolve({ selection });
    expect(resolved).toMatchObject({ outcome: 'routed', route: a });
    if (resolved.outcome !== 'routed') throw new Error('Expected initial route');
    bindModelGroupSession('new', selection, modelGroupCandidateKey(resolved.route), NOW);
    bindModelGroupSession('old', selection, modelGroupCandidateKey(oldB), NOW - HOUR);
    const applySameEngineRoute = vi.fn(async () => ({ persistedRoute: true }));
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const pinLocalSource = vi.fn();
    const run = (sessionId: string, row: RunModelGroupBeforeSendSessionRow) =>
      runModelGroupBeforeSend({
        runAsOwner: runOutsideDeviceLinkInvokeContext,
        readSession: async () => row,
        evaluateTurnRouting: (sid, current, turn) => evaluateModelGroupBeforeSend({
          readBinding: readModelGroupBindingForDispatch, config,
          candidateFacts: (route, context, options) =>
            resolver.candidateFacts(route, context, { ...options, cachedQuota: sessionId === 'new' }),
          now: () => NOW,
        }, sid, current, turn),
        applySameEngineRoute, performCrossSwitch, pinLocalSource,
      }, sessionId);
    expect(await run('new', { ...a, sdkSessionId: 'bootstrap-without-turn' })).toEqual({ switched: false });
    expect(await readModelGroupRoutedAccount('new', 'openai')).toBe('a');
    expect(pinLocalSource).not.toHaveBeenCalled();
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(performCrossSwitch).not.toHaveBeenCalled();

    // 已执行的同线程旧绑定继续可用，即使 A 现在可接手。
    const historyDeps: Parameters<typeof evaluateModelGroupBeforeSend>[0] = {
      readBinding: readModelGroupBindingForDispatch, config,
      candidateFacts: (route: ModelGroupRoute, context, options) => resolver.candidateFacts(route, context, { ...options, cachedQuota: false }),
      now: () => NOW,
    };
    expect(await evaluateModelGroupBeforeSend(historyDeps, 'old', {
      ...oldB, sdkSessionId: 'existing-thread', lastTurnEndedAt: NOW - 1,
    })).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await evaluateModelGroupBeforeSend(historyDeps, 'old', {
      ...oldB, sdkSessionId: 'bootstrap-without-turn',
    })).toMatchObject({ action: 'switch', target: a });
    // 回归 #13787：在手机或另一台电脑上输入、任务和模型仍在这台运行时，发前选路与本机发送同一套规则：
    // 不读「允许被远程调用」；已跑过的旧线程照常续用，还没跑过的已归并旧入口照常交给账号池里的 A。
    remoteAllowed = false;
    allowA = false;
    readLiveRemoteAccess.mockClear();
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'owner-phone', channel: 'maker:send' }, async () => {
      expect(await run('old', { ...oldB, sdkSessionId: 'existing-thread', lastTurnEndedAt: NOW - 1 })).toEqual({ switched: false });
      expect(applySameEngineRoute).not.toHaveBeenCalled();
      expect(await run('old', { ...oldB, sdkSessionId: 'bootstrap-without-turn' })).toMatchObject({ switched: true, decision: { target: a } });
    });
    expect(readLiveRemoteAccess).not.toHaveBeenCalled();
    expect(pinLocalSource).toHaveBeenCalledWith('old', { providerId: 'openai', accountId: 'a' });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'openai' }));
    // 只有 Agent 在这台替另一台电脑上的任务运行时才按远程许可收窄。
    expect(await resolver.resolve({ selection, remoteInvocableOnly: true })).toMatchObject({ outcome: 'unavailable' });
  });

  it('persists detached state for companion sessions so bot profile modelGroup does not re-manage them', async () => {
    // Companion session had no explicit session binding (implicitly managed by bot profile).
    expect(await isModelGroupSessionDetachedForDispatch('bot-s1')).toBe(false);
    const readBotProfileModelGroup = vi.fn(async () => ({ type: 'route' as const, id: 'r1' }));
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'current-optimal' as const }));
    const run = () => runModelGroupBeforeSend({
      readSession: async () => ({ source: 'bot', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' }),
      readBotProfileModelGroup,
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'bot-s1');

    await run();
    expect(readBotProfileModelGroup).toHaveBeenCalledTimes(1);
    expect(evaluateTurnRouting).toHaveBeenLastCalledWith(
      'bot-s1',
      expect.anything(),
      expect.objectContaining({ overrideSelection: { type: 'route', id: 'r1' } }),
    );

    // Detaching records a persistent tombstone even when no explicit binding existed.
    expect(unbindModelGroupSession('bot-s1')).toBe(false);
    expect(await isModelGroupSessionDetachedForDispatch('bot-s1')).toBe(true);
    await run();
    expect(readBotProfileModelGroup).toHaveBeenCalledTimes(1);
    expect(evaluateTurnRouting).toHaveBeenLastCalledWith(
      'bot-s1',
      expect.anything(),
      expect.objectContaining({ overrideSelection: null }),
    );

    // Explicitly re-binding clears the detached tombstone.
    bindModelGroupSession('bot-s1', { type: 'route', id: 'r1' }, CURRENT, 10);
    expect(await isModelGroupSessionDetachedForDispatch('bot-s1')).toBe(false);
  });

  // 2026-12-01 回归(model-groups.md §6.3)：定时任务发到已有任务且未覆盖模型时，runModelGroupBeforeSend
  // 不应因 scheduled=true 被整体跳过，并须向候选事实透传 scheduled: true；若 readSession 返回 null
  // (如存在 scheduledModelBaseline 临时覆盖)，仍安全跳过。tier: unit。
  it('evaluates and switches bound model group before send on scheduled runs without model override', async () => {
    bindModelGroupSession('sched-s1', { type: 'route', id: 'r1' }, CURRENT, 10);
    const evaluateTurnRouting = vi.fn(async () => ({
      action: 'switch' as const,
      cause: 'preflight-unavailable' as const,
      crossEngine: false,
      crossLocation: false,
      selection: { type: 'route' as const, id: 'r1' },
      groupName: '主力',
      fromLabel: 'GPT · A',
      toLabel: 'GPT · B',
      target: { ...CANDIDATES[3], agentDeviceId: null },
    }));
    const applySameEngineRoute = vi.fn(async () => ({}));
    const switched = await runModelGroupBeforeSend({
      readSession: async () => ({ source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' }),
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'sched-s1', { scheduled: true });

    expect(switched).toMatchObject({ switched: true });
    expect(evaluateTurnRouting).toHaveBeenCalledWith(
      'sched-s1',
      expect.anything(),
      expect.objectContaining({ scheduled: true }),
    );
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'acct-b' }));

    // When readSession returns null (e.g. active scheduledModelBaseline override), pre-send stays skipped.
    evaluateTurnRouting.mockClear();
    const skipped = await runModelGroupBeforeSend({
      readSession: async () => null,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'sched-s1', { scheduled: true });
    expect(skipped).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
  });

  // 测试价值：覆盖失效路由切入新智能路由时的三类主进程回归（tier: unit）：
  // 1) 旧会话 row.model 为空时，已登记的延迟路由仍应落定；
  // 2) 同引擎落定继承旧会话 effort/fastMode 时不得标为 effortExplicit/fastExplicit，避免目标模型不支持时抛 INVALID_PARAMS；
  // 3) handlersCore.resolve 与 bindSession(deferSelection) 遇到展开/远程路由未刷新时主动 waitRemote 刷新再判。
  it('applies deferred smart route with empty old model and marks inherited effort/fastMode non-explicit', async () => {
    const applySameEngineRoute = vi.fn(async () => ({}));
    const commitDeferredSelection = vi.fn();
    const settleAppliedChoice = vi.fn(async () => {});
    const choiceRaw = JSON.stringify({ kind: 'route', selection: { type: 'route', id: 'r1' }, options: {} });

    const inherited = await runModelGroupBeforeSend({
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'dead-acct',
        model: '',
        effort: 'xhigh',
        fastMode: true,
      }),
      evaluateTurnRouting: vi.fn(),
      readDeferredChoice: async () => ({
        raw: choiceRaw,
        revision: '1',
        choice: { kind: 'route', selection: { type: 'route', id: 'r1' }, options: {} },
      }),
      resolveDeferredSelection: async () => ({
        outcome: 'routed',
        groupName: '备用路由',
        modelName: 'GPT',
        sourceName: 'B',
        why: 'order',
        quota: null,
        decisionId: 'dec-1',
        route: { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
        trace: [],
      }),
      commitDeferredSelection,
      settleAppliedChoice,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'dead-empty-model-s1');

    expect(inherited.switched).toBe(true);
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'acct-b',
      model: 'gpt',
      effort: 'xhigh',
      fastMode: true,
      effortExplicit: false,
      fastExplicit: false,
    }));
    expect(commitDeferredSelection).toHaveBeenCalledWith('dec-1');
    expect(settleAppliedChoice).toHaveBeenCalledWith('dead-empty-model-s1');

    applySameEngineRoute.mockClear();
    const resolveDeferredSelection = vi.fn(async ({ context }: { context?: { fastMode?: true | 'ultrafast' } }) => ({
      outcome: 'routed' as const,
      groupName: '备用路由',
      modelName: 'GPT',
      sourceName: 'B',
      why: 'order' as const,
      quota: null,
      route: { agentKind: 'codex' as const, providerId: 'acct-b', model: 'gpt', effort: 'high', fastMode: context?.fastMode },
      trace: [],
    }));
    const explicit = await runModelGroupBeforeSend({
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'acct-a',
        model: 'gpt',
        effort: 'low',
        fastMode: false,
      }),
      evaluateTurnRouting: vi.fn(),
      readDeferredChoice: async () => ({
        raw: choiceRaw,
        revision: '1',
        choice: { kind: 'route', selection: { type: 'route', id: 'r1' }, options: { fastMode: true, location: { agentDeviceId: null } } },
      }),
      resolveDeferredSelection,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    }, 'explicit-axes-s1');

    expect(explicit.switched).toBe(true);
    expect(resolveDeferredSelection).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ effort: undefined, fastMode: true }),
      location: { agentDeviceId: null },
    }));
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      effort: 'high',
      fastMode: true,
      effortExplicit: true,
      fastExplicit: true,
    }));
  });

  it('refreshes remote/auto routes when resolve or deferred bindSession initially misses a route', async () => {
    const sampleRoute = route('order');
    let refreshed = false;
    const refreshAutoModelGroupRoutes = vi.fn(async () => {
      refreshed = true;
      modelGroupStore.writeModelGroupsConfig({ routes: [sampleRoute] });
    });
    const resolve = vi.fn(async () => (refreshed
      ? { outcome: 'routed' as const, groupName: sampleRoute.name, modelName: 'GPT', sourceName: 'B', why: 'order' as const, quota: null, route: CANDIDATES[3], trace: [] }
      : { outcome: 'missing' as const, groupName: '', trace: [] }));
    const saveDeferredRouteChoice = vi.fn(async () => {});
    modelGroupStore.writeModelGroupsConfig({ routes: [] });

    const handlers = createModelGroupHandlers({
      runtime: () => ({ resolver: { resolve }, refreshAutoModelGroupRoutes }) as never,
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => ({ status: 'active', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' }),
      saveDeferredRouteChoice,
      routeNotePorts: {} as never,
    });

    const resolved = await handlers.resolve({ selection: { type: 'route', id: sampleRoute.id }, existingSession: true });
    expect(resolved).toMatchObject({ outcome: 'routed', supportsDeferredSessionSelection: true });
    expect(refreshAutoModelGroupRoutes).toHaveBeenCalledWith({ waitRemote: true });
    expect(resolve).toHaveBeenCalledTimes(2);

    // Deferred bindSession on a cold/stale route config refreshes once before saving.
    modelGroupStore.writeModelGroupsConfig({ routes: [] });
    refreshAutoModelGroupRoutes.mockClear();
    const bound = await handlers.bindSession({
      sessionId: 'cold-bind-s1',
      selection: { type: 'route', id: sampleRoute.id },
      deferSelection: {},
    });
    expect(bound).toEqual({ deferred: true });
    expect(refreshAutoModelGroupRoutes).toHaveBeenCalledWith({ waitRemote: true });
    expect(saveDeferredRouteChoice).toHaveBeenCalledTimes(1);
  });

  // unit: picking a route in an archived task stages it for the next send, which restores
  // the task first; only a deleted or missing task is refused (#15910).
  it('stages a route for an archived task and refuses only a deleted or missing one', async () => {
    const sampleRoute = route('order');
    modelGroupStore.writeModelGroupsConfig({ routes: [sampleRoute] });
    let target: { status: 'active' | 'archived' | 'deleted'; agentKind: 'codex'; providerId: string; model: string } | null =
      { status: 'archived', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' };
    const saveDeferredRouteChoice = vi.fn(async () => {});
    const handlers = createModelGroupHandlers({
      runtime: () => ({ refreshAutoModelGroupRoutes: vi.fn(async () => {}) }) as never,
      isDeviceLink: () => false,
      deviceLinkOrigin: () => undefined,
      readSessionTarget: async () => target,
      saveDeferredRouteChoice,
      routeNotePorts: {} as never,
    });
    const stage = () => handlers.bindSession({
      sessionId: 'archived-s1', selection: { type: 'route', id: sampleRoute.id }, deferSelection: {},
    });

    await expect(stage()).resolves.toEqual({ deferred: true });
    expect(saveDeferredRouteChoice).toHaveBeenCalledExactlyOnceWith('archived-s1', { type: 'route', id: sampleRoute.id }, {});

    target = { status: 'deleted', agentKind: 'codex', providerId: 'acct-a', model: 'gpt' };
    await expect(stage()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    target = null;
    await expect(stage()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(saveDeferredRouteChoice).toHaveBeenCalledTimes(1);
  });
});

describe('evaluateModelGroupBeforeSend', () => {
  const turnDeps = (overrides: Parameters<typeof deps>[0] = {}) => {
    const base = deps(overrides);
    return {
      readBinding: base.readBinding,
      config: base.config,
      candidateFacts: base.candidateFacts,
      now: base.now,
    };
  };

  it('switches before send when the bound source is exhausted or unavailable (preflight)', async () => {
    const decision = await evaluateModelGroupBeforeSend(turnDeps(), 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
    }, { hasImages: false });
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      crossEngine: false,
      target: { agentKind: 'codex', providerId: 'acct-b', model: 'gpt' },
    });
  });

  it('switches to a vision-capable source on an image turn when current source lacks vision', async () => {
    const d = turnDeps({
      facts: [
        { ...fact('A', used(10)), acceptsImage: false },
        { ...fact('A', used(10)), acceptsImage: false },
        { ...fact('Claude', used(10)), acceptsImage: true },
        { ...fact('B', used(10)), acceptsImage: true },
      ],
    });
    const decision = await evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
    }, { hasImages: true });
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'image-input',
      crossEngine: false,
      target: { providerId: 'acct-b', model: 'gpt' },
    });
  });

  // §4.4 久置重选(2026-11-29 用户裁决)：原来源能用就一直留着；只有放了很久且上下文已经很长才重看，且只在明显更好时换。
  const WINDOW = 200_000;
  const HEAVY = 150_000;
  const sized = (f: ModelGroupCandidateFacts): ModelGroupCandidateFacts => ({ ...f, contextWindow: WINDOW });

  it('keeps a continuing task on its source until it is both long idle and context-heavy', async () => {
    const d = turnDeps({
      config: { routes: [route('headroom')] },
      facts: [fact('A', used(80)), fact('A', used(80)), fact('Claude', used(30)), fact('B', used(10))].map(sized),
    });
    const at = (idleMs: number, contextTokens: number) => evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      lastTurnEndedAt: NOW - idleMs, contextTokens,
    }, { hasImages: false });
    expect(await at(30 * 60_000, HEAVY)).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await at(5 * HOUR, HEAVY)).toEqual({ action: 'keep', reason: 'cache-warm' });
    // 放了一天多但上下文不长：不值得换。
    expect(await at(25 * HOUR, 20_000)).toEqual({ action: 'keep', reason: 'cache-warm' });
    // 放了一天多、上下文已占窗口大半：余量明显更多的来源接手。
    expect(await at(25 * HOUR, HEAVY)).toMatchObject({
      action: 'switch',
      cause: 'cache-expired',
      target: { providerId: 'acct-b' },
    });
  });

  // 回归：「自动」选法两个来源读不到额度、分数打平时，隔 10 分钟发消息被软轮转挪到另一台电脑的插件引擎。
  it.each(['expiring', 'rotate', 'weighted', 'drain'] as const)(
    'never rotates a continuing task away from an equally good source (%s)',
    async (strategy) => {
      const local: ModelGroupCandidate = { agentKind: 'cc', providerId: 'relay', model: 'opus' };
      const sameSeat: ModelGroupCandidate = { agentKind: 'cc', providerId: 'relay-2', model: 'opus' };
      const remote: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini', agentDeviceId: 'dev-2' };
      const d = turnDeps({
        config: { routes: [{ id: 'r1', name: '主力', strategy, candidates: [local, remote, sameSeat] }] },
        facts: [
          sized(fact('Relay', null)),
          { ...fact('Antigravity', null), contextWindow: 256_000 },
          { ...fact('Relay 2', null), contextWindow: 256_000 },
        ],
        pickedKey: modelGroupCandidateKey(local),
      });
      for (const idleMs of [10 * 60_000, 30 * HOUR]) {
        expect(await evaluateModelGroupBeforeSend(d, 's1', {
          source: 'desktop', agentKind: 'cc', providerId: 'relay', model: 'opus',
          // §4.4 regression: a 184k native thread on a 200k source can stay even without 10% headroom.
          sdkSessionId: 'thread', lastTurnEndedAt: NOW - idleMs, contextTokens: 184_000,
        }, { hasImages: false })).toMatchObject({ action: 'keep' });
      }
    },
  );

  // §4.4 unit regression through the send evaluator. The equal-quota test above misses the case
  // where a busy source qualifies for a switch but an idle source with no quota gain wins.
  it.each([
    { bestUsed: 89, idleUsed: 95 },
    { bestUsed: 10, idleUsed: 12 },
  ])('picks the quota winner despite concurrent work ($bestUsed% used)', async ({ bestUsed, idleUsed }) => {
    const d = turnDeps({
      config: { routes: [{ ...route('expiring'), candidates: [CANDIDATES[0], CANDIDATES[2], CANDIDATES[3]] }] },
      facts: [
        { ...sized(fact('A', used(95))), running: 1 },
        { ...sized(fact('Claude', used(bestUsed))), running: 4 },
        sized(fact('B', used(idleUsed))),
      ],
    });
    expect(await evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      lastTurnEndedAt: NOW - 25 * HOUR, contextTokens: HEAVY,
    }, { hasImages: false })).toMatchObject({
      action: 'switch', cause: 'cache-expired', target: { providerId: 'anthropic' },
    });
  });

  it('changes engine on a long idle only when the context is already heavy', async () => {
    const claude = CANDIDATES[2];
    const d = turnDeps({
      config: { routes: [{ id: 'r1', name: '主力', strategy: 'order', candidates: [claude, CANDIDATES[0]] }] },
      facts: [fact('Claude', used(10)), fact('A', used(10))].map(sized),
    });
    const at = (idleMs: number, contextTokens: number) => evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      lastTurnEndedAt: NOW - idleMs, contextTokens,
    }, { hasImages: false });
    expect(await at(3 * 24 * HOUR, 30_000)).toMatchObject({ action: 'keep' });
    expect(await at(25 * HOUR, HEAVY)).toMatchObject({
      action: 'switch', cause: 'cache-expired', crossEngine: true, target: { providerId: 'anthropic' },
    });
  });

  it('prefers a candidate whose contextWindow fits current contextTokens', async () => {
    const d = turnDeps({
      facts: [
        { ...fact('A', used(100)), contextWindow: 200_000 },
        { ...fact('A', used(100)), contextWindow: 200_000 },
        { ...fact('Claude', used(10)), contextWindow: 200_000 },
        { ...fact('B', used(10)), contextWindow: 64_000 },
      ],
    });
    const decision = await evaluateModelGroupBeforeSend(d, 's1', {
      source: 'desktop', agentKind: 'codex', providerId: 'acct-a', model: 'gpt',
      contextTokens: 100_000,
    }, { hasImages: false });
    // Should prefer Claude (200k window fits 100k context) over B (64k window doesn't fit)
    expect(decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      target: { providerId: 'anthropic' },
    });
  });

  // 2026-11-28 回归：本机多账号拆平后，账号 1 撞配额时能从 DB 会话行（无 accountId 列）匹配账号后缀绑定，
  // 并直接提议/切换到同供应商下的账号 2，不再把同 providerId 的其余账号一并判成同一份已满配额。
  it('fails over from an exhausted flat local account to the sibling account on the same provider', async () => {
    const flatRoute: ModelGroupRoute = {
      id: 'src:openai-gpt',
      name: 'GPT-6.2',
      strategy: 'order',
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [
        { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2' },
        { agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2' },
      ],
    };
    const pickedAccount1 = modelGroupCandidateKey({
      agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2',
    });
    const offer = await computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: 'src:openai-gpt' }, pickedKey: pickedAccount1, at: NOW }),
      readSession: async () => ({ source: 'desktop', agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2' }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [flatRoute] }),
      candidateFacts: async () => [
        { available: true, modelName: 'GPT-6.2', sourceName: 'OpenAI · first@example.com', windows: [{ usedPercent: 100, resetAtMs: NOW + 60_000, windowMs: 18_000_000 }] },
        { available: true, modelName: 'GPT-6.2', sourceName: 'OpenAI · second@example.com', windows: [{ usedPercent: 15, resetAtMs: NOW + 60_000, windowMs: 18_000_000 }] },
      ],
      now: () => NOW,
    }, 's-flat-1');
    expect(offer).toMatchObject({
      providerId: 'openai',
      accountId: 'second',
      sourceName: 'OpenAI · second@example.com',
      crossEngine: false,
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：runModelGroupBeforeSend + evaluateModelGroupBeforeSend；非定时发送遇到未恢复的
  //   离线 scheduledModelBaseline 时，须以基线身份评估绑定的智能路由、按物理 DB 行判定同/跨引擎切换路径并退场基线；
  //   定时运行与无可用替代时仍保持原跳过语义。
  // - Bug／规则依据：2026-12-06 任务「个人版」线上复现——restoreBeforeSend 因 Mac mini 离线延迟后，
  //   applyTurnRouting 见到 row.scheduledModelBaseline 直接早退，既不换源又静默使用定时临时模型。
  // - 现有覆盖缺口：既有测试仅覆盖 scheduled=true 或 deferred choice，未覆盖普通发送的未恢复基线换源与同/跨引擎分流。
  // - 最小失败输入：物理行 codex/xd/auto/null，scheduledModelBaseline 为离线远程 cc/anthropic/claude-opus/mac-mini，绑定路由含在线本地候选。
  // - tier：unit。
  it.each([
    {
      name: 'same-engine relative to temporary DB row (local codex target)',
      target: { agentKind: 'codex' as const, providerId: 'acct-b', model: 'gpt', agentDeviceId: null },
      expectCross: false,
    },
    {
      name: 'cross-engine relative to temporary DB row (local cc target)',
      target: { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: null },
      expectCross: true,
    },
    {
      name: 'same-engine route escalated to a bounded handoff',
      target: { agentKind: 'codex' as const, providerId: 'acct-b', model: 'gpt', agentDeviceId: null },
      expectCross: false,
      requiresWindowConfirmation: true,
    },
  ])('recovers an un-restored offline scheduledModelBaseline through its bound route ($name)', async (example) => {
    const sid = `sched-baseline-recover-${example.expectCross ? 'cross' : 'same'}`;
    const offlineRemote = {
      agentKind: 'cc' as const,
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: 'offline-mac',
    };
    const rawBaseline = JSON.stringify({
      scopeId: 'sched-run-1',
      agentKind: 'claude-code',
      agentDeviceId: 'offline-mac',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: true,
      permissionMode: 'bypassPermissions',
    });
    bindModelGroupSession(sid, { type: 'route', id: 'r-work' }, modelGroupCandidateKey(offlineRemote), NOW);

    const route: ModelGroupRoute = {
      id: 'r-work',
      name: '工作主力',
      strategy: 'order',
      candidates: [
        offlineRemote,
        {
          agentKind: example.target.agentKind,
          providerId: example.target.providerId,
          model: example.target.model,
        },
      ],
    };
    const evaluateTurnRouting: RunModelGroupBeforeSendPorts['evaluateTurnRouting'] = (id, current, turn) =>
      evaluateModelGroupBeforeSend({
        readBinding: () => ({
          selection: { type: 'route', id: 'r-work' },
          pickedKey: modelGroupCandidateKey(offlineRemote),
          at: NOW,
        }),
        config: () => ({ routes: [route] }),
        candidateFacts: async () => [
          { available: false, modelName: 'Claude Opus 5.5', sourceName: 'Anthropic · Mac mini', windows: [] },
          { available: true, modelName: example.target.model, sourceName: 'Local', windows: [] },
        ],
        now: () => NOW,
      }, id, current, turn);

    const tempRow: RunModelGroupBeforeSendSessionRow = {
      source: 'desktop',
      agentKind: 'codex',
      providerId: 'xd',
      model: 'auto',
      effort: 'low',
      fastMode: false,
      agentDeviceId: null,
      scheduledModelBaseline: rawBaseline,
      permissionMode: 'default',
    };

    const applySameEngineRoute = vi.fn(async () => example.requiresWindowConfirmation
      ? { contextWindowConfirmationRequired: 100_000 }
      : {});
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const retireScheduledBaseline = vi.fn(async () => true);

    // Scheduled runs still skip while an override baseline is active.
    const scheduledResult = await runModelGroupBeforeSend({
      readSession: async () => tempRow,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch,
      retireScheduledBaseline,
    }, sid, { scheduled: true });
    expect(scheduledResult).toEqual({ switched: false });
    expect(retireScheduledBaseline).not.toHaveBeenCalled();

    // Non-scheduled user send evaluates against the offline baseline, dispatches via the path
    // matching the live DB row, and retires the stale baseline once switched.
    const recovered = await runModelGroupBeforeSend({
      readSession: async () => tempRow,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch,
      retireScheduledBaseline,
    }, sid, { scheduled: false });

    expect(recovered.switched).toBe(true);
    if (example.expectCross || example.requiresWindowConfirmation) {
      expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({
        targetAgentKind: example.expectCross ? 'claude-code' : 'codex',
        providerId: example.target.providerId,
        model: example.target.model,
        agentDeviceId: null,
        effort: 'high',
        fastMode: true,
      }));
    } else {
      expect(performCrossSwitch).not.toHaveBeenCalled();
    }
    if (example.expectCross) {
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    } else {
      expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
        providerId: example.target.providerId,
        model: example.target.model,
        effort: 'high',
        fastMode: true,
      }));
    }
    expect(retireScheduledBaseline).toHaveBeenCalledWith(sid, rawBaseline, {
      agentKind: example.target.agentKind,
      providerId: example.target.providerId,
      model: example.target.model,
      agentDeviceId: null,
    });
  });

  it('keeps scheduledModelBaseline untouched when no alternative candidate is available', async () => {
    const sid = 'sched-baseline-no-alt';
    const rawBaseline = JSON.stringify({
      scopeId: 'sched-run-2',
      agentKind: 'claude-code',
      agentDeviceId: 'offline-mac',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
    });
    const retireScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'codex',
        providerId: 'xd',
        model: 'auto',
        agentDeviceId: null,
        scheduledModelBaseline: rawBaseline,
      }),
      evaluateTurnRouting: async () => ({ action: 'keep', reason: 'unbound' }),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      retireScheduledBaseline,
    }, sid, { scheduled: false });
    expect(result).toEqual({ switched: false });
    expect(retireScheduledBaseline).not.toHaveBeenCalled();
  });
});
