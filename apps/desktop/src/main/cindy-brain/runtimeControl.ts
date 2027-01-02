import { GHOST_CONTROL_POINTS, type GhostControlPointData, type GhostControlPointFailureAction, type GhostOptimizingFailureAction, type GhostRuntimeControlPointResult } from '../../shared/ghost.js';
import type { RuntimePluginPoint, RuntimePluginSettings, RuntimePluginTarget } from '../../shared/pluginRuntime.js';
export interface PayloadPluginScope {
  grant: string;
  isConversationCurrent(): Promise<boolean>;
  isGrantCurrent(): boolean;
  prepareDelivery?(data: GhostControlPointData, installationCurrent: () => boolean): {
    data: GhostControlPointData;
    restoreRequest(request: Record<string, unknown>): Record<string, unknown>;
  } | undefined;
}

export type CompanionPayloadTarget = RuntimePluginTarget & { payloadScope: PayloadPluginScope };
export interface NewTaskPluginScope {
  signal: AbortSignal;
  dispatchCurrent(): boolean;
  resolutionCurrent(): boolean;
}
export type RuntimePluginDispatchTarget = RuntimePluginTarget & {
  payloadScope?: PayloadPluginScope;
  payloadChars?: number;
  newTaskScope?: NewTaskPluginScope;
};
type RuntimeControlPoint = Exclude<RuntimePluginPoint, 'system-prompt'>;

export const RUNTIME_PLUGIN_RESULT_CURRENT = Symbol('runtime-plugin-result-current');
export const RUNTIME_PLUGIN_ALLOW_REASON = Symbol('runtime-plugin-allow-reason');
export const RUNTIME_PLUGIN_RESULT_LOGGED = Symbol('runtime-plugin-result-logged');
export type RuntimePluginControlResult = GhostRuntimeControlPointResult & {
  [RUNTIME_PLUGIN_RESULT_CURRENT]?: () => boolean;
  [RUNTIME_PLUGIN_ALLOW_REASON]?: 'selection-changed' | 'optimization-budget';
  [RUNTIME_PLUGIN_RESULT_LOGGED]?: true;
};

export function markRuntimePluginResultLogged<T extends GhostRuntimeControlPointResult>(result: T): T {
  Object.defineProperty(result, RUNTIME_PLUGIN_RESULT_LOGGED, { value: true });
  return result;
}

function withoutDecision<T extends { decision?: 'deny' | 'ask'; reason?: string }>(verdict: T): Omit<T, 'decision' | 'reason'> {
  const copy: Record<string, unknown> = { ...verdict };
  delete copy.decision;
  delete copy.reason;
  return copy as Omit<T, 'decision' | 'reason'>;
}
const TURN_WAIT_MS = 5_000;
const PAYLOAD_SCALE_CHARS = 1_048_576;
export const MODEL_PAYLOAD_WAIT_CAP_MS = 4_000;
export function modelPayloadRecheckMs(remaining: number): number {
  return Math.max(250, Math.min(GHOST_CONTROL_POINTS['will-model-request'].timeoutMs, remaining));
}

export function isPayloadOptimization(target: RuntimePluginDispatchTarget): boolean {
  return target.onFailure === 'skip-optimization' || !!target.payloadScope;
}

const OPTIMIZATION_REFILL_PER_MS = 500 / 10_000;

function createWaitBudget(limitMs: number, now: () => number, refillPerMs = 0) {
  let remaining = limitMs;
  let active = 0;
  let started = 0;
  let idleSince = 0;
  const available = (time: number) => Math.min(limitMs, remaining + (time - idleSince) * refillPerMs);
  return {
    remaining: () => active ? Math.max(0, remaining - (now() - started)) : available(now()),
    start: () => {
      if (active++ === 0) {
        started = now();
        remaining = available(started);
      }
      return () => {
        if (--active === 0) {
          idleSince = now();
          remaining = Math.max(0, remaining - (idleSince - started));
        }
      };
    },
  };
}
type WaitBudget = ReturnType<typeof createWaitBudget>;

export type RuntimePluginOptimizationDiagnostic =
  | 'optimization-budget'
  | 'transform-rejected'
  | 'request-too-large'
  | 'plugin-unchanged'
  | 'selection-changed';

export class RuntimePluginControlError extends Error {
  constructor(
    readonly action: Exclude<GhostControlPointFailureAction, 'allow'> | GhostOptimizingFailureAction,
    readonly pluginId: string,
    readonly failure: boolean,
    readonly reason = '',
    readonly diagnostic?: RuntimePluginOptimizationDiagnostic,
  ) {
    super(`Runtime plugin ${action}: ${pluginId}`);
    this.name = 'RuntimePluginControlError';
  }
}

class RuntimePluginWaitBudgetError extends Error {
  constructor() {
    super('Runtime plugin wait budget exhausted');
    this.name = 'RuntimePluginWaitBudgetError';
  }
}

class RuntimePluginApprovalChangedError extends Error {
  constructor() {
    super('Runtime plugin approval changed');
    this.name = 'RuntimePluginApprovalChangedError';
  }
}

export function createRuntimePluginControl(deps: {
  readSettings(sessionId: string): RuntimePluginSettings | undefined;
  readTaskSettings?(sessionId: string): RuntimePluginSettings | undefined;
  captureOwner(): () => boolean;
  screen(point: RuntimeControlPoint, data: GhostControlPointData, target: RuntimePluginDispatchTarget, timeoutMs?: number): Promise<RuntimePluginControlResult>;
  onApplied?(pluginId: string, sessionId: string): void;
  onHostFailure?(): void;
  warmSession?(sessionId: string): void;
  now?(): number;
}) {
  const now = deps.now ?? (() => performance.now());
  const turns = new Map<string, { budget: WaitBudget; optimization: WaitBudget; current: () => boolean }>();
  const startTurn = (sessionId: string) => {
    const turn = {
      budget: createWaitBudget(TURN_WAIT_MS, now),
      optimization: createWaitBudget(TURN_WAIT_MS, now, OPTIMIZATION_REFILL_PER_MS),
      current: deps.captureOwner(),
    };
    turns.set(sessionId, turn);
    return turn;
  };
  return {
    beginTurn: (sessionId: string) => startTurn(sessionId).budget,
    warmSession: (sessionId: string) => { deps.warmSession?.(sessionId); },
    forgetSession: (sessionId: string) => { turns.delete(sessionId); },
    requestBudget: () => createWaitBudget(1_000, now),
    run<Data extends GhostControlPointData>(
      point: RuntimeControlPoint,
      sessionId: string,
      readData: () => Promise<Data>,
      apply: (
        result: GhostRuntimeControlPointResult,
        data: Data,
        assertCurrent: () => void,
        markApplied: () => void,
      ) => Promise<Data | void>,
      signal?: AbortSignal,
      inputError?: Error,
      requestBudget?: WaitBudget,
      scope?: {
        taskSelectionOnly?: boolean;
        explicitTaskSelection?: boolean;
        independentTurnBudget?: boolean;
        payloadChars?: number;
        companionPayloadTargets?: readonly CompanionPayloadTarget[];
        onCompanionRewrite?(isCurrent: () => Promise<boolean>): void;
        onDiagnostic?(reason: RuntimePluginOptimizationDiagnostic): void;
        onApplied?(pluginId: string): void;
      },
    ): Promise<Data> | undefined {
      const taskOnly = point === 'will-model-request' && scope?.taskSelectionOnly === true;
      const explicit = taskOnly || (point === 'will-model-request' && scope?.explicitTaskSelection === true);
      const read = explicit && deps.readTaskSettings ? deps.readTaskSettings : deps.readSettings;
      const selected = read(sessionId)?.[point];
      const companionTargets = point === 'will-model-request' && !taskOnly
        ? scope?.companionPayloadTargets?.filter(target => !selected?.some(item => item.pluginId === target.pluginId))
        : undefined;
      const targets: readonly RuntimePluginDispatchTarget[] | undefined = companionTargets?.length
        ? [...(selected ?? []), ...companionTargets] : selected;
      const taskPicked = new Set((deps.readTaskSettings
        ? deps.readTaskSettings(sessionId)?.[point] ?? []
        : selected ?? []).map(target => target.pluginId));
      if (!targets?.length) return undefined;
      const optimizationOnly = point === 'will-model-request' && targets.every(target => target.onFailure === 'skip-optimization');
      const payloadChars = scope?.payloadChars ?? 0;
      const payloadBudget = point === 'will-model-request' && !inputError && payloadChars > PAYLOAD_SCALE_CHARS
        ? createWaitBudget(Math.min(MODEL_PAYLOAD_WAIT_CAP_MS,
          GHOST_CONTROL_POINTS[point].timeoutMs + Math.ceil(1_000 * payloadChars / PAYLOAD_SCALE_CHARS)), now)
        : undefined;
      let turnBudget: WaitBudget;
      if (point === 'will-model-request' && scope?.independentTurnBudget) {
        turnBudget = createWaitBudget(TURN_WAIT_MS, now);
      } else if (point === 'will-search-memory' || point === 'will-tool-call' || point === 'did-tool-result') {
        turnBudget = createWaitBudget(GHOST_CONTROL_POINTS[point].timeoutMs, now);
      } else {
        const saved = turns.get(sessionId);
        const turn = saved?.current() ? saved : startTurn(sessionId);
        turnBudget = optimizationOnly ? turn.optimization : turn.budget;
      }
      const selection = JSON.stringify(selected);
      const ownerCurrent = deps.captureOwner();
      const assertCurrent = () => {
        if (signal?.aborted || !ownerCurrent()
          || JSON.stringify(read(sessionId)?.[point]) !== selection) {
          throw new RuntimePluginControlError('block', '', true, 'selection-changed');
        }
      };
      return (async () => {
        assertCurrent();
        if (optimizationOnly && !payloadBudget && turnBudget.remaining() < (requestBudget?.remaining() ?? GHOST_CONTROL_POINTS[point].timeoutMs)) {
          throw new RuntimePluginControlError('skip-optimization', targets[0].pluginId, true, '', 'optimization-budget');
        }
        let data = await readData();
        const initialData = data;
        let silentDiagnostic: RuntimePluginOptimizationDiagnostic | undefined;
        const noteSilentDiagnostic = (reason: RuntimePluginOptimizationDiagnostic) => {
          if (!silentDiagnostic || (silentDiagnostic === 'plugin-unchanged' && reason !== 'plugin-unchanged')) {
            silentDiagnostic = reason;
          }
        };
        let beforeScoped: Data | undefined;
        const scopedTransforms: Array<{ scope: PayloadPluginScope; installationCurrent?: () => boolean }> = [];
        const appliedControls = new Map<string, () => boolean>();
        const appliedScopedControls = new Map<string, () => boolean>();
        const noteApplied = (pluginId: string, current: () => boolean, changed = true) => {
          try {
            if (!current()) return;
            if (changed) scope?.onApplied?.(pluginId);
            deps.onApplied?.(pluginId, sessionId);
          } catch { }
        };
        const ask = async (target: RuntimePluginDispatchTarget) => {
          assertCurrent();
          if (inputError) throw inputError;
          const scaled = payloadBudget && isPayloadOptimization(target);
          const budgets = scaled ? [payloadBudget] : requestBudget ? [turnBudget, requestBudget] : [turnBudget];
          const timeoutMs = Math.min(scaled ? MODEL_PAYLOAD_WAIT_CAP_MS : GHOST_CONTROL_POINTS[point].timeoutMs,
            ...budgets.map(budget => budget.remaining()));
          if (timeoutMs <= 0) throw new RuntimePluginWaitBudgetError();
          const release = budgets.map(budget => budget.start());
          try {
            const delivery = payloadChars && isPayloadOptimization(target) ? { ...target, payloadChars } : target;
            return await deps.screen(point, data, delivery, timeoutMs);
          } finally { for (const finish of release) finish(); }
        };
        const applyResult = async (target: RuntimePluginDispatchTarget, answer: { result?: RuntimePluginControlResult; error?: unknown }) => {
          let decisionCurrent: (() => boolean) | undefined;
          let applying = false;
          try {
            if ('error' in answer) throw answer.error;
            const result = answer.result!;
            const current = result[RUNTIME_PLUGIN_RESULT_CURRENT];
            const assertResultCurrent = () => {
              assertCurrent();
              if (current?.() === false) {
                if (point === 'will-tool-call' || point === 'did-tool-result') {
                  throw new RuntimePluginControlError('block', target.pluginId, true, 'selection-changed');
                }
                throw new RuntimePluginApprovalChangedError();
              }
            };
            assertResultCurrent();
            decisionCurrent = () => current?.() !== false;
            if (result.action === 'skip' || result.action === 'block' || result.action === 'skip-optimization') {
              if (target.payloadScope) return;
              const action = result.action !== 'skip-optimization' && !taskPicked.has(target.pluginId)
                ? 'skip-optimization' : result.action;
              throw new RuntimePluginControlError(action, target.pluginId, result.failure, result.reason);
            }
            if (target.payloadScope && result.action === 'transform'
              && 'request' in data && result.request?.model !== data.request?.model) {
              noteSilentDiagnostic('transform-rejected');
              return;
            }
            const ownChoice = taskPicked.has(target.pluginId);
            const applied = result.action === 'tool' && !ownChoice && result.tool
              ? { ...result, tool: withoutDecision(result.tool) }
              : result;
            let adopted = false;
            applying = true;
            const next = await apply(applied, data, assertResultCurrent, () => { adopted = true; });
            applying = false;
            assertResultCurrent();
            if (next && target.payloadScope && result.action === 'transform') {
              scopedTransforms.push({ scope: target.payloadScope, installationCurrent: current });
            }
            if ((deps.onApplied || scope?.onApplied) && (adopted || (next !== undefined && next !== data))) {
              (target.payloadScope ? appliedScopedControls : appliedControls).set(target.pluginId, decisionCurrent);
            }
            if (next === undefined || next === data) {
              if (result.action === 'transform') {
                noteSilentDiagnostic('transform-rejected');
              } else if (result.action === 'allow' && !result[RUNTIME_PLUGIN_RESULT_LOGGED]) {
                noteSilentDiagnostic(result[RUNTIME_PLUGIN_ALLOW_REASON] ?? 'plugin-unchanged');
              }
            }
            data = next ?? data;
          } catch (error) {
            assertCurrent();
            if (error instanceof RuntimePluginControlError) {
              if (!error.failure && error.action !== 'skip-optimization' && decisionCurrent)
                noteApplied(target.pluginId, decisionCurrent, false);
              throw error;
            }
            deps.onHostFailure?.();
            const diagnostic: RuntimePluginOptimizationDiagnostic | undefined = inputError !== undefined && error === inputError
              ? 'request-too-large'
              : error instanceof RuntimePluginWaitBudgetError
                ? 'optimization-budget'
                : error instanceof RuntimePluginApprovalChangedError
                  ? 'selection-changed'
                  : applying ? 'transform-rejected' : undefined;
            if (target.onFailure !== 'allow') {
              throw new RuntimePluginControlError(target.onFailure, target.pluginId, true, '', diagnostic);
            }
            if (diagnostic) noteSilentDiagnostic(diagnostic);
          }
        };
        if (point === 'will-compose-context' || point === 'will-search-memory') {
          const answers = await Promise.all(targets.map(async target => {
            try { return { result: await ask(target) }; }
            catch (error) { return { error }; }
          }));
          for (let i = 0; i < targets.length; i++) await applyResult(targets[i], answers[i]);
        } else for (const target of targets) {
          if (target.payloadScope) beforeScoped ??= data;
          if ((point === 'will-tool-call' || point === 'did-tool-result') && turnBudget.remaining() <= 0) break;
          let answer;
          try { answer = { result: await ask(target) }; }
          catch (error) { answer = { error }; }
          await applyResult(target, answer);
        }
        if (scopedTransforms.length) {
          const conversations = new Set(scopedTransforms.map(({ scope }) => scope.isConversationCurrent));
          const recheckFailure = async () => {
            const remaining = modelPayloadRecheckMs(
              payloadBudget?.remaining() ?? Math.min(turnBudget.remaining(), requestBudget?.remaining() ?? Infinity));
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), remaining); });
            try {
              const current = await Promise.race([
                Promise.all([...conversations].map(check => check().catch(() => false)))
                  .then(results => results.every(Boolean)),
                timeout,
              ]);
              assertCurrent();
              if (current === 'timeout') return 'optimization-budget' as const;
              return current && scopedTransforms.every(({ scope, installationCurrent }) =>
                scope.isGrantCurrent() && installationCurrent?.() !== false) ? undefined : 'selection-changed' as const;
            } finally {
              clearTimeout(timer);
            }
          };
          const failure = await recheckFailure();
          if (failure) {
            data = beforeScoped ?? data;
            noteSilentDiagnostic(failure);
          } else {
            const noteScopedApplied = () => {
              for (const [pluginId, current] of appliedScopedControls) noteApplied(pluginId, current);
              appliedScopedControls.clear();
            };
            if (scope?.onCompanionRewrite) {
              scope.onCompanionRewrite(async () => {
                const deferredFailure = await recheckFailure();
                if (deferredFailure) {
                  scope.onDiagnostic?.(deferredFailure);
                  return false;
                }
                noteScopedApplied();
                return true;
              });
            } else {
              noteScopedApplied();
            }
          }
        }
        for (const [pluginId, current] of appliedControls) {
          noteApplied(pluginId, current);
        }
        if (data === initialData && silentDiagnostic) {
          scope?.onDiagnostic?.(silentDiagnostic);
        }
        return data;
      })();
    },
  };
}
