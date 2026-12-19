import { randomUUID } from 'node:crypto';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureSessionRequest, type SessionRequestPorts, type SessionRequestScope } from './helpAskRuntime.js';

export const SSH_KEY_ACTION_CHANNELS = ['maker:remote-ssh:generate-key', 'maker:remote-ssh:add-key-to-agent'] as const;
export type SshKeyActionChannel = typeof SSH_KEY_ACTION_CHANNELS[number];

type Registration = SessionRequestScope['registration'];
type Slot = {
  channel: SshKeyActionChannel;
  requestId: string;
  phase: 'offered' | 'begun';
  generation: number;
  expires: number;
  lifetime: AbortSignal;
};

const offerMs = 60_000;
const runMs = 10 * 60_000;

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original SSH key window required');
}

export function isSshKeyActionChannel(channel: string): channel is SshKeyActionChannel {
  return (SSH_KEY_ACTION_CHANNELS as readonly string[]).includes(channel);
}

export function createSshKeyActionGrantCore(ports: SessionRequestPorts & { now?(): number }) {
  const now = ports.now ?? (() => performance.now());
  const slots = new WeakMap<Registration, Slot>();
  return async (channel: SshKeyActionChannel, ctx: HostIpcHandlerContext, scope: SessionRequestScope,
    payload: unknown, proof: unknown) => {
    const input = requireObject(payload);
    const step = requireObject(proof);
    const { registration } = scope;
    const lifetime = getHostDocumentLifetime(ctx);
    if (!isSshKeyActionChannel(channel) || Object.keys(input).length || !registration.connection ||
        ctx.callerDocument !== registration.document || lifetime.aborted) deny();
    const generation = ports.holdGeneration();
    const request = captureSessionRequest(ports, ctx, scope, () => {
      if (lifetime.aborted || lifetime !== getHostDocumentLifetime(ctx)) deny();
    });
    const prior = slots.get(registration);
    if (step.phase === 'offer') {
      if (Object.keys(step).length !== 1) deny();
      const slot: Slot = {
        channel, requestId: randomUUID(), phase: 'offered', generation, expires: now() + offerMs, lifetime,
      };
      slots.set(registration, slot);
      request.write();
      ctx.registerReplyCheck!(() => slots.get(registration) === slot && slot.phase === 'offered');
      return { requestId: slot.requestId };
    }
    const requestId = requireString(step.requestId, 'requestId');
    if (prior && now() >= prior.expires) slots.delete(registration);
    if (!prior || Object.keys(step).length !== 2 || prior.requestId !== requestId || prior.channel !== channel ||
        prior.lifetime !== lifetime || now() >= prior.expires) deny();
    if (step.phase === 'begin') {
      if (prior.phase !== 'offered' || prior.generation !== generation) deny();
      request.write();
      prior.phase = 'begun';
      prior.expires = now() + runMs;
      ctx.registerReplyCheck!(() => {
        if (slots.get(registration) !== prior || prior.phase !== 'begun') return false;
        try { request.write(); return true; } catch { return false; }
      });
      return { requestId, begun: true as const };
    }
    if (step.phase !== 'settle') deny();
    slots.delete(registration);
    request.deliver();
    return { requestId, settled: true as const };
  };
}
