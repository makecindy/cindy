import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { HostClient } from '../host-delegation.js';
import { TERMINAL_INVOKE, TERMINAL_PUSH } from '../maker-ipc/channels.js';
import { HOST_TERMINAL_SHELL_READS } from '@cindy/maker-shared/host-channel-contract';
import fs from 'node:fs';
import path from 'node:path';

type RawIpc = {
  handle(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void;
  removeHandler(channel: string): void;
};

type OwnerStamp = { dataOwnerId: string | null; ownerGeneration: number };

function sameOwner(left: OwnerStamp, right: OwnerStamp): boolean {
  return left.dataOwnerId === right.dataOwnerId && left.ownerGeneration === right.ownerGeneration;
}

export function registerHostTerminalClient(input: {
  client: HostClient;
  ipcMain: RawIpc;
  owner: () => OwnerStamp;
  assertTrusted: (event: IpcMainInvokeEvent) => void;
  isTrustedWindow: (sender: WebContents) => boolean;
}) {
  type Attachment = { sender: WebContents; owner: OwnerStamp; reattach: boolean };
  const attached = new Map<string, Attachment>();
  const pending = new Map<string, Attachment>();
  const observed = new WeakSet<WebContents>();

  const observe = (sender: WebContents) => {
    if (observed.has(sender)) return;
    observed.add(sender);
    const invalidate = () => {
      for (const tabs of [attached, pending]) {
        for (const [id, attachment] of tabs) {
          if (attachment.sender === sender) tabs.delete(id);
        }
      }
    };
    onceWebContentsEvent(sender, 'destroyed', invalidate);
    onWebContentsEvent(sender, 'render-process-gone', invalidate);
    onWebContentsEvent(sender, 'did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) invalidate();
    });
  };
  const register = (channel: string, path: string, body: (...args: unknown[]) => object) => {
    input.ipcMain.removeHandler(channel);
    input.ipcMain.handle(channel, async (event, ...args) => {
      input.assertTrusted(event);
      const params = body(...args);
      const owner = input.owner();
      const id = Reflect.get(params, 'id');
      const reattach = channel === TERMINAL_INVOKE.READ && args[3] === true;
      const attachment = typeof id === 'string'
        && (channel === TERMINAL_INVOKE.CREATE || channel === TERMINAL_INVOKE.RESTART || reattach)
        ? { sender: event.sender, owner, reattach } : undefined;
      if (channel === TERMINAL_INVOKE.DISPOSE) pending.delete(id);
      const previous = channel === TERMINAL_INVOKE.DISPOSE ? attached.get(id) : undefined;
      if (attachment) {
        observe(event.sender);
        pending.set(id, attachment);
      }
      try {
        const result = await input.client.request(path, { ...params, owner });
        if (attachment && pending.get(id) === attachment
          && sameOwner(owner, input.owner()) && input.isTrustedWindow(event.sender)) {
          attached.set(id, attachment);
        }
        if (previous && attached.get(id) === previous) attached.delete(id);
        return result;
      } finally {
        if (attachment && pending.get(id) === attachment) pending.delete(id);
      }
    });
  };
  register(TERMINAL_INVOKE.CREATE, '/api/terminal/create', (params) => params && typeof params === 'object' ? params : {});
  register(TERMINAL_INVOKE.WRITE, '/api/terminal/write', (id, data) => ({ id, data }));
  register(TERMINAL_INVOKE.RESIZE, '/api/terminal/resize', (id, cols, rows) => ({
    id,
    cols,
    rows,
  }));
  register(TERMINAL_INVOKE.DISPOSE, '/api/terminal/dispose', (id) => ({ id }));
  register(TERMINAL_INVOKE.RESTART, '/api/terminal/restart', (id) => ({ id }));
  register(TERMINAL_INVOKE.READ, '/api/terminal/read', (id, cursor, generation, reattach) => ({
    id, cursor: cursor ?? 0, ...(generation ? { generation } : {}),
    ...(reattach === true ? { includeSession: true } : {}),
  }));
  for (const { desktopChannel, hostPath } of Object.values(HOST_TERMINAL_SHELL_READS)) {
    register(desktopChannel, hostPath, () => ({}));
  }
  register(
    TERMINAL_INVOKE.SET_DEFAULT_SHELL_PREF,
    '/api/terminal/set-default-shell-pref',
    (value) => ({ value }),
  );
  return {
    recover() {
      const owner = input.owner();
      for (const id of new Set([...attached.keys(), ...pending.keys()])) {
        const requested = pending.get(id);
        const attachment = requested?.reattach ? requested : attached.get(id);
        if (attachment && sameOwner(attachment.owner, owner) && input.isTrustedWindow(attachment.sender)) {
          attachment.sender.send(TERMINAL_PUSH.RECOVER, { id });
        }
      }
    },
    forward(channel: 'terminal:data' | 'terminal:exit', payload: unknown, owner: unknown) {
      if (!payload || typeof payload !== 'object') return;
      const id = Reflect.get(payload, 'id');
      const requested = pending.get(id);
      const attachment = requested?.reattach ? requested : attached.get(id);
      if (!attachment || !owner || typeof owner !== 'object'
        || !sameOwner(attachment.owner, owner as OwnerStamp)
        || !sameOwner(attachment.owner, input.owner())
        || !input.isTrustedWindow(attachment.sender)) return;
      attachment.sender.send(channel, payload);
    },
  };
}


export function registerHostTerminalLifecycle(input: {
  client: HostClient;
  userDataDir: string;
  instanceId?: string;
  onDesktopQuit: (stop: () => void) => void;
  stopEvents: () => void;
}) {
  input.onDesktopQuit(input.stopEvents);
  const marker = path.join(input.userDataDir, 'host-terminal-shutdown-pending.json');
  const readMarker = (): { instanceId: string; owner: OwnerStamp; before: number } | null => {
    try {
      const value = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (typeof value.instanceId === 'string' && value.instanceId
        && typeof value.owner?.dataOwnerId === 'string' && value.owner.dataOwnerId
        && Number.isSafeInteger(value.owner.ownerGeneration) && value.owner.ownerGeneration >= 0
        && Number.isSafeInteger(value.before) && value.before > 0) return value;
    } catch {
    }
    return null;
  };
  const finish = async (payload: unknown, signal?: AbortSignal): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const result = await input.client.request(
        '/api/terminal/shutdown',
        payload,
        signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      ) as { complete?: unknown } | null;
      if (result?.complete === true) fs.rmSync(marker, { force: true });
    } catch {
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    async replay(signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return;
      const pending = readMarker();
      if (!pending || !input.instanceId) return;
      if (pending.instanceId !== input.instanceId) {
        fs.rmSync(marker, { force: true });
        return;
      }
      await finish({ owner: pending.owner, before: pending.before }, signal);
    },
  };
}
