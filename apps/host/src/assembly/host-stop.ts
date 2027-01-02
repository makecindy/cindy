import { createHostStopArbiter, hostStopExitReport, settleHostStop, type HostStopOwner, type HostStopTerminalPorts } from '../agent/hostStopCore.ts';

type SignalTarget = { once(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown };
type ExitReporter = { error(message: string): void; fail(): void };

export function assembleHostStop(run: (owner: HostStopOwner) => void, target: SignalTarget, ownership?: AbortSignal) {
  const arbiter = createHostStopArbiter(run);
  ownership?.addEventListener('abort', () => arbiter.request('ownership'), { once: true });
  if (ownership?.aborted) arbiter.request('ownership');
  target.once('SIGINT', () => arbiter.request('sigint'));
  target.once('SIGTERM', () => arbiter.request('sigterm'));
  return {
    claimStop: arbiter.accept,
    stop: () => arbiter.request('internal'),
    beginWindowsShutdown: arbiter.requestWindowsShutdown,
    running: arbiter.running,
  };
}

export async function finishHostStop(owner: HostStopOwner, ports: HostStopTerminalPorts, report: ExitReporter) {
  const outcome = await settleHostStop(owner, ports);
  const exit = hostStopExitReport(outcome);
  if (exit) {
    report.error(exit.message);
    report.fail();
  }
  return outcome;
}
