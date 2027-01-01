import { createAgentProcessTermination } from '../../../desktop/src/main/process-monitor/terminateAgentCore.js';
import { resolveAgentProcessRegistration } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { classifyMonitoredAgentCommandLine, isElectronNodeUtilityCommandLine, scanOsProcessesSync } from '../../../desktop/src/main/process-monitor/agent-scan.js';
import { killPinnedWindowsProcessTree, killProcessTree } from '../../../desktop/src/main/claude-orphan-reaper.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

export function createAgentTerminationExecutor<Document>(ports: {
  profileDir: string;
  admission(): DomainAdmissionLease | null;
  captureDocument(document: Document): (() => void) | null;
}, backend: Parameters<typeof createAgentProcessTermination>[0] = {
  selfPid: process.pid, classify: classifyMonitoredAgentCommandLine, isAcpHarnessCmd: isElectronNodeUtilityCommandLine,
  resolveAgentRegistration: resolveAgentProcessRegistration, ownershipScanSync: scanOsProcessesSync,
  killTree: (pid, children, original) =>
    process.platform === 'win32' && original
      ? killPinnedWindowsProcessTree(pid, original)
      : killProcessTree(pid, children, original),
  signalProcess: (pid, signal) => { process.kill(pid, signal); },
  platform: process.platform, log: createLogger('agent-termination'),
}) {
  const terminate = createAgentProcessTermination(backend);
  return (document: Document, request: unknown, signal: AbortSignal) => {
    const owner = ports.captureDocument(document);
    if (!owner) throw new Error('Agent termination requires a trusted document');
    const lease = captureDomainAdmission(ports.profileDir, ports.admission());
    const check = () => { signal.throwIfAborted(); owner(); lease(); };
    return terminate(request, check);
  };
}
