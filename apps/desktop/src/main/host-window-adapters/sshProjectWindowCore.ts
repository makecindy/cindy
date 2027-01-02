import { posix } from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcEntry, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ModelPageConnection } from '../../shared/officialModelPaging.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { createSshRootSelectionCore } from './sshRootSelectionCore.js';

type Sender = Parameters<typeof createSshRootSelectionCore>[0];
type Caller = { id: string; signal: AbortSignal };
type Event = { sender: Sender; senderFrame: Sender['mainFrame'] | null };
type Target = { root: string; user: string; hostname: string; port: number };
type Access = {
  sender: Sender;
  frame: Sender['mainFrame'];
  stream: ModelPageConnection;
  document: string;
  owner: HostIpcOwnerStamp;
  id: string;
  root: string;
  ticket: string;
};

const stat = 'maker:remote-ssh:stat-remote-path';
const list = 'maker:remote-ssh:list-remote-dir';
const mkdir = 'maker:remote-ssh:mkdir-p-remote';

export function isSshProjectDirectory(channel: string) {
  return channel === stat || channel === list || channel === mkdir;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'SSH project selection unavailable');
}

export function createSshProjectWindowCore<E extends Event>(ports: {
  trusted(event: E): boolean;
  onBlur(event: E, expire: () => void): () => void;
  owner(): HostIpcOwnerStamp | null;
  connection(): ModelPageConnection | undefined;
  confirm(event: E, target: Target, signal: AbortSignal): Promise<boolean>;
  invoke(entry: HostIpcEntry, args: readonly unknown[], caller: Caller): Promise<unknown>;
}) {
  const access = new WeakMap<AbortSignal, Access>();
  const focus = new WeakMap<AbortSignal, AbortController>();
  const pending = new WeakSet<AbortSignal>();
  return async (event: E, entry: HostIpcEntry, args: readonly unknown[], caller: Caller) => {
    const { channel } = entry;
    if (!isSshProjectDirectory(channel) || args.length !== 1 || !ports.trusted(event)) deny();
    const input = requireObject(args[0]);
    const id = requireString(input.id, 'id');
    const path = requireString(input.path, 'path');
    const selecting = channel === stat && input.intent === 'select-project';
    if (Object.keys(input).length !== (selecting ? 3 : 2) || !path.startsWith('/') || path.endsWith('/') ||
        posix.normalize(path) !== path || pending.has(caller.signal)) deny();
    const stream = ports.connection();
    const stamp = ports.owner();
    const { sender, senderFrame: frame } = event;
    if (!stream || !stamp?.dataOwnerId || !frame || sender.mainFrame !== frame) deny();
    const owner = { ...stamp };
    const previous = access.get(caller.signal);
    if (selecting) focus.get(caller.signal)?.abort();
    const active = selecting ? new AbortController() : focus.get(caller.signal);
    if (!active || active.signal.aborted) deny();
    const signal = AbortSignal.any([caller.signal, stream.signal, active.signal]);
    if (signal.aborted) deny();
    if (selecting) {
      const stop = ports.onBlur(event, () => active.abort());
      focus.set(caller.signal, active);
      signal.addEventListener('abort', () => {
        stop();
        if (focus.get(caller.signal) !== active) return;
        focus.delete(caller.signal);
        access.delete(caller.signal);
      }, { once: true });
    }
    const registration = { connection: Symbol(), document: caller.id, owner, signal };
    const current = () => !signal.aborted && !sender.isDestroyed() && !frame.detached &&
      sender.mainFrame === frame && ports.trusted(event) && stream === ports.connection() &&
      matchesHostIpcOwnerStamp(stream.owner, owner) && matchesHostIpcOwnerStamp(ports.owner(), owner);
    const check = () => { if (!current()) deny(); };
    const call = async (phase: string, ticket?: string) => {
      check();
      const reply = await ports.invoke(entry, [{ id, path }, ticket ? { phase, ticket } : { phase }],
        phase === 'offer' ? caller : { id: caller.id, signal });
      check();
      return requireObject(reply);
    };
    const readResult = (result: Record<string, unknown>) => {
      if (result.resolvedPath !== path || 'selection' in result || 'ticket' in result) deny();
      if (channel === stat) return { resolvedPath: path, kind: result.kind };
      if (channel === mkdir) return { resolvedPath: path };
      if (!Array.isArray(result.entries)) deny();
      const entries = result.entries.map(row => {
        const { name, kind } = requireObject(row);
        return { name, kind };
      });
      return { resolvedPath: path, entries };
    };
    check();
    if (!selecting && previous && previous.id === id && (path === previous.root || path.startsWith(previous.root + '/'))) {
      if (previous.sender !== sender || previous.frame !== frame || previous.stream !== stream ||
          previous.document !== caller.id || !matchesHostIpcOwnerStamp(previous.owner, owner)) deny();
      try {
        const result = await call('use', previous.ticket);
        if (access.get(caller.signal) !== previous) deny();
        return readResult(result);
      } catch (error) {
        if (access.get(caller.signal) === previous) access.delete(caller.signal);
        throw error;
      }
    }
    if (!selecting) deny();
    pending.add(caller.signal);
    access.delete(caller.signal);
    try {
      const selection = requireObject((await call('offer')).selection);
      if (selection.root !== path || selection.id !== id || typeof selection.port !== 'number' ||
          !Number.isInteger(selection.port) || selection.port < 1 || selection.port > 65535) deny();
      const ticket = requireString(selection.ticket, 'ticket');
      const user = requireString(selection.user, 'user');
      const hostname = requireString(selection.hostname, 'hostname');
      const target = { root: path, user, hostname, port: selection.port };
      if ([user, hostname, path].some(value => /[\p{C}\p{Zl}\p{Zp}]/u.test(value))) deny();
      const selector = createSshRootSelectionCore(sender, registration, id, {
        current: () => current() ? { window: sender, registration, owner, hostId: id } : null,
        onChange(refresh) {
          signal.addEventListener('abort', refresh, { once: true });
          return () => signal.removeEventListener('abort', refresh);
        },
        async pick(window, senderFrame, request, abort) {
          if (await ports.confirm(event, target, abort) !== true) return null;
          return { ...request, sender: window, senderFrame, registration, root: path };
        },
      });
      try {
        const choice = await selector.selectRoot(registration, id, signal);
        if (!choice) {
          await call('cancel', ticket);
          deny();
        }
        choice.assertCurrent();
        const result = readResult(await call('accept', ticket));
        choice.assertCurrent();
        access.set(caller.signal, { sender, frame, stream, document: caller.id, owner, id, root: choice.root, ticket });
        return result;
      } finally {
        selector.retire();
      }
    } finally {
      pending.delete(caller.signal);
      if (!access.has(caller.signal)) active.abort();
    }
  };
}
