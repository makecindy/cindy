import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';

interface StartupInterruptedEntry {
  online(id: string, isWorkerProviderReachable?: (agentDeviceId: string) => Promise<boolean>): Promise<boolean>;
  offline(id: string): Promise<boolean>;
  classify(id: string): Promise<boolean | 'worker'>;
}

export function loadStartupInterruptedEntry(bindings: Record<string, unknown>): StartupInterruptedEntry {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const start = source.indexOf('function buildStartupContinueQueuedItem(');
  const end = source.indexOf('export function cancelStartupInterruptedAutoResume(', start);
  if (start < 0 || end < 0) throw new Error('Startup interrupted recovery wiring not found');
  const workerStart = source.indexOf('  startupOrcaWorkerContinuationHolder = async (');
  const workerEnd = source.indexOf('  orcaWorkerReportQueueForBridge = ', workerStart);
  if (workerStart < 0 || workerEnd < 0) throw new Error('Startup Worker continuation wiring not found');
  const workerBinding = 'orcaTeamService' in bindings
    ? 'let startupOrcaWorkerContinuationHolder;\n' + source.slice(workerStart, workerEnd)
    : '';
  const program = transpileModule(
    source.slice(start, end) + workerBinding
      + 'return {online: resumeStartupInterruptedSessionNow, offline: parkInterruptedSessionForNetworkRecovery,'
      + 'classify: typeof classifyStartupInterruptedCandidate === "function" '
      + '? classifyStartupInterruptedCandidate : isStartupInterruptedCandidateEligible};',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), program)(...Object.values(bindings)) as StartupInterruptedEntry;
}
