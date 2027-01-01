import { assertToolLifecycleBudget, assertToolLifecycleVerdict, canRewriteToolResult, mergeToolResult, toolResultLengthMatches, toolResultReplacementMode, toolResultTextLength, type ToolLifecycleControl, type ToolLifecycleVerdict, type ToolResultLengthFilter } from '@cindy/maker-core/tool-lifecycle';
import type { GhostToolPointData } from '../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { type createRuntimePluginControl, RuntimePluginControlError } from './runtimeControl.js';

export function createPluginToolLifecycle(deps: {
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  control(): ReturnType<typeof createRuntimePluginControl>;
  resultFilter?(sessionId: string): ToolResultLengthFilter | undefined;
}): ToolLifecycleControl {
  return {
    enabled: (sessionId, phase) => {
      const settings = deps.readSettings(sessionId);
      if (phase) return !!settings?.[phase === 'call' ? 'will-tool-call' : 'did-tool-result']?.length;
      return !!(settings?.['will-tool-call']?.length || settings?.['did-tool-result']?.length);
    },
    resultFilter: deps.resultFilter ? sessionId => deps.resultFilter!(sessionId) : undefined,
    async run(sessionId, event, signal) {
      const point = event.phase === 'call' ? 'will-tool-call' : 'did-tool-result';
      const targets = deps.readSettings(sessionId)?.[point];
      if (!targets?.length) return {};
      if (point === 'did-tool-result' && !toolResultLengthMatches(
        toolResultTextLength(event.engine, event.result),
        deps.resultFilter?.(sessionId),
      )) return {};
      const skipOptimization = point === 'did-tool-result' &&
        targets.some((target) => target.onFailure === 'skip-optimization');
      let verdict: ToolLifecycleVerdict = {};
      let bodyReplaced = false;
      let inputError: Error | undefined;
      try { assertToolLifecycleBudget(event); } catch (error) { inputError = error as Error; }
      const pending = deps.control().run<GhostToolPointData>(point, sessionId, async () => ({ ...event, sessionId }),
        async (result, data, assertCurrent) => {
          if (result.action !== 'tool') return;
          assertToolLifecycleVerdict(event, result.tool, { result: data.result, bodyReplaced });
          assertCurrent();
          if (result.tool.decision === 'deny') throw new RuntimePluginControlError('block', result.ghostId, false, result.tool.reason);
          const next = { ...verdict, ...result.tool,
            ...(result.tool.additionalContext ? { additionalContext: [verdict.additionalContext, result.tool.additionalContext].filter(Boolean).join('\n') } : {}),
            ...('result' in result.tool && canRewriteToolResult(event.engine)
              ? { result: mergeToolResult(data.result, result.tool.result, toolResultReplacementMode(event.engine)) } : {}),
          };
          assertToolLifecycleBudget(next);
          verdict = next;
          if ('result' in result.tool && (toolResultReplacementMode(event.engine) === 'replace'
            || (result.tool.result as Record<string, unknown>)?.content !== undefined)) bodyReplaced = true;
          if (!Object.keys(result.tool).length) return data;
          return { ...data, ...(result.tool.input ? { input: result.tool.input } : {}),
            ...('result' in result.tool ? { result: verdict.result } : {}) };
        }, signal, inputError);
      if (!pending) return {};
      try { await pending; return verdict; }
      catch (error) {
        if (error instanceof RuntimePluginControlError && error.failure && error.reason === 'selection-changed') return {};
        if (error instanceof RuntimePluginControlError && error.action === 'block') return { decision: 'deny', reason: error.reason || 'Plugin tool hook blocked this operation' };
        if (error instanceof RuntimePluginControlError
          ? error.action === 'skip-optimization'
          : skipOptimization) return { degraded: true };
        throw error;
      }
    },
  };
}
