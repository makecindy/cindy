import { assertToolLifecycleBudget, assertToolLifecycleVerdict, canRewriteToolResult, mergeToolResult, toolResultReplacementMode, type ToolLifecycleControl, type ToolLifecycleVerdict } from '@cindy/maker-core/tool-lifecycle';
import type { GhostToolPointData } from '../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { type createRuntimePluginControl, RuntimePluginControlError } from './runtimeControl.js';

export function createPluginToolLifecycle(deps: {
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  control(): ReturnType<typeof createRuntimePluginControl>;
  /** Simulation-only observation before failures are reduced to native verdicts. */
  onVerdictFailure?(): void;
}): ToolLifecycleControl {
  return {
    enabled: (sessionId, phase) => {
      const settings = deps.readSettings(sessionId);
      if (phase) return !!settings?.[phase === 'call' ? 'will-tool-call' : 'did-tool-result']?.length;
      return !!(settings?.['will-tool-call']?.length || settings?.['did-tool-result']?.length);
    },
    async run(sessionId, event, signal) {
      const point = event.phase === 'call' ? 'will-tool-call' : 'did-tool-result';
      const targets = deps.readSettings(sessionId)?.[point];
      if (!targets?.length) return {};
      // `did-tool-result` 只是纯优化节点(改写/补充已跑完的工具结果):用户给它选了
      // `skip-optimization` 时,钩子超时、抛错或预算耗尽直接用原始结果放行,不把已经
      // 拿到的工具结果判成失败。`block` 行为不变(仍返回 deny)。
      const skipOptimization = point === 'did-tool-result' &&
        targets.some((target) => target.onFailure === 'skip-optimization');
      let verdict: ToolLifecycleVerdict = {};
      // 链上状态:是否已有插件明确给出过正文。后续插件只改 details/isError 时不再要求 content。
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
          return { ...data, ...(result.tool.input ? { input: result.tool.input } : {}),
            ...('result' in result.tool ? { result: verdict.result } : {}) };
        }, signal, inputError);
      if (!pending) return {};
      try { await pending; return verdict; }
      catch (error) {
        if (error instanceof RuntimePluginControlError && error.failure && error.reason === 'selection-changed') return {};
        if (error instanceof RuntimePluginControlError && error.failure) deps.onVerdictFailure?.();
        if (error instanceof RuntimePluginControlError && error.action === 'block') return { decision: 'deny', reason: error.reason || 'Plugin tool hook blocked this operation' };
        // 插件自报的拒绝(action 有归属)只按它自己的策略走;其余错误(超时/异常/预算/
        // 钩子内部中止)在本节点选了 skip-optimization 时一律放行原结果。
        if (error instanceof RuntimePluginControlError
          ? error.action === 'skip-optimization'
          : skipOptimization) return { degraded: true };
        throw error;
      }
    },
  };
}
