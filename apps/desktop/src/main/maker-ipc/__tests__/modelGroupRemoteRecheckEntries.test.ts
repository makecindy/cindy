import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { modelGroupCandidateKey } from '../../../shared/modelGroups';
import { resolveModelGroupWithRemoteRecheck } from '../../model-groups/remoteRecheckCore';

function applyModelGroupAdapterExpression(): string {
  const source = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true);
  let expression = '';
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'applyModelGroup') {
      if (expression) throw new Error('multiple applyModelGroup adapters');
      expression = node.initializer.getText(source);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return expression;
}

function compile(expression: string, bindings: Record<string, unknown>) {
  const js = ts.transpileModule(`return ${expression};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = {
    resolveModelGroupWithRemoteRecheck,
    modelGroupCandidateKey,
    isPluginEngineEffort: () => false,
    readDesktopModelGroupTaskAccount: () => undefined,
    workerModelGroupRouteAxes: () => ({ agentKind: 'codex', agentDeviceId: null }),
    ...bindings,
  };
  return new Function(...Object.keys(context), js)(...Object.values(context));
}

describe('model-group remote recheck on set_session_runtime', () => {
  it('rechecks remote sources before reporting that a model group has no available route', async () => {
    let remoteReady = false;
    const refreshAutoModelGroupRoutes = vi.fn(async (options?: { waitRemote?: boolean; forceRemote?: boolean }) => {
      if (options?.forceRemote) remoteReady = true;
    });
    const resolve = vi.fn(async () => (remoteReady
      ? {
          outcome: 'routed' as const, groupName: 'group', modelName: 'Target', sourceName: 'Provider', why: 'order', quota: null,
          route: { agentKind: 'codex' as const, providerId: 'provider', model: 'target' }, trace: [],
        }
      : {
          outcome: 'unavailable' as const, groupName: 'group', trace: [{
            agentKind: 'codex' as const, providerId: 'remote', model: 'target', agentDeviceId: 'studio',
            state: 'skipped' as const, why: 'unavailable' as const,
          }],
        }));
    const writeConcrete = vi.fn(async () => ({
      ok: true as const, status: 'applied' as const, generation: 2,
      effectiveProfile: { agentKind: 'codex', agentDeviceId: null, model: 'target', providerId: 'provider', effort: null, fastMode: false },
      pendingMutation: null,
    }));
    const bindModelGroupSession = vi.fn();
    const applyModelGroup = compile(applyModelGroupAdapterExpression(), {
      maker: { getSessionMeta: async () => null },
      refreshAutoModelGroupRoutes,
      desktopModelGroupRuntime: { resolver: { resolve, commit: vi.fn() }, refreshAutoModelGroupRoutes },
      getSessionRuntimeControlSnapshot: () => ({ generation: 1 }),
      withSendToSessionLock: async (_sessionId: string, run: () => Promise<unknown>) => run(),
      agentSwitchPending: new Map(),
      readSessionRuntimeProfiles: async () => ({
        effective: { agentKind: 'codex', agentDeviceId: null, model: 'old', providerId: 'old', effort: null, fastMode: false },
      }),
      readAcpSessionRuntimeProfiles: vi.fn(),
      pinRoutedLocalSource: async () => undefined,
      bindModelGroupSession,
      pendingModelGroupChoiceRevision: () => 0,
    });
    const result = await applyModelGroup({
      targetSessionId: 'session-1', modelGroup: 'group', expectedGeneration: 1,
      beforeMutation: vi.fn(), writeConcrete,
    });
    expect(result).toMatchObject({ ok: true, status: 'applied', modelGroup: 'group' });
    expect(refreshAutoModelGroupRoutes.mock.calls.at(-1)).toEqual([{ waitRemote: true, forceRemote: true }]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(writeConcrete).toHaveBeenCalledOnce();
    expect(bindModelGroupSession).toHaveBeenCalledOnce();
  });
});
