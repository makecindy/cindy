import { randomUUID } from 'node:crypto';
import type { FireContext, Schedule, ScheduleRunner } from '@cindy/maker-scheduler';
import type { PluginAutomationHostCheck, PreRunHookRunResult } from '@cindy/maker-scheduler/types';

export interface Account {
  readonly deviceId?: string;
  read?(signal?: AbortSignal): Promise<{ selected: boolean; isPrimary: boolean; deviceName: string | null }>;
  run(action: 'acquire' | 'renew' | 'release', runId: string, signal?: AbortSignal): Promise<{ granted?: boolean; validForMs?: number }>;
}

export function primaryHostTargetIsRemote(schedule: Pick<Schedule, 'primaryHostKey'>,
  target?: { agentDeviceId?: string | null; remoteHostId?: string | null } | null): boolean {
  return !!schedule.primaryHostKey && !!(target?.agentDeviceId || target?.remoteHostId);
}

function standaloneHostCheck(diagnosis: PluginAutomationHostCheck): PreRunHookRunResult {
  const passed = diagnosis.reason === 'HOST_VERIFIED';
  return {
    status: passed ? 'passed' : 'skipped', decision: passed ? 'run' : 'skip',
    automationHost: { ...diagnosis, hostOnly: true },
    exitCode: null, durationMs: 0, stdout: '', stderr: '', stdoutTruncated: false,
    stderrTruncated: false, timedOut: false, aborted: false,
  };
}

export async function skipPrimaryHostRun(ctx: FireContext, resultText: string, sessionId = '',
  diagnosis: PluginAutomationHostCheck = { reason: 'HOST_EXECUTION_TARGET_INVALID' },
) {
  if (ctx.resumeSessionId) throw new Error(resultText);
  await ctx.onPreRunHookCompleted?.(standaloneHostCheck(diagnosis));
  return { skipped: true, sessionId, resultText };
}

export type AutomationHostVerdict = 'primary' | 'denied' | 'unverified';

export async function automationHostVerdict(account: Account | undefined): Promise<AutomationHostVerdict> {
  if (!account?.read) return 'unverified';
  try {
    const selection = await account.read();
    return selection?.selected && selection.isPrimary ? 'primary' : 'denied';
  } catch {
    return 'unverified';
  }
}

export function withPluginAutomationHost(runner: ScheduleRunner, accountFor?: (key: string) => Account): ScheduleRunner {
  const ensure = runner.ensureResidentExecutor;
  const release = runner.releaseResidentExecutor;
  const guarded: ScheduleRunner = { async fire(schedule, ctx) {
    if (!schedule.primaryHostKey) return runner.fire(schedule, ctx);
    const modelDeviceId = schedule.modelAgentDeviceId ?? schedule.agentDeviceId;
    if (!accountFor || modelDeviceId || (schedule.targetSessionId && !schedule.persistentSession)) {
      return skipPrimaryHostRun(ctx, 'This automation needs its selected execution computer.');
    }
    const result = await runOnPrimary(runner, schedule, ctx, accountFor(schedule.primaryHostKey));
    if (result.skipped && schedule.lifecycle === 'resident') {
      await release?.({ schedule, signal: ctx.signal }).catch(() => undefined);
    }
    return result;
  } };
  if (ensure) {
    guarded.ensureResidentExecutor = async input => {
      const { schedule } = input;
      const modelDeviceId = schedule.modelAgentDeviceId ?? schedule.agentDeviceId;
      if (schedule.primaryHostKey && (!accountFor || modelDeviceId || (schedule.targetSessionId && !schedule.persistentSession))) {
        await release?.({ schedule, signal: input.signal });
        return;
      }
      if (schedule.primaryHostKey) {
        if (!accountFor) {
          await release?.({ schedule, signal: input.signal });
          return;
        }
        const verdict = await automationHostVerdict(accountFor(schedule.primaryHostKey));
        if (verdict === 'denied') {
          await release?.({ schedule, signal: input.signal });
          return;
        }
      }
      return ensure(input);
    };
  }
  if (runner.releaseResidentExecutor) guarded.releaseResidentExecutor = input => runner.releaseResidentExecutor!(input);
  return guarded;
}

async function runOnPrimary(runner: ScheduleRunner, schedule: Schedule, ctx: FireContext, account: Account) {
  const runId = randomUUID();
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  let deadline = 0;
  let monotonicDeadline = 0;
  const remaining = () => Math.min(deadline - Date.now(), monotonicDeadline - performance.now());
  let renewTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  async function extend(action: 'acquire' | 'renew') {
    const started = Date.now();
    const startedMono = performance.now();
    const lease = await account.run(action, runId, signal);
    if (finished || signal.aborted || lease.granted !== true || typeof lease.validForMs !== 'number' ||
        !Number.isFinite(lease.validForMs) || lease.validForMs <= 5000 || lease.validForMs > 120_000) return false;
    const until = started + lease.validForMs - 5000;
    const untilMono = startedMono + lease.validForMs - 5000;
    if (Date.now() >= until || performance.now() >= untilMono || (action === 'renew' && remaining() <= 0)) return false;
    deadline = until;
    monotonicDeadline = untilMono;
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(() => stop.abort(), remaining());
    renewTimer = setTimeout(() => {
      void extend('renew').then(ok => { if (!ok) stop.abort(); }, () => stop.abort());
    }, Math.max(1, Math.floor(remaining() / 3)));
    return true;
  }
  ctx.signal.throwIfAborted();
  ctx.assertFireContext?.();
  let granted: boolean;
  try {
    granted = await extend('acquire');
  } catch {
    ctx.signal.throwIfAborted();
    return skipPrimaryHostRun(ctx, 'The primary computer could not be confirmed. This run was skipped.', '',
      { reason: 'HOST_UNAVAILABLE', attemptedDeviceId: account.deviceId });
  }
  if (!granted) {
    const selection = await account.read?.(ctx.signal).catch(() => null);
    ctx.signal.throwIfAborted();
    return skipPrimaryHostRun(ctx, 'Only the selected primary computer can start this automation.', '', {
      reason: !selection ? 'HOST_LEASE_DENIED' : !selection.selected ? 'HOST_NOT_SELECTED'
        : selection.isPrimary ? 'HOST_LEASE_DENIED' : 'HOST_MISMATCH',
      attemptedDeviceId: account.deviceId, selectedDeviceName: selection?.deviceName,
    });
  }
  const valid = () => !signal.aborted && remaining() > 0;
  try {
    ctx.assertFireContext?.();
    if (!valid() || ctx.canDispatch?.() === false) return skipPrimaryHostRun(ctx, 'The execution context has changed.', '',
      { reason: 'HOST_CONTEXT_CHANGED', attemptedDeviceId: account.deviceId });
    const hostVerified: PluginAutomationHostCheck = { reason: 'HOST_VERIFIED', attemptedDeviceId: account.deviceId };
    const persistCheck = ctx.onPreRunHookCompleted;
    await persistCheck?.(standaloneHostCheck(hostVerified));
    if (!valid() || ctx.canDispatch?.() === false) return skipPrimaryHostRun(ctx, 'The execution context has changed.', '',
      { reason: 'HOST_CONTEXT_CHANGED', attemptedDeviceId: account.deviceId });
    return await runner.fire(schedule, { ...ctx, signal, canDispatch: () => valid() && (ctx.canDispatch?.() ?? true),
      ...(persistCheck ? { onPreRunHookCompleted: (result: PreRunHookRunResult) => persistCheck({
        ...result, automationHost: { ...hostVerified, ...result.automationHost },
      }) } : {}),
      assertFireContext() {
        ctx.assertFireContext?.();
        if (!valid()) { stop.abort(); throw new DOMException('Automation host lease expired', 'AbortError'); }
      } });
  } finally {
    finished = true;
    clearTimeout(renewTimer);
    clearTimeout(expiryTimer);
    stop.abort();
    await account.run('release', runId).catch(() => {});
  }
}
