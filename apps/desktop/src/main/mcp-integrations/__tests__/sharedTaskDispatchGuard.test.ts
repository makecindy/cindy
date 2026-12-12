import { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../device-link/settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({}) }));

import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import type { SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch.js';
import { guardSharedTaskDispatch, runAgentDispatchAsOwner, SHARED_TASK_GUEST_DELEGATION_DENIED, type SharedTaskDispatchPolicy } from '../sharedTaskDispatchGuard.js';

const guestCapture = { author: { sessionId: 'shared-session', sharedTaskId: 'share-1' } } as unknown as SharedTaskPeerCapture;

function policy(guestTurn: boolean, guestsMayDelegate: boolean): SharedTaskDispatchPolicy {
  return { isGuestTurn: (sessionId) => guestTurn && sessionId === 'shared-session', guestsMayDelegate: () => guestsMayDelegate };
}

function sendRecordingContext() {
  const seen: Array<ReturnType<typeof getDeviceLinkInvokeContext>> = [];
  const send = vi.fn(async (params: { dispatcherSessionId?: string }) => {
    seen.push(getDeviceLinkInvokeContext());
    return { ok: true as const, target: params.dispatcherSessionId };
  });
  return { seen, send };
}

function echoChildCreatedInGuestContext() {
  let child!: ReturnType<typeof spawn>;
  runDeviceLinkInvokeContext({ controllerDeviceId: 'guest-device', channel: 'maker:send', sharedTask: guestCapture }, () => {
    child = spawn(process.execPath, ['-e', 'process.stdin.once("data", d => { process.stdout.write(d); process.exit(0); })']);
  });
  return child;
}

describe('guardSharedTaskDispatch', () => {
  it('drops a guest identity that leaked into an Agent process started during a guest send', async () => {
    const { seen, send } = sendRecordingContext();
    const guarded = guardSharedTaskDispatch((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send, policy(false, false));
    const child = echoChildCreatedInGuestContext();
    const toolCall = new Promise<unknown>((resolve, reject) => {
      child.stdout!.once('data', () => {
        expect(getDeviceLinkInvokeContext()?.sharedTask).toBe(guestCapture);
        guarded({ dispatcherSessionId: 'shared-session' }).then(resolve, reject);
      });
    });
    child.stdin!.write('owner tool call\n');

    await expect(toolCall).resolves.toEqual({ ok: true, target: 'shared-session' });
    expect(seen).toEqual([null]);
  });

  it('blocks a guest turn while the owner has not allowed guest dispatch', async () => {
    const { send } = sendRecordingContext();
    const guarded = guardSharedTaskDispatch((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send, policy(true, false));

    await expect(guarded({ dispatcherSessionId: 'shared-session' })).resolves.toBe(SHARED_TASK_GUEST_DELEGATION_DENIED);
    expect(send).not.toHaveBeenCalled();
  });

  it('lets a guest turn dispatch once the owner allows it, without the guest identity', async () => {
    const { seen, send } = sendRecordingContext();
    const guarded = guardSharedTaskDispatch((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send, policy(true, true));

    const result = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'guest-device', channel: 'maker:send', sharedTask: guestCapture },
      () => guarded({ dispatcherSessionId: 'shared-session' }),
    );

    expect(result).toEqual({ ok: true, target: 'shared-session' });
    expect(seen).toEqual([null]);
  });

  it('leaves owner turns in other tasks untouched by the setting', async () => {
    const { send } = sendRecordingContext();
    const guarded = guardSharedTaskDispatch((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send, policy(true, false));

    await expect(guarded({ dispatcherSessionId: 'private-session' })).resolves.toEqual({ ok: true, target: 'private-session' });
    await expect(guarded({})).resolves.toEqual({ ok: true, target: undefined });
  });

  it('keeps the caller identity for calls no Agent session dispatched, so downstream guest checks still apply', async () => {
    const { seen, send } = sendRecordingContext();
    const guarded = guardSharedTaskDispatch((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send, policy(true, false));

    await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'guest-device', channel: 'mcp-apps:invoke', sharedTask: guestCapture },
      () => guarded({}),
    );

    expect(seen.map((context) => context?.sharedTask)).toEqual([guestCapture]);
  });

  it('keeps the owner phone identity, which is not a shared session guest', async () => {
    const { seen, send } = sendRecordingContext();
    const guarded = guardSharedTaskDispatch((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send, policy(false, false));
    const ownerPhone = { controllerDeviceId: 'owner-phone', channel: 'maker:send' };

    await runDeviceLinkInvokeContext(ownerPhone, () => guarded({ dispatcherSessionId: 'private-session' }));

    expect(seen).toEqual([ownerPhone]);
  });
});

describe('runAgentDispatchAsOwner', () => {
  it('sends to shared sessions without the leaked guest identity and without consulting the guest delegation setting', async () => {
    const { seen, send } = sendRecordingContext();
    const dispatch = runAgentDispatchAsOwner((params: { dispatcherSessionId?: string }) => params.dispatcherSessionId, send);

    const result = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'guest-device', channel: 'maker:send', sharedTask: guestCapture },
      () => dispatch({ dispatcherSessionId: 'shared-session' }),
    );

    expect(result).toEqual({ ok: true, target: 'shared-session' });
    expect(seen).toEqual([null]);
  });
});
