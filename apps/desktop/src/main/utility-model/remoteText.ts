import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import {
  isScopedPeer, parseRemoteAgentCaps, parseRemoteAgentRequest, REMOTE_AGENT_CHANNEL,
  REMOTE_TEXT_CHUNK_CHARS, REMOTE_TEXT_OUTPUT_CHARS, type RemoteAgentRequest,
} from '@cindy/device-link';
import { createLogger } from '../logger.js';
import { captureRemoteControlTargetAccess, remoteBackgroundInvoke, remoteInvoke } from '../device-link/index.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';

type Start = Extract<RemoteAgentRequest, { op: 'text'; action: 'start' }>;
type Deadline = { signal?: AbortSignal; timeoutMs?: number };
type Options = Deadline & Omit<Start, 'op' | 'action' | 'requestId' | 'prompt'> & {
  agentDeviceId: string;
  onText?: (text: string) => void;
  beforeDispatch?: () => Promise<boolean>;
};

const log = createLogger('utility-model:remote-text');
const failures = new Map<'start' | 'read' | 'release', string>();

function failureCode(error: unknown) {
  if (error instanceof Error && typeof error.message === 'string' && error.message.startsWith('[DEVICE_LINK_CONTROL_DISABLED]')) return 'DEVICE_LINK_CONTROL_DISABLED';
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'ACCESS_REVOKED':
    case 'PERMISSION_DENIED':
    case 'DEVICE_OFFLINE':
    case 'NOT_CONNECTED':
    case 'TIMEOUT':
    case 'IPC_ERROR':
      return code;
    default:
      return 'REMOTE_TEXT_UNAVAILABLE';
  }
}

function connection(device: string, options: Deadline, timeout: number) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(device) || device === 'local' || device.startsWith('share:') || isScopedPeer(device)) {
    throw new Error('REMOTE_TEXT_UNSUPPORTED');
  }
  const owner = activeOwnerScopeKey();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('REMOTE_TEXT_TIMEOUT')), options.timeoutMs ?? timeout);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  function check(release = false) {
    if (!release) signal.throwIfAborted();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('REMOTE_TEXT_UNAVAILABLE');
  }
  async function invoke(request: Extract<RemoteAgentRequest, { op: 'text' | 'caps' }>, checkLink?: () => void) {
    const release = request.op === 'text' && request.action === 'release';
    const preSend = () => {
      check(release);
      checkLink?.();
    };
    preSend();
    const stage = request.op === 'text' ? request.action : undefined;
    try {
      const send = release ? remoteInvoke : remoteBackgroundInvoke;
      const reply = await send(device, REMOTE_AGENT_CHANNEL, [request], {
        preSend, noResultCache: true,
      });
      if (!reply.ok) throw Object.assign(new Error('REMOTE_TEXT_UNAVAILABLE'), { code: reply.error.code });
      preSend();
      if (stage && !signal.aborted && failures.delete(stage)) log.info('remote text invocation recovered', { stage });
      return reply.result;
    } catch (error) {
      if (stage && !signal.aborted && !(error instanceof Error && error.name === 'AbortError')) {
        const code = failureCode(error);
        if (failures.get(stage) !== code) {
          failures.set(stage, code);
          log.warn('remote text invocation failed', { stage, code });
        }
      }
      preSend();
      throw new Error('REMOTE_TEXT_UNAVAILABLE');
    }
  }
  async function probe() {
    const caps = await invoke({ op: 'caps' });
    if (!parseRemoteAgentCaps(caps).text) throw new Error('REMOTE_TEXT_UNSUPPORTED');
  }
  async function run<T>(work: () => Promise<T>): Promise<T> {
    let abort: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      check();
      return await Promise.race([work(), cancelled]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort!);
    }
  }
  return { run, probe, invoke, check, signal };
}

export async function probeRemoteText(agentDeviceId: string, options: Deadline = {}): Promise<void> {
  const peer = connection(agentDeviceId, options, 5_000);
  return peer.run(peer.probe);
}

export async function requestRemoteText(prompt: string, options: Options): Promise<string> {
  const requestId = randomUUID();
  const start = parseRemoteAgentRequest({ ...options, prompt, op: 'text', action: 'start', requestId });
  if (start.op !== 'text') throw new Error('REMOTE_TEXT_INVALID');
  const peer = connection(options.agentDeviceId, options, 60_000);
  let checkOriginalLink: (() => void) | undefined;
  try {
    return await peer.run(async () => {
      await peer.probe();
      peer.check();
      if (options.beforeDispatch && !await options.beforeDispatch()) throw new Error('REMOTE_TEXT_UNAVAILABLE');
      peer.check();
      checkOriginalLink = captureRemoteControlTargetAccess(options.agentDeviceId);
      const accepted = await peer.invoke(start);
      if (!accepted || typeof accepted !== 'object' || !('accepted' in accepted) || accepted.accepted !== true) {
        throw new Error('REMOTE_TEXT_INVALID');
      }
      let result = '';
      for (;;) {
        const reply = await peer.invoke({ op: 'text', action: 'read', requestId, offset: result.length }, checkOriginalLink);
        peer.check();
        if (!reply || typeof reply !== 'object' || !('text' in reply) || !('done' in reply)
          || typeof reply.done !== 'boolean' || typeof reply.text !== 'string'
          || reply.text.length > REMOTE_TEXT_CHUNK_CHARS || result.length + reply.text.length > REMOTE_TEXT_OUTPUT_CHARS) {
          throw new Error('REMOTE_TEXT_INVALID');
        }
        if (reply.text) {
          result += reply.text;
          options.onText?.(result);
        }
        if (reply.done) return result;
        if (!reply.text) await delay(250, undefined, { signal: peer.signal });
      }
    });
  } finally {
    if (checkOriginalLink) void peer.invoke({ op: 'text', action: 'release', requestId }, checkOriginalLink).catch(() => undefined);
  }
}
