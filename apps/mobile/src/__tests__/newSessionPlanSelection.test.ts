import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import {
  defaultPermissionModeForNewSessionAgent, resolvePermissionModeForNewSessionAgent, withStartingPermission, type NewSessionDraft,
} from '@/session/newSession';

const page = ts.createSourceFile('new.tsx', readFileSync('app/sessions/new.tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function pageCallback(name: string, bindings: Record<string, unknown>) {
  let source = '';
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(page) === name && node.initializer && ts.isCallExpression(node.initializer)) {
      source = node.initializer.arguments[0].getText(page);
    }
    ts.forEachChild(node, visit);
  };
  visit(page);
  return runInNewContext(ts.transpileModule(`(${source})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, bindings);
}

function openTask(permissionMode: string, preferencesLoaded: boolean) {
  const loaded = { lastPermissionMode: 'bypassPermissions', permissionModeByAgent: {} };
  const task = { draft: { agentKind: 'claude-code', model: 'a', permissionMode } as NewSessionDraft };
  const preferences = { current: preferencesLoaded ? loaded : null };
  const returnTo = { current: 'auto' };
  const loadPreferences = async () => { preferences.current = loaded; };
  const bindings = {
    creating: false, selectedDeviceId: 'pc-a', selectedDeviceRef: { current: 'pc-a' }, runtimeActionSeqRef: { current: 0 },
    draft: task.draft, displayPermissionMode: 'auto', activePluginEngine: null,
    newSessionPreferences: preferences.current, newSessionPreferencesRef: preferences, prePlanPermissionModeRef: returnTo,
    userTouchedRuntimeRef: { current: false }, explicitProviderModelSelectionRef: { current: null }, catalogReadyRef: { current: true },
    deviceProvidersRef: { current: { providers: [] } }, draftMemory: { getFast: () => false },
    setDraft: (update: (current: NewSessionDraft) => NewSessionDraft) => { task.draft = update(task.draft); },
    capabilitiesForSelection: async () => {
      await loadPreferences();
      return { permissionModes: ['ask', 'auto', 'plan', 'bypassPermissions'].map((id) => ({ id })) };
    },
    waitHostDraftDefaults: loadPreferences,
    pickAgentDefaultRuntime: ({ agentKind }: { agentKind: string }) => ({ agentKind, model: 'b', effort: 'high', providerId: null }),
    buildMobileModelSections: () => ({ sections: [] }), flattenProviderSections: () => [], flatModelsForUnsupportedHost: () => undefined,
    hostRuntimeFor: () => null, rememberedDraftEffortFor: () => null, confirmFullAccessChange: async () => true, saveNewSessionPreferences: async () => {},
    defaultPermissionModeForNewSessionAgent, resolvePermissionModeForNewSessionAgent, withStartingPermission,
    ...Object.fromEntries(['setPluginEngineChoice', 'setModelGroupChoice', 'setRemoteAgentChoice', 'setAgentPickerOpen',
      'requestHostChoiceWrite', 'persistModelPreferences', 'writeHostModelGroupChoice', 'isSharedTaskPeer'].map((name) => [name, vi.fn()])),
  };
  return { task, returnTo, bindings };
}

const choices = {
  model: (bindings: Record<string, unknown>) => pageCallback('selectUnifiedModel', bindings)({ agent: 'codex', modelId: 'b', providerId: null, effort: 'high' }),
  'model on another computer': (bindings: Record<string, unknown>) =>
    pageCallback('selectUnifiedModel', bindings)({ agent: 'codex', modelId: 'b', providerId: null, effort: 'high' }, { deviceId: 'pc-b' }),
  agent: (bindings: Record<string, unknown>) => pageCallback('switchAgent', bindings)('codex'),
};

it.each((Object.keys(choices) as (keyof typeof choices)[]).flatMap((choice) => [true, false].flatMap((preferencesLoaded) =>
  ['plan', 'auto'].map((permissionMode) => ({ choice, preferencesLoaded, permissionMode })))),
)('keeps plan mode and applies the default permission outside it: %j', async ({ choice, preferencesLoaded, permissionMode }) => {
  const { task, returnTo, bindings } = openTask(permissionMode, preferencesLoaded);
  await choices[choice](bindings);
  await vi.waitFor(() => expect(task.draft.agentKind).toBe('codex'));
  expect(task.draft.permissionMode).toBe(permissionMode === 'plan' ? 'plan' : 'bypassPermissions');
  if (permissionMode === 'plan') expect(returnTo.current).toBe('bypassPermissions');
});
