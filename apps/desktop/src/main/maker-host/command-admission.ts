import { randomUUID } from 'node:crypto';

import type { CommandConcurrencyGate } from './command-concurrency-gate.js';
import { isHeavyCommand } from './command-load.js';

export interface CommandPermit {
  status: 'admitted' | 'refused' | 'aborted';
  release(): void;
}

export interface CommandAdmissionRequest {
  command: string;
  background?: boolean;
  signal?: AbortSignal;
  giveUpAfterMs?: number;
}

export type AdmitCommand = (request: CommandAdmissionRequest) => Promise<CommandPermit>;

const NOTHING_TO_RELEASE = (): void => {};

export const COMMAND_NOT_STARTED_MESSAGE = 'This command was not started: this computer is already running as many heavy commands as its resource limit allows. '
  + 'Run the same command again to keep its place in the queue, or continue with other work first.';

export const COMMAND_PERMISSION_CHANGED_MESSAGE = 'This command was not started: permissions changed while it was waiting. '
  + 'Run it again if it is still needed.';

export function createCommandAdmission(
  gate: CommandConcurrencyGate,
  scopeId: string,
  onError: (error: unknown) => void = NOTHING_TO_RELEASE,
): AdmitCommand {
  return async ({ command, background = false, signal, giveUpAfterMs }) => {
    const toolUseId = randomUUID();
    try {
      const admission = await gate.acquire({
        toolUseId,
        sessionId: scopeId,
        heavy: isHeavyCommand(command),
        background,
        releasedOnExit: true,
        signal,
        giveUpAfterMs,
      });
      if (admission === 'aborted' || admission === 'refused') {
        return { status: admission, release: NOTHING_TO_RELEASE };
      }
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        gate.release(toolUseId, 'process-ended', scopeId);
      };
      if (signal?.aborted) {
        release();
        return { status: 'aborted', release: NOTHING_TO_RELEASE };
      }
      return { status: 'admitted', release };
    } catch (error) {
      onError(error);
      return { status: 'admitted', release: NOTHING_TO_RELEASE };
    }
  };
}
