import type { SubagentChildRun, SubagentRunDetail, SubagentRunDetailResponse } from '@cindy/maker-shared/subagent-workspace';
import type { DeviceLinkContextValue } from './DeviceLinkContext';

export interface PiSubagentTarget {
  deviceId: string;
  sessionId: string;
  runIdOrAlias: string;
}

export type PiSubagentControlAction = 'steer' | 'follow_up' | 'resume' | 'stop';
export type PiSubagentInvoke = DeviceLinkContextValue['invoke'];

/** Mirrors the desktop detail composer; the target validates the live parent again on write. */
export function piSubagentAvailableActions(run: SubagentRunDetail, child: SubagentChildRun | undefined, parentIsPi: boolean) {
  const childActive = !child || child.status === 'running' || child.status === 'queued';
  const running = run.status === 'running';
  const canSend = running && run.capabilities.steer && childActive;
  const resultReady = child?.resultReady ?? Boolean(child?.output?.trim());
  return {
    followUp: canSend,
    steer: canSend && !resultReady,
    resume: !running && run.capabilities.resume && parentIsPi,
    stop: running && run.capabilities.stop && childActive,
  };
}

/** The data-owning device is the only authority for run state and controls. */
export async function readPiSubagentDetail(
  invoke: PiSubagentInvoke,
  target: PiSubagentTarget,
  preSend: () => void,
): Promise<SubagentRunDetail | null> {
  const response = await invoke<SubagentRunDetailResponse>(target.deviceId,
    'local-db:subagent-runs:detail', [{
      sessionId: target.sessionId, provider: 'pi', runIdOrAlias: target.runIdOrAlias,
    }], { preSend, noResultCache: true });
  const run = response.supported ? response.run : null;
  return run?.provider === 'pi' && run.parentSessionId === target.sessionId ? run : null;
}

/** One user action becomes exactly one existing Device Link write; ambiguous results are not replayed. */
export async function controlPiSubagent(
  invoke: PiSubagentInvoke,
  target: PiSubagentTarget,
  run: SubagentRunDetail,
  action: PiSubagentControlAction,
  message: string | undefined,
  childId: string | undefined,
  preSend: () => void,
): Promise<boolean> {
  const response = await invoke<{ ok: boolean; controlled: number }>(target.deviceId,
    'maker:pi-subagent:control', [{
      sessionId: target.sessionId,
      taskId: run.parentToolUseId ?? run.logicalAgentId,
      action,
      ...(message === undefined ? {} : { message }),
      ...(childId ? { childId } : {}),
    }], { preSend, noResultCache: true });
  return response.ok === true && response.controlled > 0;
}
