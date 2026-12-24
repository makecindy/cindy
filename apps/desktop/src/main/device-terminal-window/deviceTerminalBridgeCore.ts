import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { HostWallpaperStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import { DEVICE_TERMINAL, DEVICE_TERMINAL_RECOVERY_GRACE_MS } from '../../shared/deviceTerminal.js';
import { writeDeviceTerminal, resizeDeviceTerminal } from './deviceTerminalCommandsCore.js';
import { terminalInputEvents, type TerminalOutput } from '../host-window-adapters/m10TerminalHandoff.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface TerminalHost {
  proxy(): Pick<HostIpcProxy, 'invoke' | 'captureEvent' | 'retireDocument'> | undefined;
  document(sender: WebContents, event?: IpcMainInvokeEvent): { id: string; signal: AbortSignal } | undefined;
  stream(): HostWallpaperStream | undefined;
}

export interface HostTerminalOptions {
  recoveryGraceMs?: number;
}

function expired(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Device terminal expired');
}

export function openHostTerminal(
  host: TerminalHost, event: IpcMainInvokeEvent, raw: unknown, options: HostTerminalOptions = {},
) {
  return openHostSession(host, event.sender, event, raw, options);
}

export function openHostTerminalFor(
  host: TerminalHost, sender: WebContents, raw: unknown, options: HostTerminalOptions = {},
) {
  return openHostSession(host, sender, undefined, raw, options);
}

async function openHostSession(
  host: TerminalHost, sender: WebContents, event: IpcMainInvokeEvent | undefined, raw: unknown,
  options: HostTerminalOptions,
) {
  const origin = host.document(sender, event);
  const proxy = host.proxy();
  const stream = host.stream();
  if (!origin || !proxy || !stream?.terminal || stream.signal.aborted || origin.signal.aborted ||
      !raw || typeof raw !== 'object' || !('deviceId' in raw) || typeof raw.deviceId !== 'string' ||
      !('name' in raw) || typeof raw.name !== 'string') expired();
  const target = { deviceId: raw.deviceId, name: raw.name };
  const reserve = () => proxy.invoke(findHostIpcEntry(DEVICE_TERMINAL.OPEN)!, [target], origin);
  let ticket = await reserve();
  if (typeof ticket !== 'string' || !ticket || origin.signal.aborted || stream.signal.aborted ||
      stream !== host.stream() || host.proxy() !== proxy) expired();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([origin.signal, stream.signal, lifetime.signal]);
  const graceMs = options.recoveryGraceMs ?? DEVICE_TERMINAL_RECOVERY_GRACE_MS;
  let bound: ReturnType<TerminalHost['document']>;
  let inputs: ReturnType<typeof terminalInputEvents> | undefined;
  let instance: string | undefined;
  let generation: number | undefined;
  let starting = false;
  let queued: TerminalOutput[] = [];
  let chain = Promise.resolve();
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const clearGrace = () => {
    if (graceTimer) clearTimeout(graceTimer);
    graceTimer = null;
  };
  const close = () => {
    const stopTicket = ticket;
    const stopGeneration = generation;
    if (stopTicket && stopGeneration !== undefined) {
      const stop = findHostIpcEntry(DEVICE_TERMINAL.STOP);
      if (stop) {
        try {
          void Promise.resolve(proxy.invoke(stop, [stopTicket, stopGeneration], origin)).catch(() => undefined);
        } catch {
        }
      }
    }
    lifetime.abort();
  };
  const shutdown = () => {
    clearGrace();
    const current = bound;
    bound = undefined;
    inputs = undefined;
    queued = [];
    instance = undefined;
    ticket = undefined;
    if (current) proxy.retireDocument?.(current.id);
  };
  signal.addEventListener('abort', shutdown, { once: true });
  const assertAlive = () => {
    if (signal.aborted || origin.signal.aborted || stream.signal.aborted ||
        host.stream() !== stream || host.proxy() !== proxy) expired();
  };
  const detach = (doc: NonNullable<ReturnType<TerminalHost['document']>>) => {
    if (!bound || bound.signal !== doc.signal) return;
    bound = undefined;
    inputs = undefined;
    queued = [];
    clearGrace();
    const timer = setTimeout(() => {
      if (bound) return;
      graceTimer = null;
      instance = undefined;
      ticket = undefined;
      queued = [];
      inputs = undefined;
    }, graceMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    graceTimer = timer;
  };
  const session = {
    target, signal, close,
    get inputs() { return inputs; },
    get bound() { return Boolean(bound); },
    async start(sender: WebContents, nextGeneration: number, cols: unknown, rows: unknown,
      check: () => void, deliver: (output: TerminalOutput) => void, tmuxRetain?: boolean) {
      const doc = host.document(sender);
      if (!doc || doc.id === origin.id || starting || doc.signal.aborted ||
          (bound && bound.signal !== doc.signal)) expired();
      assertAlive();
      check();
      const reattach = !bound && Boolean(instance) && graceTimer !== null && generation === nextGeneration;
      starting = true;
      if (!reattach) {
        inputs = undefined;
        instance = undefined;
      }
      clearGrace();
      const accept = (output: TerminalOutput) => {
        if (signal.aborted) return;
        if (output.generation !== nextGeneration) return;
        if (starting) {
          if (queued.length >= 256) return close();
          queued.push(output);
          return;
        }
        if (bound && instance === output.instance) {
          if ('exit' in output) inputs = undefined;
          deliver(output);
        }
      };
      if (!bound) {
        bound = doc;
        doc.signal.addEventListener('abort', () => detach(doc), { once: true, signal });
        stream.terminal!(doc.id, AbortSignal.any([signal, doc.signal]), accept);
      }
      const assertCurrent = () => {
        assertAlive();
        check();
        if (!bound || bound.signal !== doc.signal || doc.signal.aborted ||
            host.document(sender)?.signal !== doc.signal) expired();
      };
      try {
        if (!ticket) {
          ticket = await reserve();
          assertCurrent();
          if (typeof ticket !== 'string' || !ticket) expired();
        }
        const startArgs = tmuxRetain === true
          ? [ticket, nextGeneration, cols, rows, true]
          : [ticket, nextGeneration, cols, rows];
        const id = await proxy.invoke(findHostIpcEntry(DEVICE_TERMINAL.START)!, startArgs, doc);
        assertCurrent();
        if (typeof id !== 'string' || !id) expired();
        generation = nextGeneration;
        instance = id;
        const enqueue = (channel: string, args: unknown[]) => {
          const send = proxy.captureEvent(findHostIpcEntry(channel)!, args, doc);
          chain = chain.then(async () => {
            if (instance !== id) return;
            try { assertCurrent(); } catch { return; }
            await send();
          }).catch(() => {
            if (signal.aborted) close();
          });
        };
        const current = { ptyId: id, generation: nextGeneration };
        inputs = terminalInputEvents({
          document: sender, signal, assertCurrent, owner: origin.id, ownerGeneration: nextGeneration,
        }, nextGeneration, id, {
          write: (_, epoch, key, data) => writeDeviceTerminal(current, epoch, data,
            (_, input) => enqueue(DEVICE_TERMINAL.WRITE, [epoch, key, input])),
          resize: (_, epoch, key, width, height) => resizeDeviceTerminal(current, epoch, width, height,
            (_, x, y) => enqueue(DEVICE_TERMINAL.RESIZE, [epoch, key, x, y])),
        });
        starting = false;
        for (const output of queued.splice(0)) accept(output);
      } catch (error) {
        ticket = undefined;
        queued = [];
        instance = undefined;
        inputs = undefined;
        throw error;
      } finally { starting = false; }
    },
  };
  return session;
}
