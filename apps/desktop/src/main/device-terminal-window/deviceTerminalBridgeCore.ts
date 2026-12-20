import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { HostWallpaperStream } from '@cindy/maker-shared/host-event-stream';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import { DEVICE_TERMINAL } from '../../shared/deviceTerminal.js';
import { writeDeviceTerminal, resizeDeviceTerminal } from './deviceTerminalCommandsCore.js';
import { terminalInputEvents, type TerminalOutput } from '../host-window-adapters/m10TerminalHandoff.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface TerminalHost {
  proxy(): Pick<HostIpcProxy, 'invoke' | 'captureEvent' | 'retireDocument'> | undefined;
  document(sender: WebContents, event?: IpcMainInvokeEvent): { id: string; signal: AbortSignal } | undefined;
  stream(): HostWallpaperStream | undefined;
}

function expired(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Device terminal expired');
}

export async function openHostTerminal(host: TerminalHost, event: IpcMainInvokeEvent, raw: unknown) {
  const origin = host.document(event.sender, event);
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
  let bound: ReturnType<TerminalHost['document']>;
  let inputs: ReturnType<typeof terminalInputEvents> | undefined;
  let instance: string | undefined;
  let starting = false;
  let queued: TerminalOutput[] = [];
  let chain = Promise.resolve();
  const close = () => lifetime.abort();
  signal.addEventListener('abort', () => {
    inputs = undefined;
    queued = [];
    if (bound) proxy.retireDocument?.(bound.id);
  }, { once: true });
  const session = {
    target, signal, close,
    get inputs() { return inputs; },
    get bound() { return Boolean(bound); },
    async start(sender: WebContents, generation: number, cols: unknown, rows: unknown,
      check: () => void, deliver: (output: TerminalOutput) => void) {
      const doc = host.document(sender);
      if (!doc || doc.id === origin.id || starting || (bound && bound.signal !== doc.signal)) expired();
      const assertCurrent = () => {
        check();
        if (signal.aborted || doc.signal.aborted || host.document(sender)?.signal !== doc.signal ||
            host.stream() !== stream || host.proxy() !== proxy) expired();
      };
      assertCurrent();
      starting = true;
      inputs = undefined;
      instance = undefined;
      const accept = (output: TerminalOutput) => {
        assertCurrent();
        if (output.generation !== generation) return;
        if (starting) {
          if (queued.length >= 256) return close();
          queued.push(output);
        } else if (instance === output.instance) {
          if ('exit' in output) inputs = undefined;
          deliver(output);
        }
      };
      try {
        if (!bound) {
          bound = doc;
          doc.signal.addEventListener('abort', close, { once: true, signal });
          stream.terminal!(doc.id, signal, accept);
        }
        if (!ticket) {
          ticket = await reserve();
          assertCurrent();
          if (typeof ticket !== 'string' || !ticket) expired();
        }
        const id = await proxy.invoke(findHostIpcEntry(DEVICE_TERMINAL.START)!, [ticket, generation, cols, rows], doc);
        assertCurrent();
        if (typeof id !== 'string' || !id) expired();
        instance = id;
        const enqueue = (channel: string, args: unknown[]) => {
          const send = proxy.captureEvent(findHostIpcEntry(channel)!, args, doc);
          chain = chain.then(async () => {
            if (instance !== id) return;
            assertCurrent();
            await send();
          }).catch(close);
        };
        const current = { ptyId: id, generation };
        inputs = terminalInputEvents({
          document: sender, signal, assertCurrent, owner: origin.id, ownerGeneration: generation,
        }, generation, id, {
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
