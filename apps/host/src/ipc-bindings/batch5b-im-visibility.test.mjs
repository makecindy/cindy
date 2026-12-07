/*
 * 测试价值
 * - 生产入口：telegram-runtime 的 hostImModelVisibilityPort（IM 运行时交给设置投影与真实默认解析
 *   的同一个可见性端口）+ defaultSessionSettings 的 resolveImAutomaticDefaults 与
 *   defaultSettingsProjectionCore 的 projectImDefaultSettingsWithPorts。
 * - 规则：设置页投影与实际建会话必须用同一份账号模型可见性；隐藏首选后两者都选下一可用模型。
 * - 覆盖缺口：Host 运行时原来给的是 () => undefined，设置页会展示被隐藏的模型。
 * - 最小失败输入：镜像隐藏 codex:openai:gpt-6.1-sol。tier：进程内联调，无网络、无 Electron 窗口。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { hostImModelVisibilityPort } from '../telegram-runtime.ts';
import { readHostModelVisibility } from './model-visibility.ts';
import { bindImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.ts';
import { resolveImAutomaticDefaults } from '../../../desktop/src/main/im/defaultSessionSettings.ts';
import { projectImDefaultSettingsWithPorts } from '../../../desktop/src/main/im/defaultSettingsProjectionCore.ts';
import { IM_DEFAULT_SETTINGS } from '../../../desktop/src/shared/imDefaultSettings.ts';
import {
  clearModelVisibilityMirror,
  setModelVisibilityMirror,
} from '../../../desktop/src/main/maker-host/model-visibility-mirror.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';

const PROVIDER = {
  id: 'openai', source: 'builtin', connected: true, agents: ['codex'], auth: { method: 'oauth' },
  access: { kind: 'subscription', product: 'ChatGPT' },
  routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
  models: {
    codex: ['gpt-6.1-sol', 'enabled-model'].map(id => ({
      id, mode: 'chat', status: 'active', efforts: ['medium', 'high'], defaultEffort: 'high',
    })),
  },
};

test('the IM runtime projects and resolves defaults with the same account visibility', { timeout: 60_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch5b-visibility-'));
  configureUserDataDir(home);
  const unavailable = () => { throw new Error('not used by this fixture'); };
  const unbind = bindImRuntimePorts({
    maker: unavailable,
    createSession: unavailable,
    listProviders: async () => [PROVIDER],
    prepareModelVisibility: hostImModelVisibilityPort,
    readDefaults: () => IM_DEFAULT_SETTINGS,
    sessionControl: new Proxy({}, { get: () => unavailable }),
    persistUserMessage: unavailable,
    enqueueDurableWrite: (_id, _label, write) => write(),
    redactToolInputForUntrustedBoundary: value => value,
    resolveImageUrl: url => url,
    materializeTaskImageText: async () => undefined,
    getTaskDefaults: () => undefined,
    resolveLenientSessionRoute: unavailable,
    resolveNewTaskDefaultModelRoute: unavailable,
    listPluginEngineViews: () => [],
    readRemoteProviderViews: async () => [],
    readRemoteProviderRoute: async () => null,
    readRemotePluginEngines: async () => [],
    resolveDeviceName: () => null,
    readGatewayKey: () => null,
    interruptedTurnsResume: () => false,
    pendingHandoff: { peek: () => undefined, consume() {} },
    translate: key => key,
    sessionCreated: () => {},
    sessionPatched: () => {},
  });
  t.after(() => {
    unbind();
    clearModelVisibilityMirror();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const saved = { ...IM_DEFAULT_SETTINGS, agentKind: 'codex', agents: { ...IM_DEFAULT_SETTINGS.agents,
    codex: { providerId: 'openai', model: '', effort: 'high' },
  } };
  const providers = [PROVIDER];
  setModelVisibilityMirror({ 'codex:openai:gpt-6.1-sol': false, 'codex:openai:enabled-model': true });

  assert.equal(await hostImModelVisibilityPort(), readHostModelVisibility);
  const projected = await projectImDefaultSettingsWithPorts(saved, 'telegram', {
    providers, visibilityOverride: await hostImModelVisibilityPort(),
  });
  const resolved = await resolveImAutomaticDefaults(saved, 'telegram', providers);
  assert.equal(projected.agents.codex.model, 'enabled-model');
  assert.equal(resolved?.agents.codex.model, 'enabled-model');
});
