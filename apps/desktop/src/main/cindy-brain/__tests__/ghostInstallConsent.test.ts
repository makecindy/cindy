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
  GhostInstallConsentRecheckError,
  GhostInstallConsentRequiredError,
  confirmedFileOpenerExtensions,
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

const promptWarning = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger(scope: string) {
      const logger = actual.createLogger(scope);
      return scope === 'plugin-install-consent' ? { ...logger, warn: promptWarning } : logger;
    },
  };
});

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
  vi.fn(async (_request: unknown) => {
    if (answer instanceof Error) throw answer;
    return answer;
  });

const reviewedDigest = 'a'.repeat(64);

it('asks once before a plugin may update itself and never widens the source silently', async () => {
  const base = { ...manifest(['api.weather.test']), settingsHtml: 'settings.html', githubRelease: 'example/plugin' };
  const previous = installed(base);
  const next: GhostManifest = { ...base, selfUpdate: true };
  await expect(obtainGhostInstallConsent({ mode: 'automatic' }, previous, next, reviewedDigest))
    .rejects.toSatisfy(isGhostInstallConsentRequiredError);
  const granted = { ...installed(next), approvedSelfUpdate: 'example/plugin' };
  await expect(obtainGhostInstallConsent({ mode: 'automatic' }, granted, { ...next, version: '9.0.0' }, reviewedDigest))
    .resolves.toEqual({ mode: 'unprompted' });
  await expect(obtainGhostInstallConsent({ mode: 'automatic' }, granted, { ...next, githubRelease: 'other/plugin' }, reviewedDigest))
    .rejects.toSatisfy(isGhostInstallConsentRequiredError);
});

it('grants self-update only when this computer showed it, even if an older version approved the whole package', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), settingsHtml: 'settings.html', githubRelease: 'example/plugin', selfUpdate: true };
  const old = installed(next);
  const upgrade = { ...next, version: '9.0.0' };
  await expect(obtainGhostInstallConsent({ mode: 'automatic' }, old, upgrade, reviewedDigest))
    .rejects.toSatisfy(isGhostInstallConsentRequiredError);
  const approve = async (flags: object, policy: object = {}) => {
    const prompt = Object.assign(userPrompt(true), flags);
    const decision = await obtainGhostInstallConsent(
      { mode: 'prompt', prompt, initiator: 'user', origin: 'local-file', ...policy }, old, upgrade, reviewedDigest);
    return { prompt, granted: verifyGhostPackageApproval(decision, old, upgrade, reviewedDigest).approvedSelfUpdate };
  };
  const local = await approve({});
  expect(local.prompt).toHaveBeenCalledWith(expect.objectContaining({
    facts: expect.objectContaining({ added: [expect.objectContaining({ key: 'self-update:example/plugin' })] }),
  }));
  expect(local.granted).toBe('example/plugin');
  expect((await approve({ selfUpdateApproval: false })).granted).toBeUndefined();
  const silent = await approve({}, { initiator: 'agent', origin: 'forge', autoApproveForge: true });
  expect(silent.prompt).not.toHaveBeenCalled();
  expect(silent.granted).toBeUndefined();
  const exempt = await obtainGhostInstallConsent({ mode: 'exempt', reason: 'server-default-install' }, old, upgrade, reviewedDigest);
  expect(verifyGhostPackageApproval(exempt, old, upgrade, reviewedDigest).approvedSelfUpdate).toBeUndefined();
});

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

it('warns about plugin-selected full access on task creation when the host has no plugin task settings', () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), agent: { tasks: true }, showTaskPreferences: false };
  expect(evaluateGhostInstallConsent(null, next)?.risks).toMatchObject([
    { permission: { key: 'agent:tasks' }, consequence: 'unrestrictedTasks' },
  ]);
  expect(evaluateGhostInstallConsent(null, { ...next, showTaskPreferences: true })?.risks ?? []).toEqual([]);
});

describe('plugin update that turns off the task settings card', () => {
  const visible: GhostManifest = { ...manifest(['api.weather.test']), agent: { tasks: true } };
  const hidden: GhostManifest = { ...visible, version: '1.1.0', showTaskPreferences: false };
  const receiver = (base: GhostManifest): InstalledGhost => ({ ...installed(base), taskCapabilityApproved: true });

  it.each([undefined, true])('pauses an automatic update when the old card setting is %s', async (showTaskPreferences) => {
    const old = receiver({ ...visible, ...(showTaskPreferences === undefined ? {} : { showTaskPreferences }) });
    await expect(obtainGhostInstallConsent({ mode: 'automatic' }, old, hidden, reviewedDigest)).rejects.toMatchObject({
      name: 'GhostInstallConsentRequiredError',
      facts: { kind: 'update', added: [{ key: 'agent:tasks' }], removed: [] },
    });
    expect(() => assertGhostInstallConsent({ mode: 'unprompted' }, old, hidden, reviewedDigest))
      .toThrow(GhostInstallConsentRequiredError);
  });

  it.each(['market', 'custom-market'] as const)('confirms a manual update from %s with the existing task warning', async (origin) => {
    const old = receiver(visible);
    const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin }, old, hidden, reviewedDigest);
    expect(prompt).toHaveBeenCalledOnce();
    const facts = prompt.mock.calls[0][0].facts;
    expect(facts).toMatchObject({ kind: 'update', added: [{ key: 'agent:tasks' }], removed: [] });
    expect(facts.risks).toEqual([
      { permission: expect.objectContaining({ key: 'agent:tasks' }), consequence: 'unrestrictedTasks' },
    ]);
    expect(verifyGhostPackageApproval(decision, old, hidden, reviewedDigest).taskCapabilityApproved).toBe(true);
    await expect(obtainGhostInstallConsent({ mode: 'prompt', prompt: userPrompt(false), initiator: 'user', origin }, old, hidden, reviewedDigest))
      .rejects.toThrow('用户取消了插件更新');
  });

  it.each([
    ['an ordinary update', visible, { ...visible, version: '1.1.0' }],
    ['an update whose card was already off', { ...hidden, version: '1.0.0' }, hidden],
    ['an update that turns the card back on', { ...hidden, version: '1.0.0' }, { ...visible, version: '1.1.0' }],
    ['a plugin that cannot create tasks', { ...visible, agent: undefined }, { ...hidden, agent: undefined }],
  ] as [string, GhostManifest, GhostManifest][])('does not add a confirmation for %s', async (_label, before, next) => {
    const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
    await expect(obtainGhostInstallConsent({ mode: 'automatic' }, receiver(before), next, reviewedDigest))
      .resolves.toEqual({ mode: 'unprompted' });
    await expect(obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'market' }, receiver(before), next, reviewedDigest))
      .resolves.toEqual({ mode: 'unprompted' });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks only once on first install', async () => {
    const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
    await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'market' }, null, hidden, reviewedDigest);
    expect(prompt).toHaveBeenCalledOnce();
    const facts = prompt.mock.calls[0][0].facts;
    expect(facts.kind === 'install' && facts.permissions.filter(item => item.key === 'agent:tasks')).toHaveLength(1);
  });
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
it('shows a source switch like a first install and grants what it showed, still pinned to the receiver', async () => {
  const next: GhostManifest = { ...manifest(['api.weather.test']), agent: { tasks: true as const }, subscribe: {
    hooks: ['will-model-request', 'did-tool-result'], defaultOn: true as const }, mcpApps: {
    ui: { resources: [{ uri: 'ui://workspace', file: 'ui/workspace.html' }], tools: {} },
  } };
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
it('records control points only when shown, and re-shows declared points the user never approved', async () => {
  const point = 'will-schedule-run' as const;
  const next = {...manifest(['api.weather.test']),slots:['network','subscribe'],subscribe:{hooks:[point]}} as GhostManifest;
  const policy = {mode:'prompt' as const,prompt:userPrompt(true),initiator:'user' as const,origin:'market' as const};
  const fresh = await obtainGhostInstallConsent(policy,null,next,reviewedDigest);
  expect(confirmedControlPoints(fresh,null,next)).toEqual([point]);
  expect(confirmedControlPoints({mode:'unprompted'},null,next)).toEqual([]);
  const preDeclared = installed(next);
  const update = await obtainGhostInstallConsent(policy,preDeclared,next,reviewedDigest);
  expect(update).toMatchObject({mode:'confirmed'});
  expect(confirmedControlPoints(update,preDeclared,next)).toEqual([point]);
  const approvedBefore = {...installed(next),approvedControlPoints:[point]};
  expect(await obtainGhostInstallConsent(policy,approvedBefore,next,reviewedDigest)).toEqual({mode:'unprompted'});
});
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
it('asks for task engines as their own permission and records only the engines the user saw', async () => {
  const withNode = (harnesses: unknown[]) => {
    const result = validateGhostManifest({ schemaVersion: 3, minCindyVersion: '0.1.61', id: 'weather-chip', name: 'Weather',
      version: '1.0.0', entry: 'main.js', node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] }, harnesses });
    if (!result.ok) throw new Error(result.reason);
    return result.manifest;
  };
  const dsh = { id: 'dsh', name: 'DeepSeek Harness', protocol: 'acp', entry: 'engine.js' };
  const legacyRelayManifest = withNode([{ ...dsh, standaloneProvider: true, byokModelRelay: { protocol: 'anthropic-messages' } }]);
  const previouslyInstalled = { ...installed(legacyRelayManifest), approvedHarnesses: ['dsh'] };
  const relayPrompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const relayPolicy = { mode: 'prompt' as const, initiator: 'user' as const, origin: 'forge' as const, prompt: relayPrompt };
  const relayDecision = await obtainGhostInstallConsent(relayPolicy, previouslyInstalled, legacyRelayManifest, reviewedDigest);
  expect(relayPrompt.mock.calls[0][0].facts).toMatchObject({
    kind: 'update', added: [expect.objectContaining({ key: 'harnesses:byok-model-relay', labelKey: 'byokModelRelay', detailKey: 'byokModelRelayDetail' })],
  });
  expect(verifyGhostPackageApproval(relayDecision, previouslyInstalled, legacyRelayManifest, reviewedDigest).approvedByokModelRelay).toEqual(['dsh']);
  expect(verifyGhostPackageApproval({ mode: 'exempt', reason: 'server-default-install' }, null, legacyRelayManifest, reviewedDigest).approvedByokModelRelay).toEqual([]);
  const boundDecision = { mode: 'exempt' as const, reason: 'byok-binding' as const };
  const boundManifest = { ...legacyRelayManifest, cindy: { models: ['rerank'] }, fileOpener: { extensions: ['.txt'] }, tools: [{ name: 'read', description: 'Read', approval: 'auto' }] } as unknown as GhostManifest;
  expect(() => verifyGhostPackageApproval(boundDecision, null, boundManifest, reviewedDigest))
    .toThrow(GhostInstallConsentRequiredError);
  await expect(obtainGhostInstallConsent(boundDecision, null, legacyRelayManifest, reviewedDigest))
    .rejects.toMatchObject({ name: 'GhostInstallConsentRequiredError', facts: { kind: 'install' } });
  await expect(obtainGhostInstallConsent(boundDecision, installed(legacyRelayManifest), legacyRelayManifest, reviewedDigest))
    .rejects.toMatchObject({ name: 'GhostInstallConsentRequiredError', facts: { kind: 'update' } });
  await expect(obtainGhostInstallConsent(boundDecision,
    { ...previouslyInstalled, approvedByokModelRelay: ['dsh'] }, legacyRelayManifest, reviewedDigest))
    .resolves.toEqual({ mode: 'unprompted' });

  const next = withNode([dsh]);
  const prompt = vi.fn<GhostInstallConsentPrompt>(async () => true);
  const policy = { mode: 'prompt' as const, prompt, initiator: 'user' as const, origin: 'market' as const };
  const fresh = await obtainGhostInstallConsent(policy, null, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'install',
    permissions: expect.arrayContaining([expect.objectContaining({ key: 'harnesses', labelArgs: expect.objectContaining({ names: 'DeepSeek Harness' }) })]) });
  expect(confirmedHarnesses(fresh, null, next)).toEqual(['dsh']);
  expect(confirmedHarnesses({ mode: 'unprompted' }, null, next)).toEqual([]);
  expect(confirmedHarnesses({ mode: 'exempt', reason: 'server-default-install' }, null, next)).toEqual(['dsh']);
  const preDeclared = installed(next);
  prompt.mockClear();
  const upgrade = await obtainGhostInstallConsent(policy, preDeclared, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update', added: [expect.objectContaining({ key: 'harnesses' })] });
  expect(confirmedHarnesses(upgrade, preDeclared, next)).toEqual(['dsh']);
  const approved = { ...installed(next), approvedHarnesses: ['dsh'] };
  expect(await obtainGhostInstallConsent(policy, approved, next, reviewedDigest)).toEqual({ mode: 'unprompted' });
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
  const inactive = withNode([{ ...dsh, protocol: 'acp/2' }]);
  expect(confirmedHarnesses(await obtainGhostInstallConsent({ ...policy, prompt: userPrompt(true) }, null, inactive, reviewedDigest), null, inactive)).toEqual([]);
});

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
  expect(confirmedRuntimeDefaultOn({ mode: 'exempt', reason: 'server-default-install' }, null, next)).toBe(false);
  const preDeclared = installed(next);
  prompt.mockClear();
  const upgrade = await obtainGhostInstallConsent(policy, preDeclared, next, reviewedDigest);
  expect(prompt.mock.calls[0][0].facts).toMatchObject({ kind: 'update', added: [expect.objectContaining({ key: 'runtime-default-on' })] });
  expect(confirmedRuntimeDefaultOn(upgrade, preDeclared, next)).toBe(true);
  const approved = { ...installed(next), approvedRuntimeDefaultOn: true };
  expect(await obtainGhostInstallConsent(policy, approved, next, reviewedDigest)).toEqual({ mode: 'unprompted' });
});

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

  it('passes the identity scope of a market or Forge install to the confirmation and nothing else', async () => {
    for (const pluginScope of ['public', 'organization'] as const) {
      const prompt = userPrompt(true);
      await obtainGhostInstallConsent(
        { mode: 'prompt', prompt, initiator: 'user', origin: 'market', pluginScope },
        null,
        manifest(['api.weather.test']),
        reviewedDigest,
      );
      expect(prompt.mock.calls[0]?.[0]).toMatchObject({ origin: 'market', pluginScope, installationSource: { kind: 'market' } });
    }
    const forge = userPrompt(true);
    await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: forge, initiator: 'agent', origin: 'forge', pluginScope: 'public' },
      null,
      manifest(['api.weather.test']),
      reviewedDigest,
    );
    expect(forge.mock.calls[0]?.[0]).toMatchObject({ origin: 'forge', pluginScope: 'public' });
    const local = userPrompt(true);
    await obtainGhostInstallConsent(
      { mode: 'prompt', prompt: local, initiator: 'user', origin: 'local-file', pluginScope: 'public' },
      null,
      manifest(['api.weather.test']),
      reviewedDigest,
    );
    expect(local.mock.calls[0]?.[0]).not.toHaveProperty('pluginScope');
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
    promptWarning.mockClear();
    const policy = (answer: boolean | Error) =>
      ({ mode: 'prompt', prompt: userPrompt(answer), initiator: 'user', origin: 'local-file' }) as const;
    await expect(
      obtainGhostInstallConsent(policy(false), null, manifest(['api.weather.test']), reviewedDigest),
    ).rejects.toMatchObject({ code: 'MUTATION_CANCELLED' });
    await expect(
      obtainGhostInstallConsent(policy(new DOMException('fake-private-abort', 'AbortError')), null, manifest(['api.weather.test']), reviewedDigest),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(promptWarning).not.toHaveBeenCalled();
    const error = await obtainGhostInstallConsent(
      policy(Object.assign(new Error('fake-private-prompt-details'), { code: 'PRIVATE_REASON' })),
      null,
      manifest(['api.weather.test']),
      reviewedDigest,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] 当前无法显示插件安装确认，请稍后重试' });
    expect(error).not.toHaveProperty('cause');
    expect(promptWarning.mock.calls).toEqual([['plugin install confirmation prompt failed', { code: 'UNKNOWN' }]]);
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
  it.each([null, 'existing'] as const)('grants default-delivered pages with the package approval (%s)', async receiver => {
    const next = pages(), previous = manifest(['api.weather.test']);
    const old = receiver === null ? null : installed(previous);
    const decision = await obtainGhostInstallConsent({ mode: 'exempt', reason: 'server-default-install' }, old, next, reviewedDigest);
    assertGhostInstallConsent(decision, old, next, reviewedDigest);
    expect(confirmedUiCapability(decision, old, next)).toBe(true);
  });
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

it('does not show the "no enterprise identity" note for a personal-identity Forge debug copy', async () => {
  const next = manifest(['api.example.test']);
  next.network!.secrets = [{ key: 'identity', label: 'Cindy identity', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] } }];
  const prompt = vi.fn(async () => true);
  const target = { namespace: 'local', sourceChanged: false, otherCopies: 1 } as const;
  await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'agent', origin: 'forge', pluginScope: 'public', target }, null, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ target: expect.not.objectContaining({ organizationIdentityUnavailable: true }) }));
  prompt.mockClear();
  await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'agent', origin: 'forge', pluginScope: 'organization', target }, null, next, reviewedDigest);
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

it('keeps legacy message buttons usable but binds new reply access to the confirmed tools and level', async () => {
  const action = { id: 'notes', title: 'Notes', position: 'message.actions', tool: 'inspect', messageAccess: 'append' as const };
  const ui = { resources: [{ uri: 'ui://notes', file: 'index.html' }], tools: { inspect: { visibility: ['app' as const] } } };
  const next: GhostManifest = { ...manifest(['api.weather.test']), tools: [{ name: 'inspect', description: 'Inspect' }],
    mcpApps: { ui, host: { contributions: [action] } } };
  const old = { ...installed(next), uiCapabilityApproved: true as const };
  const entry = (ghost: InstalledGhost) => getApprovedGhostHostUi(ghost)?.contributions?.[0];
  expect(entry(old)?.tool).toBe('inspect');
  expect(entry(old)?.messageAccess).toBeUndefined();
  const prompt = userPrompt(true);
  const consent = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file' }, old, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledOnce();
  const { approvedMessageActions } = verifyGhostPackageApproval(consent, old, next, reviewedDigest);
  expect(approvedMessageActions).toBeTruthy();
  const approved = { ...old, approvedMessageActions };
  expect(entry(approved)?.messageAccess).toBe('append');
  expect(evaluateGhostInstallConsent(approved, next)).toBeNull();
  const changed: GhostManifest = { ...next, mcpApps: { ui,
    host: { contributions: [{ ...action, messageAccess: 'transform' }] } } };
  expect(entry({ ...approved, manifest: changed })?.messageAccess).toBeUndefined();
  expect(evaluateGhostInstallConsent(approved, changed)).toMatchObject({ added: [
    expect.objectContaining({ key: 'ui:host:messageAccess:transform' }),
  ] });
});

it('requires explicit approval for composer events even if an old manifest had the same unknown field', async () => {
  const pet = { view: 'buddy', width: 52, height: 48 };
  const next: GhostManifest = { ...manifest(['api.weather.test']), mcpApps: {
    ui: { resources: [{ uri: 'ui://pet', file: 'pet.html' }], tools: {} },
    host: { views: [{ id: 'buddy', title: 'Buddy', resourceUri: 'ui://pet' }], composerPet: pet },
  } };
  const old = { ...installed(next), uiCapabilityApproved: true as const };
  expect(getApprovedGhostHostUi(old)?.composerPet).toBeUndefined();
  const prompt = userPrompt(true);
  const decision = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file' }, old, next, reviewedDigest);
  expect(prompt).toHaveBeenCalledOnce();
  const { approvedComposerPet } = verifyGhostPackageApproval(decision, old, next, reviewedDigest);
  expect(approvedComposerPet).toBeTruthy();
  for (const flags of [{ uiCapabilityApproval: false }, { uiCapabilityApproval: true, composerPetApproval: false }]) {
    const legacy = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'market',
      prompt: Object.assign(userPrompt(true), flags) }, old, next, reviewedDigest);
    expect(verifyGhostPackageApproval(legacy, old, next, reviewedDigest).approvedComposerPet).toBeUndefined();
  }
  for (const receiver of [null, old]) {
    const delivered = await obtainGhostInstallConsent({ mode: 'exempt', reason: 'server-default-install' }, receiver, next, reviewedDigest);
    expect(verifyGhostPackageApproval(delivered, receiver, next, reviewedDigest).approvedComposerPet).toEqual(approvedComposerPet);
  }
  const approved = { ...old, approvedComposerPet };
  expect(getApprovedGhostHostUi(approved)?.composerPet).toEqual(pet);
  expect(getApprovedGhostHostUi({ ...approved, enabled: false })).toBeUndefined();
  expect(evaluateGhostInstallConsent(approved, next)).toBeNull();
  pet.width++;
  expect(getApprovedGhostHostUi(approved)?.composerPet).toBeUndefined();
});

it('auto-approves Forge updates with full confirmed capability approval when eligible and blocks on sourceChanged or running turns', async () => {
  const prev = installed(manifest(['api.old.test']));
  const next: GhostManifest = {
    ...manifest(['api.old.test', 'api.new.test']),
    version: '1.1.0',
    mcpApps: {
      ui: { resources: [{ uri: 'ui://app', file: 'app.html' }], tools: {} },
    },
  };
  const prompt = userPrompt(true);
  const autoDecision = await obtainGhostInstallConsent(
    { mode: 'prompt', prompt, initiator: 'agent', origin: 'forge', autoApproveForge: true },
    prev,
    next,
    reviewedDigest,
  );
  expect(prompt).not.toHaveBeenCalled();
  expect(autoDecision.mode).toBe('confirmed');
  const verified = verifyGhostPackageApproval(autoDecision, prev, next, reviewedDigest);
  expect(verified.uiCapabilityApproved).toBe(true);

  const sourceChangedPrompt = userPrompt(true);
  await obtainGhostInstallConsent(
    {
      mode: 'prompt',
      prompt: sourceChangedPrompt,
      initiator: 'agent',
      origin: 'forge',
      autoApproveForge: true,
      target: { namespace: 'local', sourceChanged: true, otherCopies: 0 },
    },
    prev,
    next,
    reviewedDigest,
  );
  expect(sourceChangedPrompt).toHaveBeenCalledOnce();

  const runningTurnPrompt = userPrompt(true);
  await obtainGhostInstallConsent(
    {
      mode: 'prompt',
      prompt: runningTurnPrompt,
      initiator: 'agent',
      origin: 'forge',
      autoApproveForge: true,
      runningEngineTurnCount: 1,
    },
    prev,
    next,
    reviewedDigest,
  );
  expect(runningTurnPrompt).toHaveBeenCalledOnce();
});

it('propagates grantForgeAlwaysAllow and throws GhostInstallConsentRecheckError on recheck outcome', async () => {
  const next = manifest(['api.new.test']);
  const requestOutcome = vi.fn(async () => ({ approved: true as const, alwaysAllowForge: true as const }));
  const prompt = Object.assign(userPrompt(true), { requestOutcome });
  const decision = await obtainGhostInstallConsent(
    { mode: 'prompt', prompt, initiator: 'agent', origin: 'forge', allowAlwaysForForge: true },
    null,
    next,
    reviewedDigest,
  );
  expect(requestOutcome).toHaveBeenCalledWith(expect.objectContaining({ allowAlwaysForForge: true }));
  expect(decision).toMatchObject({ mode: 'confirmed', grantForgeAlwaysAllow: true });

  const recheckPrompt = Object.assign(userPrompt(true), {
    requestOutcome: vi.fn(async () => 'recheck' as const),
  });
  await expect(obtainGhostInstallConsent(
    { mode: 'prompt', prompt: recheckPrompt, initiator: 'agent', origin: 'forge', allowAlwaysForForge: true },
    null,
    next,
    reviewedDigest,
  )).rejects.toBeInstanceOf(GhostInstallConsentRecheckError);
});
