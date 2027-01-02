import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { __testing as authTesting } from '@/auth/authOwnerGeneration';
import * as phoneMemory from '@/session/draftModelMemory';
import { rememberModelChoice } from '@/session/mergedModelMemory';
import { PLUGIN_ENGINE_DEFAULT_MODEL, resolvePluginEngineEffort } from '@/session/pluginEngines';
import * as otherComputerMemory from '@/session/remoteAgentModelMemory';
import {
  __resetForTest as resetSessionModelMemory,
  applySessionModelPrefPush,
  makeSessionModelMemory,
} from '@/session/sessionModelMemory';
import { isModelSetSuperseded } from '@/session/sessionModelSwitchControl';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
  },
}));
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));

const onMac = () => phoneMemory.draftModelMemoryFor('mac');

beforeEach(() => {
  disk.clear();
  authTesting.reset();
  phoneMemory.__resetForTest();
  otherComputerMemory.__resetForTest();
  resetSessionModelMemory();
});

describe('model settings changed in an existing task', () => {
  it('stay for later tasks on that computer after the app restarts', async () => {
    const send = vi.fn();
    const task = makeSessionModelMemory('mac', send);
    task.setEffort('codex', 'openai', 'gpt-6', 'high');
    task.setFast('codex', 'openai', 'gpt-6', 'ultrafast');
    expect(send.mock.calls).toEqual([
      ['codex', 'openai', 'gpt-6', { effort: 'high' }],
      ['codex', 'openai', 'gpt-6', { fast: 'ultrafast' }],
    ]);

    await phoneMemory.__flushForTest();
    phoneMemory.__resetForTest();
    await phoneMemory.hydrateDraftModelMemory();
    expect(onMac().getEffort('codex', 'openai', 'gpt-6')).toBe('high');
    expect(onMac().getFast('codex', 'openai', 'gpt-6')).toBe('ultrafast');
    expect(phoneMemory.draftModelMemoryFor('laptop').getEffort('codex', 'openai', 'gpt-6')).toBeUndefined();
  });

  it('keep plugin engine effort on the phone, because the computer cannot store it', () => {
    const send = vi.fn();
    const task = makeSessionModelMemory('mac', send);
    task.setEffort('acp', 'acp-plugin:agy', 'gemini', 'high');
    expect(onMac().getEffort('acp', 'acp-plugin:agy', 'gemini')).toBe('high');
    task.clearEffort('acp', 'acp-plugin:agy', 'gemini', 'low');
    expect(onMac().getEffort('acp', 'acp-plugin:agy', 'gemini')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('do not come back when the computer echoes a reset, but later choices are kept', () => {
    const send = vi.fn();
    const task = makeSessionModelMemory('mac', send);
    const model = { sessionId: 'task', agent: 'codex', providerId: 'openai', model: 'gpt-6' };
    const read = () => [onMac().getEffort('codex', 'openai', 'gpt-6'), onMac().getFast('codex', 'openai', 'gpt-6')];
    task.setEffort('codex', 'openai', 'gpt-6', 'high');
    task.setFast('codex', 'openai', 'gpt-6', true);
    send.mockClear();

    task.clearEffort('codex', 'openai', 'gpt-6', 'medium');
    task.clearFast('codex', 'openai', 'gpt-6', false);
    expect(send.mock.calls.map((call) => call[3])).toEqual([{ effort: 'medium' }, { fast: false }]);
    applySessionModelPrefPush('mac', { ...model, effort: 'medium', fast: false });
    expect(read()).toEqual([undefined, undefined]);

    applySessionModelPrefPush('mac', { ...model, effort: 'low', fast: true });
    expect(read()).toEqual(['low', true]);

    task.setEffort('codex', 'openai', 'gpt-6', 'medium');
    task.setFast('codex', 'openai', 'gpt-6', false);
    applySessionModelPrefPush('mac', { ...model, effort: 'medium', fast: false });
    expect(read()).toEqual(['medium', false]);
  });

  it('treat only the echo of a reset as an echo, so a later computer update to the same value is kept', () => {
    const task = makeSessionModelMemory('mac', vi.fn());
    const model = { sessionId: 'task', agent: 'codex', providerId: 'openai', model: 'gpt-6' };
    task.setEffort('codex', 'openai', 'gpt-6', 'high');
    task.clearEffort('codex', 'openai', 'gpt-6', 'medium');
    applySessionModelPrefPush('mac', { ...model, effort: 'medium' });
    expect(onMac().getEffort('codex', 'openai', 'gpt-6')).toBeUndefined();

    applySessionModelPrefPush('mac', { ...model, effort: 'medium' });
    expect(onMac().getEffort('codex', 'openai', 'gpt-6')).toBe('medium');
  });

  it('wait for one echo per reset sent to the computer', () => {
    const task = makeSessionModelMemory('mac', vi.fn());
    const model = { sessionId: 'task', agent: 'codex', providerId: 'openai', model: 'gpt-6' };
    task.clearEffort('codex', 'openai', 'gpt-6', 'medium');
    task.clearEffort('codex', 'openai', 'gpt-6', 'medium');
    applySessionModelPrefPush('mac', { ...model, effort: 'medium' });
    applySessionModelPrefPush('mac', { ...model, effort: 'medium' });
    expect(onMac().getEffort('codex', 'openai', 'gpt-6')).toBeUndefined();
    applySessionModelPrefPush('mac', { ...model, effort: 'medium' });
    expect(onMac().getEffort('codex', 'openai', 'gpt-6')).toBe('medium');
  });

  it('stop expecting the echo of a reset after a few seconds', () => {
    vi.useFakeTimers();
    try {
      const task = makeSessionModelMemory('mac', vi.fn());
      task.clearEffort('codex', 'openai', 'gpt-6', 'medium');
      vi.advanceTimersByTime(16_000);
      applySessionModelPrefPush('mac', { sessionId: 'task', agent: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'medium' });
      expect(onMac().getEffort('codex', 'openai', 'gpt-6')).toBe('medium');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a computer sharing one task', sharedTaskHostPeer('shared-task', 'mac'), {}],
    ['an unknown agent', 'mac', { agent: 'gemini' }],
    ['a missing provider', 'mac', { providerId: '' }],
    ['a missing model', 'mac', { model: '' }],
    ['values of the wrong type', 'mac', { effort: 42, fast: 'yes' }],
  ])('ignore updates from %s', (_name, deviceId, patch) => {
    applySessionModelPrefPush(deviceId, {
      sessionId: 'task', agent: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'high', fast: true, ...patch,
    });
    const memory = phoneMemory.draftModelMemoryFor(deviceId);
    expect(memory.getEffort('codex', 'openai', 'gpt-6')).toBeUndefined();
    expect(memory.getFast('codex', 'openai', 'gpt-6')).toBeUndefined();
  });
});

const page = ts.createSourceFile(
  'session.tsx',
  readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const pageCallbacks = new Map<string, string>();
(function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
    pageCallbacks.set(node.name.getText(page), node.initializer.arguments[0]?.getText(page) ?? '');
  }
  ts.forEachChild(node, visit);
})(page);
const effortControlSource = ts.transpileModule(
  `const rememberComposerChoice = ${pageCallbacks.get('rememberComposerChoice')};
   return (${pageCallbacks.get('composerEffortShortcut')})();`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;
const isCurrentComposerTaskSource = ts.transpileModule(
  `return (${pageCallbacks.get('isCurrentComposerTask')});`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const account = (providerId: string) => ({ agentKind: 'codex' as const, providerId, model: 'gpt-6' });
const mergedTask = {
  activeSessionModelGroupBinding: { isSourceRoute: true, selection: { type: 'route', id: 'merged:gpt-6' } },
  sessionHostModelGroupsPayload: {
    expandedRoutes: [{ id: 'merged:gpt-6', candidates: [account('account-a'), account('account-b')] }],
  },
};
const customRouteTask = {
  ...mergedTask,
  activeSessionModelGroupBinding: { ...mergedTask.activeSessionModelGroupBinding, isSourceRoute: false },
};

function effortControl(state: Record<string, unknown> = {}) {
  const send = vi.fn();
  const applied = vi.fn(async () => true);
  const env = {
    canConfigureSessionModel: true, composerSelectedSourceDisconnected: false, t: (key: string) => key,
    sessionId: 'task', deviceId: 'mac', isCurrentComposerTask: () => true, currentSession: { model: 'gpt-6' }, maker: {}, showTransientNotice: vi.fn(),
    composerDisplaySession: { providerId: 'account-a', model: 'gpt-6', effort: 'medium' },
    composerDisplayAgentKind: 'codex', composerActiveSourceProvider: { id: 'account-a' },
    composerCatalogModel: { efforts: ['medium', 'high'], supportsFastMode: true },
    composerDisplayRuntimeOptions: null, composerDisplayCapabilities: { hasFastMode: true }, capabilities: { hasFastMode: true },
    composerPillFastOn: false, rowFastEditable: () => true, nextAgentDeviceId: null, composerPreparationIntent: null,
    agentSwitchIntent: null, activeManagedRouteQuickEffort: null, pendingMergedSourceInfo: null,
    activeSessionModelGroupBinding: null, sessionHostModelGroupsPayload: null,
    composerPluginEngine: null, pluginEngineTask: false, pluginEngineSwitchIntent: null,
    pluginEngineTargetIsRemote: false, pluginEngineTargetId: null,
    stableRunControlAction: applied, stableWriteSessionAgentSwitchIntent: applied, stableSelectComposerPluginEngine: applied,
    stableUpdatePendingRouteDeferredEffort: applied,
    resolvePluginEngineEffort, PLUGIN_ENGINE_DEFAULT_MODEL, isModelSetSuperseded, rememberModelChoice,
    remoteAgentModelMemoryFor: otherComputerMemory.remoteAgentModelMemoryFor,
    sessionModelMemory: makeSessionModelMemory('mac', send),
    ...state,
  };
  return { send, control: new Function(...Object.keys(env), effortControlSource)(...Object.values(env)) };
}

describe('the effort and speed control beside the input box', () => {
  it.each([
    ['the running model', {}],
    ['a model picked for the next message', { agentSwitchIntent: { targetAgentKind: 'codex' } }],
    ['an ordinary model picked while a custom route still runs the task', {
      ...customRouteTask, agentSwitchIntent: { targetAgentKind: 'codex' }, composerPreparationIntent: {},
    }],
  ])('remembers changes to %s', async (_name, state) => {
    const { control, send } = effortControl(state);
    await control.onEffortChange('high');
    await control.speed.onChange(true);
    expect(onMac().getEffort('codex', 'account-a', 'gpt-6')).toBe('high');
    expect(onMac().getFast('codex', 'account-a', 'gpt-6')).toBe(true);
    expect(send.mock.calls.map((call) => call[3])).toEqual([{ effort: 'high' }, { fast: true }]);
  });

  it.each([
    ['the running merged model', {}],
    ['a merged model picked for the next message', {
      pendingMergedSourceInfo: {
        efforts: ['medium', 'high'], effort: 'medium', effortLabel: '',
        source: { agent: 'codex', providerId: 'account-a', modelId: 'gpt-6', agentDeviceId: null },
      },
    }],
  ])('remembers %s for every account it may run on', async (_name, state) => {
    const { control, send } = effortControl({ ...mergedTask, ...state });
    await control.onEffortChange('high');
    expect(onMac().getEffort('codex', 'account-a', 'gpt-6')).toBe('high');
    expect(onMac().getEffort('codex', 'account-b', 'gpt-6')).toBe('high');
    expect(send.mock.calls).toEqual([['codex', 'account-a', 'gpt-6', { effort: 'high' }]]);
  });

  it('leaves the remembered effort alone when only the speed changes', async () => {
    onMac().setEffort('codex', 'account-b', 'gpt-6', 'high');
    await effortControl(mergedTask).control.speed.onChange(true);
    expect(onMac().getFast('codex', 'account-b', 'gpt-6')).toBe(true);
    expect(onMac().getEffort('codex', 'account-b', 'gpt-6')).toBe('high');
    expect(onMac().getEffort('codex', 'account-a', 'gpt-6')).toBeUndefined();
  });

  it('remembers a model on another computer under that computer', async () => {
    const { control, send } = effortControl({ nextAgentDeviceId: 'studio' });
    await control.onEffortChange('high');
    expect(otherComputerMemory.remoteAgentModelMemoryFor('studio').getEffort('codex', 'account-a', 'gpt-6')).toBe('high');
    expect(onMac().getEffort('codex', 'account-a', 'gpt-6')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['the running model', {}],
    ['a model picked for the next message', { agentSwitchIntent: { targetAgentKind: 'codex' } }],
    ['a merged model picked for the next message', { pendingMergedSourceInfo: { efforts: ['medium', 'high'], effortLabel: '', source: null } }],
    ['a plugin engine model', { composerPluginEngine: { modelId: 'gemini', engine: { providerId: 'acp-plugin:agy', models: [{ id: 'gemini', efforts: ['low', 'high'] }] } } }],
    ['a custom route', { activeSessionModelGroupBinding: { selection: { type: 'route', id: 'mine' } }, activeManagedRouteQuickEffort: { efforts: ['medium', 'high'], effort: 'medium' } }],
  ])('does nothing for %s once the page shows another task or computer', async (_name, state) => {
    const isShowing = (deviceId: string, sessionId: string) => new Function(
      'deviceId', 'sessionId', isCurrentComposerTaskSource,
    )(deviceId, sessionId) as (deviceId: string, sessionId: string) => boolean;
    for (const [showing, applies] of [[isShowing('mac', 'next-task'), false], [isShowing('studio', 'task'), false], [isShowing('mac', 'task'), true]] as const) {
      const apply = vi.fn(async () => true);
      const follow = vi.fn();
      const { control } = effortControl({
        stableRunControlAction: apply, stableWriteSessionAgentSwitchIntent: apply,
        stableSelectComposerPluginEngine: apply, stableUpdatePendingRouteDeferredEffort: apply,
        ...state, isCurrentComposerTask: showing,
        ...('activeManagedRouteQuickEffort' in state
          ? { activeManagedRouteQuickEffort: { ...state.activeManagedRouteQuickEffort, onChange: apply, customOption: { label: 'Follow the route', onSelect: follow } } } : {}),
      });
      expect(await control.onEffortChange('high')).toBe(applies);
      expect(await control.speed?.onChange(true) ?? applies).toBe(applies);
      expect(apply.mock.calls.length > 0).toBe(applies);
      control.followOption?.onSelect();
      expect(follow.mock.calls.length > 0).toBe(applies && Boolean(control.followOption));
    }
  });

  it('remembers a plugin engine model', async () => {
    const { control } = effortControl({
      composerPluginEngine: {
        modelId: 'gemini', effort: 'low',
        engine: { providerId: 'acp-plugin:agy', models: [{ id: 'gemini', efforts: ['low', 'high'], defaultEffort: 'low' }] },
      },
    });
    await control.onEffortChange('high');
    expect(onMac().getEffort('acp', 'acp-plugin:agy', 'gemini')).toBe('high');
  });

  it.each([
    ['the computer did not apply it', { stableRunControlAction: async () => false }],
    ['a custom route runs the task', customRouteTask],
  ])('remembers nothing when %s', async (_name, state) => {
    const { control, send } = effortControl(state);
    await control.onEffortChange('high');
    await control.speed.onChange(true);
    expect(onMac().getEffort('codex', 'account-a', 'gpt-6')).toBeUndefined();
    expect(onMac().getFast('codex', 'account-a', 'gpt-6')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
