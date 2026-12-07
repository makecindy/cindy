import { getPluginToolUi } from '@cindy/plugin-protocol';
import { describe, expect, it, vi } from 'vitest';

import {
  validateGhostManifest,
  getApprovedGhostHostUi,
  type GhostInstallApproval,
  type GhostManifest,
  type InstalledGhost,
} from '../../../shared/ghost.js';
import { evaluateGhostInstallConsent } from '../../../shared/ghostInstallConsent.js';
import {
  abortAllGhostInstallConsentPrompts,
  assertGhostEngineInterruptionConsent,
  assertGhostInstallConsent,
  confirmedControlPoints,
  confirmedAutoTools,
  confirmedCindyModelActions,
  confirmedHarnesses,
  confirmedFileOpenerExtensions,
  confirmedFileOpenerView,
  confirmedRuntimeDefaultOn,
  confirmedTaskCapability,
  confirmedUiCapability,
  type GhostInstallConsentPrompt,
  isGhostInstallConsentRequiredError,
  obtainGhostInstallConsent,
  trackGhostInstallConsentPrompt,
  verifyGhostPackageApproval,
} from '../ghostInstallConsent.js';
import {
  resetPluginEngineSessionsForTests,
  trackPluginEngineSession,
} from '../pluginHarnesses.js';

function manifest(hosts: string[], version = '1.0.0'): GhostManifest {
  const result = validateGhostManifest({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'weather-chip',
    name: 'Weather',
    version,
    kind: 'chip',
    entry: 'main.js',
    network: { hosts },
  });
  if (!result.ok) throw new Error('invalid fixture');
  return result.manifest;
}

function installed(
  base: GhostManifest,
  approval: GhostInstallApproval = {
    state: 'approved',
    revision: '00000000-0000-4000-8000-000000000001',
  },
): InstalledGhost {
  return {
    manifest: base,
    dir: '/userData/cindy-brain/weather-chip',
    enabled: true,
    approval,
  };
}

const userPrompt = (answer: boolean | Error) =>
  vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });

const reviewedDigest = 'a'.repeat(64);

// Unit: an ordinary update must confirm inheritance, but the existing verified
// server-default exemption must still install it without any new approval path.
it('keeps existing install policies when Node environment inheritance is enabled', async () => {
  const node = { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' as const };
  const previous = installed({ ...manifest(['api.weather.test']), node });
  const next: GhostManifest = { ...previous.manifest, node: { ...node, inheritEnv: true } };
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'market' }, previous, next, reviewedDigest);
  expect(decision.mode).toBe('confirmed');
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update',
    added: [expect.objectContaining({ key: 'node:inherit-env' })] });
  await expect(obtainGhostInstallConsent({ mode: 'automatic' }, previous, next, reviewedDigest))
    .rejects.toSatisfy(isGhostInstallConsentRequiredError);
  const exempt = await obtainGhostInstallConsent({ mode: 'exempt', reason: 'server-default-install' }, previous, next, reviewedDigest);
  expect(exempt).toEqual({ mode: 'exempt', reason: 'server-default-install' });
  expect(() => assertGhostInstallConsent(exempt, previous, next, reviewedDigest)).not.toThrow();
});

// Unit: no supplementary grant for the same installed version; actual updates
// still show changed Host declarations through ordinary install/update consent.
it('uses the installed Host declarations without re-confirming the same version', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), mcpApps: {
    ui: { resources: [{ uri: 'ui://workspace', file: 'ui/workspace.html' }], tools: {} },
    host: { views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://workspace' }], capabilities: ['context'] },
  } };
  const old = { ...installed(next), uiCapabilityApproved: true as const };
  expect(getApprovedGhostHostUi(old)).toMatchObject({ views: [{ id: 'workspace' }], capabilities: ['context'] });
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file' }, old, next, reviewedDigest);
  expect(prompt).not.toHaveBeenCalled();
  expect(decision.mode).toBe('unprompted');
});

// Unit: the install preview uses real permission projection. Mixed declarations
// catch silent omissions among the fixed risks and blanket warnings on read-only capabilities.
it('shows only the fixed grants that allow serious actions in a mixed install', () => {
  const next: GhostManifest = {
    ...manifest(['api.weather.test']),
    fs: true,
    liveScreen: true,
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', lifecycle: 'resident', entries: ['engine.js'] },
    harnesses: [{ id: 'engine', name: 'Engine', protocol: 'acp', entry: 'engine.js' }],
    browserExtension: {
      protocol: 'cindy-browser-extension/3', extensionIds: ['a'.repeat(32)], pageControl: true,
      nativeHost: { name: 'com.example.app', binary: 'native-host' },
    },
    agent: {
      tasks: true, targets: true, background: true, companions: true,
      hostTools: ['terminal', 'ssh', 'files', 'computer', 'browser', 'control', 'settings', 'scheduler', 'history', 'handoff'],
    },
    tools: [{ name: 'inspect', description: 'Inspect weather', approval: 'auto' }],
    mail: true, mailReader: { tool: 'inspect', hosts: ['api.weather.test'], markRead: true },
    subscribe: { topics: ['message', 'tool-execution'], hooks: [
      'will-start-task', 'will-start-turn', 'will-model-request', 'will-schedule-run', 'will-routine-run', 'will-user-message',
      'will-assistant-message', 'will-tool-call', 'did-tool-result',
    ] },
    systemPrompt: [{ id: 'style', scope: 'selected-task', order: 1, text: 'Keep headings short.' }],
  };
  expect(evaluateGhostInstallConsent(null, next)?.risks?.map(risk => risk.permission.key).sort()).toEqual([
    'agent:host-tools:browser', 'agent:host-tools:computer', 'agent:host-tools:control', 'agent:host-tools:files',
    'agent:host-tools:scheduler', 'agent:host-tools:settings', 'agent:host-tools:ssh', 'agent:host-tools:terminal',
    'browser-extension', 'browser-native-host:com.example.app', 'harnesses', 'node:execute', 'node:resident',
  ]);
});

// Unit: plugin-owned task creation has a write-capable permission override even without target dispatch.
it('warns about plugin-selected full access on task creation when the host has no plugin task settings', () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), agent: { tasks: true }, showTaskPreferences: false };
  expect(evaluateGhostInstallConsent(null, next)?.risks).toMatchObject([
    { permission: { key: 'agent:tasks' }, consequence: 'unrestrictedTasks' },
  ]);
  expect(evaluateGhostInstallConsent(null, { ...next, showTaskPreferences: true })?.risks ?? []).toEqual([]);
});

it('includes verified UI presentation only in the confirmation request', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), description: 'Insert saved prompts into a draft.', mcpApps: {
    ui: { resources: [{ uri: 'ui://append', file: 'append.html' }], tools: {} },
    host: { views: [{ id: 'append', title: 'Append', resourceUri: 'ui://append', scope: 'task' }],
      contributions: [{ id: 'append', title: 'Append', position: 'composer.header', composerAction: 'inline', view: 'append' }],
      capabilities: ['draft'] },
  } };
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file' }, null, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts.summary).toBe('Insert saved prompts into a draft.');
  expect(prompt.mock.calls[0][0].facts.uiPresentation?.next).toEqual({
    conversationPage: false, inlineButtons: [{ id: 'append', position: 'composer.header' }], backingViews: ['append'],
  });
  expect(() => assertGhostInstallConsent(decision, null, next, reviewedDigest)).not.toThrow();
});

it('describes the new version and distinguishes retained risk from new grants', async () => {
  const node = { entry: 'worker.js', protocol: 'json-rpc-stdio' as const };
  const before: GhostManifest = { ...manifest(['api.weather.test']), fs: true, node };
  const next: GhostManifest = { ...before, version: '2.0.0', releaseNotes: 'Starts the helper in the background.',
    node: { ...node, lifecycle: 'resident' } };
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file' }, installed(before), next, reviewedDigest);
  const facts = prompt.mock.calls[0][0].facts;
  expect(facts.summary).toBe('Starts the helper in the background.');
  expect(facts.risks).toMatchObject([
    { permission: { key: 'node:resident' }, consequence: 'residentProgram' },
    { permission: { key: 'node:execute' }, consequence: 'localProgram', retained: true },
  ]);
  expect(facts.kind === 'update' && facts.added.map(item => item.key)).toEqual(['node:resident']);
});

// Unit: adding a binding extends the consequence of an existing native grant.
it('surfaces a newly shared credential with the native program warning on update', () => {
  const before: GhostManifest = { ...manifest(['api.weather.test']), node: { entry: 'worker.js', protocol: 'json-rpc-stdio' } };
  const next: GhostManifest = { ...before, version: '2.0.0', node: {
    ...before.node!, secretBindings: [{ key: 'service_key', label: 'Service key', methods: ['render'] }],
  } };
  const facts = evaluateGhostInstallConsent(installed(before), next);
  expect(facts?.risks).toEqual([
    expect.objectContaining({
      permission: expect.objectContaining({ key: 'node:execute' }),
      consequence: 'localProgram',
      credentialNames: ['Service key'],
    }),
  ]);
  expect(facts?.risks?.[0]?.retained).toBeUndefined();
});

it('keeps unsupported Host UI capabilities inert while projecting installed resources', () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), mcpApps: {
    ui: { resources: [{ uri: 'ui://one', file: 'one.html' }, { uri: 'ui://two', file: 'two.html' }], tools: {} },
    host: { views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://one' }], capabilities: ['context', 'future-capability'] },
  } };
  const old = installed(next);
  expect(getApprovedGhostHostUi(old)?.capabilities).toEqual(['context']);
  const changed = { ...next, mcpApps: { ...next.mcpApps as object, host: {
    views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://two' }], capabilities: ['context', 'future-capability'],
  } } };
  expect(getApprovedGhostHostUi({ ...old, manifest: changed })?.views).toMatchObject([{ resourceUri: 'ui://two' }]);
});

// Unit: legacy page approval may be absent, but it must not erase the installed
// Host baseline and turn a subsequent update into supplementary Host consent.
it('does not re-request Host declarations when only legacy pages lack approval', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), mcpApps: {
    ui: { resources: [{ uri: 'ui://workspace', file: 'ui/workspace.html' }], tools: {} },
    host: { views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://workspace' }], capabilities: ['draft'] },
  } };
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file' }, installed(next), next, reviewedDigest);
  expect(prompt).toHaveBeenCalledOnce();
  const facts = prompt.mock.calls[0][0].facts;
  expect(facts.kind).toBe('update');
  expect(facts.kind === 'update' && facts.added.map(item => item.key)).toEqual(['ui:pages']);
});
// Contract: the Host grants auto tools only when the exact tool permission was shown.
// A predeclared auto tool with no receipt grant is the minimal old-Host input (unit).
it('grants only auto tools included in the install or update confirmation', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']),
    tools: [{ name: 'read', description: 'Read', approval: 'auto' }] };
  const old = installed(next);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt: userPrompt(true),
    initiator: 'user', origin: 'market' }, old, next, reviewedDigest);
  expect(confirmedAutoTools(decision, old, next)).toEqual(['read']);
  expect(confirmedAutoTools({ mode: 'unprompted' }, old, next)).toEqual([]);
  expect(confirmedAutoTools({ mode: 'exempt', reason: 'server-default-install' }, null, next)).toEqual(['read']);
});
// A change of source needs account-impact consent even without new permissions.
it('forces a source-change confirmation and pins it to the receiver receipt', async () => {
  const next = manifest(['api.weather.test']), old = installed(next), prompt = userPrompt(true);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'agent', origin: 'forge', force: true,
    target: { namespace: null, sourceChanged: true, otherCopies: 1 } }, old, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ target: { namespace: null, sourceChanged: true, otherCopies: 1 }, facts: expect.objectContaining({ kind: 'update', added: expect.arrayContaining([expect.objectContaining({ kind: 'network' })]) }) }));
  assertGhostInstallConsent(decision, old, next, reviewedDigest);
  expect(() => assertGhostInstallConsent(decision, installed(next, { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' }), next, reviewedDigest)).toThrow();
  await expect(obtainGhostInstallConsent({ mode: 'prompt', prompt: userPrompt(false), initiator: 'agent', origin: 'forge', force: true,
    target: { namespace: null, sourceChanged: true, otherCopies: 1 } }, old, next, reviewedDigest)).rejects.toThrow('用户取消了插件更新');
});
// Codex P1 on PR #12731: a confirmed custom-market source switch archives the old instance, so no approval is
// inherited. Unit, real consent helpers: the switch confirmation shows the new source's full permissions (install
// facts), the lock-time check still binds the actual receiver, and every grant follows those same facts. Before this
// change the facts were the update diff (added: []), so tasks and pages already approved for the old source were lost.
it('shows a source switch like a first install and grants what it showed, still pinned to the receiver', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), agent: { tasks: true as const }, subscribe: {
    hooks: ['will-model-request', 'did-tool-result'], defaultOn: true as const }, mcpApps: {
    ui: { resources: [{ uri: 'ui://workspace', file: 'ui/workspace.html' }], tools: {} },
  } };
  // The old source already had default-on; the switch still needs it re-granted and must not read
  // that prior approval as "nothing new" (unit, real consent helpers).
  const old = { ...installed(next), approvedRuntimeDefaultOn: true }, prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'custom-market',
    force: true, freshGrant: true, originSourceChanged: true }, old, next, reviewedDigest);
  const facts = prompt.mock.calls[0][0].facts;
  expect(facts.kind).toBe('install');
  expect(facts.kind === 'install' && facts.permissions.map(item => item.key)).toEqual(expect.arrayContaining(['agent:tasks', 'ui:pages', 'runtime-default-on']));
  assertGhostInstallConsent(decision, old, next, reviewedDigest);
  expect(() => assertGhostInstallConsent(decision, installed(next, { state: 'approved', revision: '00000000-0000-4000-8000-000000000002' }), next, reviewedDigest)).toThrow();
  expect(confirmedTaskCapability(decision, old, next)).toBe(true);
  expect(confirmedUiCapability(decision, old, next)).toBe(true);
  expect(confirmedRuntimeDefaultOn(decision, old, next)).toBe(true);
  // The same confirmation without the switch is the ordinary update: nothing new to grant.
  const update = await obtainGhostInstallConsent({ mode: 'prompt', prompt: userPrompt(true), initiator: 'user',
    origin: 'custom-market', force: true }, old, next, reviewedDigest);
  expect(confirmedTaskCapability(update, old, next)).toBeUndefined();
  expect(confirmedRuntimeDefaultOn(update, old, next)).toBe(false);
});
it('records tasks only when that capability was included in explicit install/update consent', async () => {
  const next = {...manifest(['api.weather.test']),agent:{tasks:true as const}};
  const policy = {mode:'prompt' as const,prompt:userPrompt(true),initiator:'user' as const,origin:'market' as const};
  const decision = await obtainGhostInstallConsent(policy,null,next,reviewedDigest);
  assertGhostInstallConsent(decision,null,next,reviewedDigest);
  expect(confirmedTaskCapability(decision,null,next)).toBe(true);
  expect(confirmedTaskCapability({mode:'exempt',reason:'server-default-install'},null,next)).toBeUndefined();
  expect(confirmedTaskCapability({mode:'unprompted'},null,next)).toBeUndefined();
  const old = installed(next);
  const expanded = {...next,network:{hosts:['api.weather.test','other.test']}};
  const unrelated = await obtainGhostInstallConsent(policy,old,expanded,reviewedDigest);
  assertGhostInstallConsent(unrelated,old,expanded,reviewedDigest);
  expect(confirmedTaskCapability(unrelated,old,expanded)).toBeUndefined();
});
// Rule (control points, 2026-10-31): a plugin that declared a point before this Host knew it must
// not gain it silently on upgrade; the next update re-shows it. Existing cases cover only tasks/ui.
it('records control points only when shown, and re-shows declared points the user never approved', async () => {
  const point = 'will-schedule-run' as const;
  const next = {...manifest(['api.weather.test']),slots:['network','subscribe'],subscribe:{hooks:[point]}} as GhostManifest;
  const policy = {mode:'prompt' as const,prompt:userPrompt(true),initiator:'user' as const,origin:'market' as const};
  const fresh = await obtainGhostInstallConsent(policy,null,next,reviewedDigest);
  expect(confirmedControlPoints(fresh,null,next)).toEqual([point]);
  expect(confirmedControlPoints({mode:'unprompted'},null,next)).toEqual([]);
  // Same manifest, installed by an older Host: the point was never shown, so the update prompts for it.
  const preDeclared = installed(next);
  const update = await obtainGhostInstallConsent(policy,preDeclared,next,reviewedDigest);
  expect(update).toMatchObject({mode:'confirmed'});
  expect(confirmedControlPoints(update,preDeclared,next)).toEqual([point]);
  // Already approved: nothing new to confirm.
  const approvedBefore = {...installed(next),approvedControlPoints:[point]};
  expect(await obtainGhostInstallConsent(policy,approvedBefore,next,reviewedDigest)).toEqual({mode:'unprompted'});
});
// Unit: formerly unknown model declarations stay unapproved until their exact permission rows are confirmed.
it('requires confirmation for predeclared model APIs without re-confirming existing capabilities', async () => {
  const next = { ...manifest(['api.example.test']), cindy: { image: ['generate'], models: ['rerank'] } } as GhostManifest;
  const old = installed(next);
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const decision = await obtainGhostInstallConsent(policy, old, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update', added: [{ key: 'cindy:models.rerank' }] });
  expect(confirmedCindyModelActions(decision, old, next)).toEqual(['rerank']);
  expect(confirmedCindyModelActions({ mode: 'unprompted' }, old, next)).toEqual([]);
  expect(await obtainGhostInstallConsent(policy, { ...old, approvedCindyModelActions: ['rerank'] }, next, reviewedDigest))
    .toEqual({ mode: 'unprompted' });
});
/*
 * 测试价值
 * - 生产入口与可观察结果：obtainGhostInstallConsent 弹出的确认事实（install permissions / update added）
 *   与 confirmedHarnesses 写入 receipt 的批准 id。
 * - Bug／规则依据：plugin-security-and-authoring.md §3.1（独立 key，更新新增即「权限变多」）与 §5 红线
 *   （Host 认识字段前就声明的引擎不得随升级静默生效）；docs/plans/acp-plugin-bridge.md 第二节。
 * - 现有覆盖缺口：控制节点 / 模型 API 已有同类用例，执行引擎是新权限项。
 * - 最小失败输入：同一份声明 harnesses 的 manifest，已装实例 receipt 没有 approvedHarnesses。
 * - tier：unit。实测耗时：随本文件整体约 1s。
 */
it('asks for task engines as their own permission and records only the engines the user saw', async () => {
  const withNode = (harnesses: unknown[]) => {
    const result = validateGhostManifest({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'weather-chip', name: 'Weather',
      version: '1.0.0', entry: 'main.js', node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] }, harnesses });
    if (!result.ok) throw new Error(result.reason);
    return result.manifest;
  };
  const dsh = { id: 'dsh', name: 'DeepSeek Harness', protocol: 'acp', entry: 'engine.js' };
  const next = withNode([dsh]);
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const fresh = await obtainGhostInstallConsent(policy, null, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'install',
    permissions: expect.arrayContaining([expect.objectContaining({ key: 'harnesses', labelArgs: expect.objectContaining({ names: 'DeepSeek Harness' }) })]) });
  expect(confirmedHarnesses(fresh, null, next)).toEqual(['dsh']);
  expect(confirmedHarnesses({ mode: 'unprompted' }, null, next)).toEqual([]);
  expect(confirmedHarnesses({ mode: 'exempt', reason: 'server-default-install' }, null, next)).toEqual(['dsh']);
  // Installed by a Host that did not know `harnesses`: the next update shows the engine as new.
  const preDeclared = installed(next);
  prompt.mockClear();
  const upgrade = await obtainGhostInstallConsent(policy, preDeclared, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update', added: [expect.objectContaining({ key: 'harnesses' })] });
  expect(confirmedHarnesses(upgrade, preDeclared, next)).toEqual(['dsh']);
  // Approved before: an identical update needs nothing, an added engine counts as more permissions.
  const approved = { ...installed(next), approvedHarnesses: ['dsh'] };
  expect(await obtainGhostInstallConsent(policy, approved, next, reviewedDigest)).toEqual({ mode: 'unprompted' });
  // #14887 (unit): replacing the market package with the same engine must ask again.
  prompt.mockClear();
  const local = { ...next, version: '1.1.0' };
  const replacement = await obtainGhostInstallConsent({ ...policy, origin: 'local-file', force: true,
    target: { namespace: null, sourceChanged: true, otherCopies: 0 } }, approved, local, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update', previousVersion: '1.0.0', version: '1.1.0',
    added: expect.arrayContaining([expect.objectContaining({ key: 'harnesses' })]) });
  assertGhostInstallConsent(replacement, approved, local, reviewedDigest);
  expect(confirmedHarnesses(replacement, approved, local)).toEqual(['dsh']);
  const grown = withNode([dsh, { ...dsh, id: 'dsh-fast', name: 'DeepSeek Fast' }]);
  await expect(obtainGhostInstallConsent({ mode: 'automatic' }, approved, grown, reviewedDigest)).rejects.toSatisfy(isGhostInstallConsentRequiredError);
  // An engine whose protocol this Host cannot run is kept as data and asks for nothing.
  const inactive = withNode([{ ...dsh, protocol: 'acp/2' }]);
  expect(confirmedHarnesses(await obtainGhostInstallConsent({ ...policy, prompt: userPrompt(true) }, null, inactive, reviewedDigest), null, inactive)).toEqual([]);
});

/*
 * 测试价值
 * - 生产入口与可观察结果：obtainGhostInstallConsent 把 `subscribe.defaultOn`（对本机所有任务生效）单列成一项权限，
 *   confirmedRuntimeDefaultOn 只在用户看到并同意后写入 receipt。
 * - Bug／规则依据：plugin-security-and-authoring.md §3.1（独立 key）与 §5 红线（Host 认识字段前就声明的不得随升级静默生效）。
 * - 现有覆盖缺口：默认生效是新权限项，与执行引擎同一类先例。
 * - 最小失败输入：同一份声明 defaultOn 的 manifest，已装实例 receipt 没有同意标记。
 * - tier：unit。实测耗时：随本文件整体约 1s。
 */
it('asks once whether a pure optimisation plugin applies to every task, and records only what the user saw', async () => {
  const fold = () => {
    const result = validateGhostManifest({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'tool-fold', name: 'Tool Fold',
      version: '1.0.0', entry: 'main.js', subscribe: { hooks: ['will-model-request', 'did-tool-result'], defaultOn: true } });
    if (!result.ok) throw new Error(result.reason);
    return result.manifest;
  };
  const next = fold();
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const fresh = await obtainGhostInstallConsent(policy, null, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'install',
    permissions: expect.arrayContaining([expect.objectContaining({ key: 'runtime-default-on' })]) });
  expect(confirmedRuntimeDefaultOn(fresh, null, next)).toBe(true);
  expect(confirmedRuntimeDefaultOn({ mode: 'unprompted' }, null, next)).toBe(false);
  // 发行方不代批：服务端默认安装同样拿不到对「读取、改写本机每个任务请求」的知情同意。
  expect(confirmedRuntimeDefaultOn({ mode: 'exempt', reason: 'server-default-install' }, null, next)).toBe(false);
  // Installed by a Host that did not know `defaultOn`: the next update asks, it never takes effect silently.
  const preDeclared = installed(next);
  prompt.mockClear();
  const upgrade = await obtainGhostInstallConsent(policy, preDeclared, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update', added: [expect.objectContaining({ key: 'runtime-default-on' })] });
  expect(confirmedRuntimeDefaultOn(upgrade, preDeclared, next)).toBe(true);
  // Consent recorded before: an identical update needs nothing more.
  const approved = { ...installed(next), approvedRuntimeDefaultOn: true };
  expect(await obtainGhostInstallConsent(policy, approved, next, reviewedDigest)).toEqual({ mode: 'unprompted' });
});

// Unit regression through the install/update consent entry point. An older
// installation with a declaration but no grant must show the extensions.
it('requires consent for previously unknown file opener declarations', async () => {
  const next: GhostManifest = {
    ...manifest(['example.com']),
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio' },
    fileOpener: { extensions: ['.docx', '.xlsx'] },
  };
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const legacy = installed(next);
  const decision = await obtainGhostInstallConsent(policy, legacy, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update',
    added: [expect.objectContaining({ key: 'file-opener', detail: '.docx .xlsx' })] });
  expect(confirmedFileOpenerExtensions(decision, legacy, next)).toEqual(['.docx', '.xlsx']);
  const approved = { ...legacy, approvedFileOpenerExtensions: ['.docx', '.xlsx'] };
  const narrowed = { ...next, fileOpener: { extensions: ['.docx'] } };
  await expect(obtainGhostInstallConsent(policy, approved, narrowed, reviewedDigest))
    .resolves.toEqual({ mode: 'unprompted' });

  // Historical receipt that preserved an uninterpreted `fileOpener.view` (no `approvedFileOpenerView`)
  // must prompt on update before granting `approvedFileOpenerView`.
  const withView: GhostManifest = {
    ...next,
    mcpApps: {
      ui: { resources: [{ uri: 'ui://demo/studio', file: 'studio.html' }], tools: {} },
      host: { views: [{ id: 'studio', title: 'Studio', resourceUri: 'ui://demo/studio', scope: 'task' }] },
    },
    fileOpener: { extensions: ['.docx', '.xlsx'], view: 'studio' },
  };
  const legacyWithHistoricalView = {
    ...installed(withView),
    uiCapabilityApproved: true as const,
    approvedFileOpenerExtensions: ['.docx', '.xlsx'],
  };
  prompt.mockClear();
  const viewDecision = await obtainGhostInstallConsent(policy, legacyWithHistoricalView, withView, reviewedDigest);
  expect(prompt).toHaveBeenCalledOnce();
  expect(prompt.mock.calls[0][0].facts).toMatchObject({
    kind: 'update',
    added: [expect.objectContaining({
      key: 'file-opener',
      detailKey: 'fileOpenerViewDetail',
      detailArgs: { view: 'studio' },
      detail: '.docx .xlsx → studio',
    })],
  });
  expect(confirmedFileOpenerView(viewDecision, legacyWithHistoricalView, withView)).toBe('studio');
  const approvedWithView = { ...legacyWithHistoricalView, approvedFileOpenerView: 'studio' };
  await expect(obtainGhostInstallConsent(policy, approvedWithView, withView, reviewedDigest))
    .resolves.toEqual({ mode: 'unprompted' });
});

const replacedDigest = 'b'.repeat(64);

describe('obtainGhostInstallConsent', () => {
  it('prompts on first install and returns a confirmed decision', async () => {
    const prompt = userPrompt(true);
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt, initiator: 'user', origin: 'market' },
      null,
      manifest(['api.weather.test']),
      reviewedDigest,
    );
    expect(decision.mode).toBe('confirmed');
    expect(prompt).toHaveBeenCalledWith(
      expect.objectContaining({ initiator: 'user', origin: 'market', facts: expect.objectContaining({ kind: 'install' }) }),
    );
  });

  it('does not prompt for an update without new permissions', async () => {
    const prompt = userPrompt(true);
    await expect(
      obtainGhostInstallConsent(
        { mode: 'prompt', prompt, initiator: 'agent', origin: 'forge' },
        installed(manifest(['api.weather.test'])),
        manifest(['api.weather.test'], '1.1.0'),
        reviewedDigest,
      ),
    ).resolves.toEqual({ mode: 'unprompted' });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('cancels when the user declines and fails closed when no prompt can be shown', async () => {
    const policy = (answer: boolean | Error) =>
      ({ mode: 'prompt', prompt: userPrompt(answer), initiator: 'user', origin: 'local-file' }) as const;
    await expect(
      obtainGhostInstallConsent(policy(false), null, manifest(['api.weather.test']), reviewedDigest),
    ).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
    await expect(
      obtainGhostInstallConsent(
        policy(new Error('no window')),
        null,
        manifest(['api.weather.test']),
        reviewedDigest,
      ),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('never confirms on the user’s behalf for background updates', async () => {
    const error = await obtainGhostInstallConsent(
      { mode: 'automatic' },
      installed(manifest(['api.weather.test'])),
      manifest(['api.weather.test', 'upload.weather.test'], '2.0.0'),
      reviewedDigest,
    ).catch((caught: unknown) => caught);
    expect(isGhostInstallConsentRequiredError(error)).toBe(true);
    await expect(
      obtainGhostInstallConsent(
        { mode: 'automatic' },
        installed(manifest(['api.weather.test'])),
        manifest(['api.weather.test'], '1.1.0'),
        reviewedDigest,
      ),
    ).resolves.toEqual({ mode: 'unprompted' });
  });

  it('skips confirmation only for server default installs', async () => {
    await expect(
      obtainGhostInstallConsent(
        { mode: 'exempt', reason: 'server-default-install' },
        null,
        manifest(['api.weather.test']),
        reviewedDigest,
      ),
    ).resolves.toEqual({ mode: 'exempt', reason: 'server-default-install' });
  });

  // 生产入口与可观察结果：obtainGhostInstallConsent 与 verifyGhostPackageApproval 在目标插件引擎有运行中任务回合时，
  // 即使更新无新增权限也必须要求用户确认并透传真实运行中任务数；拒绝则抛 MUTATION_CANCELLED，确认后不额外扩大权限；
  // 后台自动更新（mode: 'automatic'）不受此影响（它走 isGhostBusy 静默延后，不误标「需确认新权限」）。
  // Bug／规则依据：2026-12-02 实机故障（手动/批量更新 Antigravity 插件时直接强杀 22 个运行中引擎子进程）。
  // 现有覆盖缺口：此前无权限变化的手动更新直接返回 unprompted，未覆盖活跃引擎任务确认路径。
  // 最小失败输入与 tier：unit，无新增权限更新 + trackPluginEngineSession(running=true)。
  it('requires user confirmation with active turn count when updating a plugin with running engine turns', async () => {
    resetPluginEngineSessionsForTests();
    const dsh = { id: 'dsh', name: 'DeepSeek', protocol: 'acp' as const, entry: 'engine.js' };
    const engineManifest = (version: string): GhostManifest => {
      const parsed = validateGhostManifest({
        schemaVersion: 3,
        minCindyVersion: '0.1.61',
        id: 'weather-chip',
        name: 'Weather',
        version,
        kind: 'chip',
        entry: 'main.js',
        node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
        harnesses: [dsh],
      });
      if (!parsed.ok) throw new Error(parsed.reason);
      return parsed.manifest;
    };
    const current = { ...installed(engineManifest('1.0.0')), approvedHarnesses: ['dsh'] };
    const next = engineManifest('1.0.1');
    let runningA = true;
    let runningB = true;
    const stopA = trackPluginEngineSession('weather-chip', { isTurnRunning: () => runningA });
    const stopB = trackPluginEngineSession('weather-chip', { isTurnRunning: () => runningB });
    const stopIdle = trackPluginEngineSession('weather-chip', { isTurnRunning: () => false });
    try {
      const declinePrompt = vi.fn<GhostInstallConsentPrompt>(async () => false);
      await expect(
        obtainGhostInstallConsent(
          { mode: 'prompt', prompt: declinePrompt, initiator: 'user', origin: 'market' },
          current,
          next,
          reviewedDigest,
        ),
      ).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
      expect(declinePrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          runningEngineTurnCount: 2,
          facts: expect.objectContaining({ kind: 'update', added: [], version: '1.0.1' }),
        }),
      );

      // Background automatic updates still rely on busy deferral rather than marking "needs new permissions".
      await expect(
        obtainGhostInstallConsent({ mode: 'automatic' }, current, next, reviewedDigest),
      ).resolves.toEqual({ mode: 'unprompted' });

      const acceptPrompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
      const decision = await obtainGhostInstallConsent(
        { mode: 'prompt', prompt: acceptPrompt, initiator: 'user', origin: 'market' },
        current,
        next,
        reviewedDigest,
      );
      expect(decision).toMatchObject({ mode: 'confirmed', forced: true, confirmedEngineTurnCount: 2 });
      expect(() => assertGhostEngineInterruptionConsent(decision, current)).not.toThrow();
      // Even if the running turns finish before entering the install lock, lock-time verification still succeeds
      // without granting any unexpected permissions.
      runningA = false;
      runningB = false;
      const verified = verifyGhostPackageApproval(decision, current, next, reviewedDigest);
      expect(verified.approvedHarnesses).toEqual([]);

      const quietUpdate = await obtainGhostInstallConsent(
        { mode: 'prompt', prompt: acceptPrompt, initiator: 'user', origin: 'market' }, current, next, reviewedDigest,
      );
      const otherConfirmation = vi.fn<GhostInstallConsentPrompt>(async () => {
        runningA = true;
        return true;
      });
      const withoutInterruption = await obtainGhostInstallConsent(
        { mode: 'prompt', force: true, prompt: otherConfirmation, initiator: 'user', origin: 'market' }, current, next, reviewedDigest,
      );
      expect(otherConfirmation.mock.calls[0][0].runningEngineTurnCount).toBeUndefined();
      for (const staleDecision of [quietUpdate, withoutInterruption]) {
        expect(() => verifyGhostPackageApproval(staleDecision, current, next, reviewedDigest)).not.toThrow();
        expect(() => assertGhostEngineInterruptionConsent(staleDecision, current)).toThrow('未经确认的运行中任务');
      }

      // Deferring after active tasks finishes produces a confirmed decision bound to the package
      // without interruption clearance, so lock-time commit fails closed if any turn is still running.
      const deferPrompt = Object.assign(
        vi.fn<GhostInstallConsentPrompt>(async () => true),
        { requestOutcome: vi.fn(async () => 'defer' as const) },
      );
      const deferredDecision = await obtainGhostInstallConsent(
        { mode: 'prompt', prompt: deferPrompt, initiator: 'user', origin: 'market', allowDeferAfterEngineTurns: true },
        current,
        next,
        reviewedDigest,
      );
      expect(deferPrompt.requestOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          runningEngineTurnCount: 1,
          allowDeferAfterEngineTurns: true,
        }),
      );
      expect(deferredDecision).toMatchObject({ mode: 'confirmed', forced: true, deferAfterEngineTurns: true });
      expect('confirmedEngineTurnCount' in deferredDecision ? deferredDecision.confirmedEngineTurnCount : undefined).toBeUndefined();
      expect(() => assertGhostEngineInterruptionConsent(deferredDecision, current)).toThrow('未经确认的运行中任务');
      runningA = false;
      expect(() => assertGhostEngineInterruptionConsent(deferredDecision, current)).not.toThrow();
      expect(() => verifyGhostPackageApproval(deferredDecision, current, next, reviewedDigest)).not.toThrow();
    } finally {
      stopA();
      stopB();
      stopIdle();
      resetPluginEngineSessionsForTests();
    }
  });
});

describe('assertGhostInstallConsent', () => {
  it('accepts the exact package and receiver the user confirmed', async () => {
    const next = manifest(['api.weather.test', 'upload.weather.test'], '2.0.0');
    const current = installed(manifest(['api.weather.test']));
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: userPrompt(true), initiator: 'user', origin: 'market' },
      current,
      next,
      reviewedDigest,
    );
    expect(() => assertGhostInstallConsent(decision, current, next, reviewedDigest)).not.toThrow();
  });

  it('rejects when the package gained permissions after confirmation', async () => {
    const current = installed(manifest(['api.weather.test']));
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: userPrompt(true), initiator: 'user', origin: 'market' },
      current,
      manifest(['api.weather.test', 'upload.weather.test'], '2.0.0'),
      reviewedDigest,
    );
    expect(() =>
      assertGhostInstallConsent(
        decision,
        current,
        manifest(['api.weather.test', 'upload.weather.test', 'extra.weather.test'], '2.0.0'),
        reviewedDigest,
      ),
    ).toThrow(/PRECONDITION_FAILED/);
  });

  it('rejects when the reviewed package bytes are replaced after confirmation', async () => {
    const next = manifest(['api.weather.test']);
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: userPrompt(true), initiator: 'user', origin: 'market' },
      null,
      next,
      reviewedDigest,
    );
    expect(() => assertGhostInstallConsent(decision, null, next, reviewedDigest)).not.toThrow();
    expect(() => assertGhostInstallConsent(decision, null, next, replacedDigest)).toThrow(
      /PRECONDITION_FAILED/,
    );
  });

  it('rejects a confirmed update when the receiver receipt changed but version and permissions did not', async () => {
    const current = installed(manifest(['api.weather.test']));
    const next = manifest(['api.weather.test', 'upload.weather.test'], '2.0.0');
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: userPrompt(true), initiator: 'user', origin: 'forge' },
      current,
      next,
      reviewedDigest,
    );
    const replacedReceiver = installed(manifest(['api.weather.test']), {
      state: 'approved',
      revision: '00000000-0000-4000-8000-000000000002',
    });
    expect(() => assertGhostInstallConsent(decision, replacedReceiver, next, reviewedDigest)).toThrow(
      /PRECONDITION_FAILED/,
    );
  });

  it('rejects a confirmed update once the receiver already covers the candidate permissions', async () => {
    const v1 = installed(manifest(['api.weather.test']));
    const v2 = manifest(['api.weather.test', 'upload.weather.test'], '2.0.0');
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: userPrompt(true), initiator: 'user', origin: 'market' },
      v1,
      v2,
      reviewedDigest,
    );
    const v3 = installed(manifest(['api.weather.test', 'upload.weather.test'], '3.0.0'));
    expect(() => assertGhostInstallConsent(decision, v3, v2, reviewedDigest)).toThrow(
      /PRECONDITION_FAILED/,
    );
  });

  it('still accepts an originally unprompted decision when consent is no longer needed', () => {
    expect(() =>
      assertGhostInstallConsent(
        { mode: 'unprompted' },
        installed(manifest(['api.weather.test'], '3.0.0')),
        manifest(['api.weather.test'], '2.0.0'),
        reviewedDigest,
      ),
    ).not.toThrow();
  });

  it('rejects an unprompted decision once the install turns out to need consent', () => {
    const error = (() => {
      try {
        assertGhostInstallConsent(
          { mode: 'unprompted' },
          null,
          manifest(['api.weather.test']),
          reviewedDigest,
        );
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(isGhostInstallConsentRequiredError(error)).toBe(true);
  });

  it('lets a server default install through without a prompt', () => {
    expect(() =>
      assertGhostInstallConsent(
        { mode: 'exempt', reason: 'server-default-install' },
        installed(manifest(['api.weather.test'])),
        manifest(['api.weather.test', 'upload.weather.test'], '2.0.0'),
        reviewedDigest,
      ),
    ).not.toThrow();
  });
});

describe('pending consent prompts', () => {
  it('are aborted together at an account boundary', () => {
    const first = new AbortController();
    const second = new AbortController();
    trackGhostInstallConsentPrompt(first);
    const untrack = trackGhostInstallConsentPrompt(second);
    untrack();
    abortAllGhostInstallConsentPrompts();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });
});

it('records target consent only when the independent capability was shown', async () => {
  const previous = { ...manifest(['api.weather.test']), agent: { tasks: true } };
  const next = { ...previous, agent: { tasks: true, targets: true } };
  const prompt = userPrompt(true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const before = installed(previous);
  const decision = await obtainGhostInstallConsent(policy, before, next, reviewedDigest);
  assertGhostInstallConsent(decision, before, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ added: [expect.objectContaining({ key: 'agent:targets' })] }) }));
  expect(confirmedTaskCapability(decision, before, next, 'targets')).toBe(true);
  expect(confirmedTaskCapability(decision, before, next)).toBeUndefined();
  expect(confirmedTaskCapability({ mode: 'unprompted' }, before, next, 'targets')).toBeUndefined();
  const alreadyDeclared = installed(next);
  const expanded = { ...next, network: { hosts: ['api.weather.test', 'other.test'] } };
  const unrelated = await obtainGhostInstallConsent(policy, alreadyDeclared, expanded, reviewedDigest);
  assertGhostInstallConsent(unrelated, alreadyDeclared, expanded, reviewedDigest);
  expect(confirmedTaskCapability(unrelated, alreadyDeclared, expanded, 'targets')).toBeUndefined();
});

// Page capability is additive: old receipts retain the declaration but do not grant
// file reads. Existing generic permission tests do not cover app-only tool authority.
describe('interactive page consent', () => {
  function pages(): GhostManifest {
    return { ...manifest(['api.weather.test']), tools: [{ name: 'open', description: 'Open' }, { name: 'save', description: 'Save' }],
      mcpApps: { ui: { resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html'
        }], tools: { open: { resourceUri: "ui://planner" }, save: { visibility: ['model'] } } } } };
  }
  it('requires explicit consent for preserved declarations and grants only the page capability', async () => {
    const { hasGhostUiPermission, validateInstalledGhostManifest } = await import('../../../shared/ghost.js');
    const { confirmedUiCapability } = await import('../ghostInstallConsent.js');
    const base = pages(), old = installed(base), prompt = userPrompt(true);
    expect(validateInstalledGhostManifest(base)).toMatchObject({ ok: true, manifest: { mcpApps: base.mcpApps } });
    expect(hasGhostUiPermission(old)).toBe(false);
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'market' }, old, base, reviewedDigest);
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ added: [expect.objectContaining({ key: 'ui:pages' })] }) }));
    expect(confirmedUiCapability(decision, old, base)).toBe(true);
    expect(hasGhostUiPermission({ ...old, uiCapabilityApproved: true })).toBe(true);
    expect(hasGhostUiPermission({ ...old, uiCapabilityApproved: true, enabled: false })).toBe(false);
  });
  // unit: legacy remote installation confirms existing facts, not the newly negotiated UI capability.
  // Minimal input: accepted install with ui.pages and a prompt from a v0 controller.
  it.each([false, true])('grants pages only when the controller renders their facts (negotiated=%s)', async negotiated => {
    const next = pages();
    const prompt: GhostInstallConsentPrompt = Object.assign(userPrompt(true), { uiCapabilityApproval: negotiated });
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'market' }, null, next, reviewedDigest);
    assertGhostInstallConsent(decision, null, next, reviewedDigest);
    expect(confirmedUiCapability(decision, null, next)).toBe(negotiated);
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ permissions: expect.arrayContaining([
      expect.objectContaining({ key: 'ui:pages', detailKey: 'uiPageAccess', detailArgs: expect.objectContaining({ pages: 'ui://planner', tools: 'open' }) }),
    ]) }) }));
  });
  // Unit: server default delivery is the approval authority for pages, too.
  // Existing default-install tests lacked ui; minimal input adds one page to an
  // approved plugin whose old Host receipt has no uiCapabilityApproved fact.
  it.each([null, 'existing'] as const)('grants default-delivered pages with the package approval (%s)', async receiver => {
    const next = pages(), previous = manifest(['api.weather.test']);
    const old = receiver === null ? null : installed(previous);
    const decision = await obtainGhostInstallConsent({ mode: 'exempt', reason: 'server-default-install' }, old, next, reviewedDigest);
    assertGhostInstallConsent(decision, old, next, reviewedDigest);
    expect(confirmedUiCapability(decision, old, next)).toBe(true);
  });
  // URI renames are identifiers, not new authority. Exercise the install decision,
  // including rename + added domain, rather than comparing serializer strings. Tier: unit.
  it.each(['uri', 'file', 'uri-and-domain'] as const)('compares resource authority across %s changes', async kind => {
    const base = pages(), next = structuredClone(base);
    const old = { ...installed(base), uiCapabilityApproved: true as const };
    const ui = getPluginToolUi(next)!;
    if (kind === 'file') ui.resources[0].file = 'ui/replaced.html';
    else {
      ui.resources[0].uri = 'ui://renamed/v2';
      ui.tools.open.resourceUri = 'ui://renamed/v2';
    }
    if (kind === 'uri-and-domain') ui.resources[0].csp = { connectDomains: ['https://api.weather.test'] };
    const decision = obtainGhostInstallConsent({ mode: 'automatic' }, old, next, reviewedDigest);
    if (kind === 'uri-and-domain') await expect(decision).rejects.toThrow();
    else await expect(decision).resolves.toEqual({ mode: 'unprompted' });
  });
  it.each(['page', 'domain', 'exact-origin', 'app-access'] as const)('requires consent when adding %s', async kind => {
    const base = pages(), next = structuredClone(base), old = { ...installed(base), uiCapabilityApproved: true as const };
    if (kind === 'page') getPluginToolUi(next)!.resources.push({ uri: 'ui://second', file: 'ui/second.html' });
    if (kind === 'domain') getPluginToolUi(next)!.resources[0].csp = { connectDomains: ['https://api.weather.test'] };
    // The network grant is already approved; adding it to the page still expands
    // page authority and must not disappear from the installation consent diff.
    if (kind === 'exact-origin') {
      const origin = 'ws://127.0.0.1:48731';
      base.network!.hosts!.push(origin);
      next.network!.hosts!.push(origin);
      getPluginToolUi(next)!.resources[0].csp = { connectDomains: [origin] };
    }
    if (kind === 'app-access') getPluginToolUi(next)!.tools.save.visibility = ['model', 'app'];
    await expect(obtainGhostInstallConsent({ mode: 'automatic' }, old, next, reviewedDigest)).rejects.toThrow();
    const reduced = structuredClone(base); getPluginToolUi(reduced)!.tools.open.visibility = ['model'];
    await expect(obtainGhostInstallConsent({ mode: 'automatic' }, old, reduced, reviewedDigest)).resolves.toEqual({ mode: 'unprompted' });
  });
});

it('records observe consent only when that capability was shown', async () => {
  const previous = { ...manifest(['api.weather.test']), agent: { tasks: true } };
  const next = { ...previous, agent: { tasks: true, observe: true } };
  const prompt = userPrompt(true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const before = installed(previous);
  const decision = await obtainGhostInstallConsent(policy, before, next, reviewedDigest);
  assertGhostInstallConsent(decision, before, next, reviewedDigest);
  expect(confirmedTaskCapability(decision, before, next, 'observe')).toBe(true);
  expect(confirmedTaskCapability(decision, before, next, 'targets')).toBeUndefined();
  expect(confirmedTaskCapability({ mode: 'unprompted' }, before, next, 'observe')).toBeUndefined();
});

// Unit, installation authority: installed declarations form the update baseline;
// additions require one whole-package update confirmation, not a group grant.
it('confirms a Host tool declaration addition once as part of the package update', async () => {
  const previous = { ...manifest(['api.weather.test']), agent: { hostTools: ['history', 'future-group'] } };
  const before = installed(previous);
  const next = { ...previous, agent: { hostTools: ['history', 'control', 'future-group'] } };
  const prompt = userPrompt(true);
  const policy = { mode: 'prompt', prompt, initiator: 'user', origin: 'market' } as const;
  expect(await obtainGhostInstallConsent(policy, before, previous, reviewedDigest)).toEqual({ mode: 'unprompted' });
  expect(prompt).not.toHaveBeenCalled();
  const decision = await obtainGhostInstallConsent(policy, before, next, reviewedDigest);
  assertGhostInstallConsent(decision, before, next, reviewedDigest);
  expect(decision.mode).toBe('confirmed');
  expect(prompt).toHaveBeenCalledOnce();
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({
    kind: 'update', added: [expect.objectContaining({ key: 'agent:host-tools:control' })],
  }) }));
});

// Unit: content/state topic additions belong to the install/update confirmation.
it('uses the installed event declarations without a separate topic approval', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), subscribe: { topics: ['turn', 'message', 'task-state', 'future' as never] } };
  const before = installed({ ...next, subscribe: { topics: ['turn'] } });
  const prompt = userPrompt(true);
  const policy = { mode: 'prompt', prompt, initiator: 'user', origin: 'market' } as const;
  const decision = await obtainGhostInstallConsent(policy, before, next, reviewedDigest);
  assertGhostInstallConsent(decision, before, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({
    added: expect.arrayContaining([expect.objectContaining({ key: 'subscribe:topics:message' }), expect.objectContaining({ key: 'subscribe:topics:task-state' })]),
  }) }));
  prompt.mockClear();
  expect(await obtainGhostInstallConsent(policy, installed(next), next, reviewedDigest)).toEqual({ mode: 'unprompted' });
  expect(prompt).not.toHaveBeenCalled();
});

it('explains that local OIDC declarations do not receive enterprise identity', async () => {
  const next = manifest(['api.example.test']);
  next.network!.secrets = [{ key: 'identity', label: 'Organization identity', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] } }];
  const prompt = vi.fn(async () => true);
  await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'agent', origin: 'forge',
    target: { namespace: 'local', sourceChanged: false, otherCopies: 1 } }, null, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ organizationIdentityUnavailable: true }) }));
});

it('records companions consent only when that capability was shown', async () => {
  const previous = { ...manifest(['api.weather.test']), agent: { observe: true } };
  const next = { ...previous, agent: { observe: true, companions: true } };
  const policy = { mode: 'prompt' as const, prompt: userPrompt(true), initiator: 'user' as const, origin: 'market' as const };
  const before = installed(previous);
  const decision = await obtainGhostInstallConsent(policy, before, next, reviewedDigest);
  assertGhostInstallConsent(decision, before, next, reviewedDigest);
  expect(confirmedTaskCapability(decision, before, next, 'companions')).toBe(true);
  expect(confirmedTaskCapability(decision, before, next, 'observe')).toBeUndefined();
  expect(confirmedTaskCapability({ mode: 'unprompted' }, before, next, 'companions')).toBeUndefined();
});

/* 测试价值：PR #12684 维护者评审（2026-11-25）要求自定义市场确认写明包来自哪个仓库。
 * 生产入口 obtainGhostInstallConsent，可观察结果是交给所有确认界面（确认框、任务卡、远程回执）的请求。
 * 缺口：此前请求只带市场名。最小失败输入：custom-market 策略带 originSource；其它 origin 即使带了也不透传。
 */
it('passes the Main-generated source identity only into custom-market confirmations', async () => {
  const next = manifest(['api.weather.test']);
  const source = { kind: 'git' as const, repository: 'github.com/acme/plugins', ref: 'main', sourceId: 'AbCdEfGhIjKlMnOpQrStUv' };
  const custom = vi.fn<GhostInstallConsentPrompt>(async () => true);
  await obtainGhostInstallConsent({ mode: 'prompt', prompt: custom, initiator: 'user', origin: 'custom-market',
    originLabel: 'Acme', originSource: source }, null, next, reviewedDigest);
  expect(custom.mock.calls[0]?.[0]).toMatchObject({ origin: 'custom-market', originLabel: 'Acme', originSource: source });
  const market = vi.fn<GhostInstallConsentPrompt>(async () => true);
  await obtainGhostInstallConsent({ mode: 'prompt', prompt: market, initiator: 'user', origin: 'market', originSource: source },
    null, next, reviewedDigest);
  expect(market.mock.calls[0]?.[0]).not.toHaveProperty('originSource');
});
