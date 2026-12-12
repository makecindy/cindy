import type { BackgroundTaskOutputTailResult } from '../../../desktop/src/shared/backgroundTaskOutput.js';
import {
  readOutputTailForSession, readWorkflowProgressForTask, type BackgroundTaskReadSources,
} from '../../../desktop/src/main/maker-ipc/backgroundTaskReadsCore.js';
import { MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.js';
import type { IpcHandler } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import { registerStopAgentTaskHandler } from '../../../desktop/src/main/maker-ipc/stopAgentTaskHandler.js';
import type { createHostPiSubagentControl } from '../agent/pi-subagent-control.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

type TailResult<Ok extends boolean> = Extract<BackgroundTaskOutputTailResult, { ok: Ok }>;

export interface MakerBackgroundTaskControlDeps {
  readonly piSubagent: Pick<ReturnType<typeof createHostPiSubagentControl>, 'control' | 'stopDetachedTask' | 'getLiveSession'>;
  readonly readSources: BackgroundTaskReadSources;
}

export const MAKER_BACKGROUND_TASK_CONTROL_RESULT_FIELDS = {
  'maker:agent-task:stop': { result: { ok: 'required' } },
  'maker:background-task:output-tail': {
    'result|0': { ok: 'required', text: 'required', size: 'required', ageMs: 'required', truncated: 'required' } satisfies ResultFields<TailResult<true>>,
    'result|1': { ok: 'required', reason: 'required' } satisfies ResultFields<TailResult<false>>,
  },
  'maker:pi-subagent:control': { result: { ok: 'required', controlled: 'required' } },
} as const satisfies HostIpcResultFields;

export function makerBackgroundTaskControlIpcBindings(deps: MakerBackgroundTaskControlDeps): Record<string, HostIpcBinding> {
  const handlers = new Map<string, IpcHandler>();
  registerStopAgentTaskHandler({ handle: (channel, handler) => { handlers.set(channel, handler); } }, {
    getLiveSession: sessionId => deps.piSubagent.getLiveSession(sessionId),
    stopDetachedTask: (sessionId, taskId) => deps.piSubagent.stopDetachedTask(sessionId, taskId),
  });
  const stop = handlers.get(MAKER_INVOKE.STOP_AGENT_TASK)!;
  return {
    [MAKER_INVOKE.STOP_AGENT_TASK]: args => stop(undefined, ...args),
    [MAKER_INVOKE.CONTROL_PI_SUBAGENT]: ([input]) => deps.piSubagent.control(input),
    [MAKER_INVOKE.READ_BACKGROUND_TASK_OUTPUT_TAIL]: ([sessionId, taskId]) => readOutputTailForSession(deps.readSources, sessionId, taskId),
    [MAKER_INVOKE.GET_WORKFLOW_PROGRESS]: ([sessionId, taskId]) => readWorkflowProgressForTask(deps.readSources, sessionId, taskId),
  };
}
