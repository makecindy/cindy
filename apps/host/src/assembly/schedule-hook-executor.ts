import { executePreRunHook } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

interface AuthorizedHook {
  readonly workingDir: string;
  readonly command: string;
  readonly scripts: readonly string[];
  assertCurrent(): void;
}

export function createScheduleHookExecutor<Document>(ports: {
  profileDir: string;
  admission(): DomainAdmissionLease | null;
  capture(document: Document, sessionId: string | null, requestedCwd: string | null, command: string): AuthorizedHook | null;
}) {
  return (document: Document, raw: unknown, signal: AbortSignal) => {
    signal.throwIfAborted();
    const lease = captureDomainAdmission(ports.profileDir, ports.admission());
    const body = requireObject(raw, 'payload');
    const command = requireString(body.command, 'command');
    const session = body.targetSessionId == null ? null : requireString(body.targetSessionId, 'targetSessionId');
    const directory = body.workingDir == null ? null : requireString(body.workingDir, 'workingDir');
    const hook = ports.capture(document, session, directory, command);
    if (!hook) throwIpcError('PERMISSION_DENIED', 'Hook test is unavailable');
    const assertScope = () => { hook.assertCurrent(); lease(); };
    const check = () => { signal.throwIfAborted(); assertScope(); };
    check();
    return executePreRunHook({
      command: hook.command, cwd: hook.workingDir, signal, assertCurrent: check,
      executionPaths: { cwd: hook.workingDir, scripts: hook.scripts },
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      stdinPayload: { event: 'schedule-pre-run', scheduleId: 'test', runId: 'test',
        scheduleName: typeof body.scheduleName === 'string' ? body.scheduleName : 'test',
        firedAt: Date.now(), workingDir: hook.workingDir },
    }).then(result => {
      assertScope();
      if (result.status === 'aborted' || result.aborted || signal.aborted) {
        return {
          status: 'aborted' as const,
          decision: 'block' as const,
          exitCode: null,
          durationMs: result.durationMs,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          aborted: true,
        };
      }
      return result;
    });
  };
}
