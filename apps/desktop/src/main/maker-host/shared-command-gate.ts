import type { CodexCommandGateAdapter } from '@cindy/maker-core';

import { resourceGovernor } from '../resource-governor/index.js';
import { createCodexCommandGate } from './codex-command-gate.js';
import { createCommandAdmission, type AdmitCommand } from './command-admission.js';
import { createCommandConcurrencyGate, type CommandConcurrencyGate } from './command-concurrency-gate.js';
import { underCpuPressure } from './cpu-pressure.js';
import { desktopMakerLogger } from './logger-adapter.js';

let gate: CommandConcurrencyGate | undefined;

export function sharedCommandGate(): CommandConcurrencyGate {
  gate ??= createCommandConcurrencyGate({
    readMaxConcurrent: () => resourceGovernor().commandLimits(),
    hasSpareCapacity: () => !underCpuPressure(),
    log: desktopMakerLogger.child('command-gate'),
  });
  return gate;
}

let codexGate: ReturnType<typeof createCodexCommandGate> | undefined;

export function sharedCodexCommandGate(): CodexCommandGateAdapter {
  codexGate ??= createCodexCommandGate({
    gate: sharedCommandGate,
    log: desktopMakerLogger.child('codex-command-gate'),
  });
  return codexGate;
}

export function admitThroughSharedGate(scopeId: string): AdmitCommand {
  const log = desktopMakerLogger.child('command-gate');
  return (request) => createCommandAdmission(sharedCommandGate(), scopeId, (error) => {
    log.warn('command admission failed, running without a slot', {
      error: error instanceof Error ? error.message : String(error),
    });
  })(request);
}
