import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../utils/ipcValidate.js';

interface RootWindow extends Pick<NodeJS.EventEmitter, 'on' | 'off'> {
  readonly id: number;
  readonly mainFrame: { readonly frameToken: string; readonly detached: boolean };
  isDestroyed(): boolean;
}

interface Registration {
  readonly connection: symbol;
  readonly document: string;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
}

interface SelectionRequest {
  readonly purpose: 'ssh-directory';
  readonly hostId: string;
  readonly requestId: string;
}

interface SelectionReply<R> extends SelectionRequest {
  readonly sender: RootWindow;
  readonly senderFrame: RootWindow['mainFrame'] | null;
  readonly registration: R;
  readonly root: string;
}

export interface SshRootSelectionPorts<R extends Registration> {
  current(): {
    window: RootWindow;
    registration: R;
    owner: HostIpcOwnerStamp;
    hostId: string;
  } | null;
  onChange(check: () => void): () => void;
  pick(window: RootWindow, frame: RootWindow['mainFrame'], request: SelectionRequest,
    signal: AbortSignal): Promise<SelectionReply<R> | null>;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original SSH directory selection unavailable');
}

function valid(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value) && Buffer.from(value).toString() === value;
}

function checkSelection<R extends Registration>(
  reply: SelectionReply<R>, window: RootWindow, frame: RootWindow['mainFrame'], registration: R, request: SelectionRequest,
) {
  if (typeof reply !== 'object' || 'dev' in reply || 'ino' in reply ||
      reply.purpose !== 'ssh-directory' || reply.requestId !== request.requestId ||
      reply.hostId !== request.hostId || reply.registration !== registration ||
      reply.sender !== window || reply.senderFrame !== frame) deny();
  const root = reply.root;
  if (!valid(root) || !posix.isAbsolute(root) || posix.normalize(root) !== root ||
      (root !== '/' && root.endsWith('/'))) deny();
  return root;
}

export function createSshRootSelectionCore<R extends Registration>(
  window: RootWindow, registration: R, hostId: string, ports: SshRootSelectionPorts<R>,
) {
  const { id: senderId, mainFrame: frame } = window;
  const { frameToken } = frame;
  const { document, connection, signal, owner: { dataOwnerId, ownerGeneration } } = registration;
  if (!valid(hostId) || !hostId.trim() || !document || typeof connection !== 'symbol' || !frameToken ||
      !dataOwnerId || !Number.isSafeInteger(ownerGeneration) || ownerGeneration < 0) deny();
  const lifetime = new AbortController();
  let detachWindow: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;

  function retire() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    detachWindow?.();
    signal.removeEventListener('abort', retire);
    unsubscribe?.();
  }

  function navigate(details: { isMainFrame?: boolean; isSameDocument?: boolean }, _url: string,
    inPlace?: boolean, main?: boolean) {
    if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? inPlace)) retire();
  }

  function refresh() {
    if (lifetime.signal.aborted) return;
    try {
      const live = ports.current();
      if (!live || live.window !== window || live.hostId !== hostId || live.registration !== registration ||
          live.owner.dataOwnerId !== dataOwnerId || live.owner.ownerGeneration !== ownerGeneration ||
          registration.owner.dataOwnerId !== dataOwnerId || registration.owner.ownerGeneration !== ownerGeneration ||
          'dev' in registration || 'ino' in registration || ('purpose' in registration && registration.purpose !== 'ssh-directory') ||
          registration.document !== document || registration.connection !== connection || registration.signal !== signal ||
          signal.aborted || window.isDestroyed() || window.id !== senderId || window.mainFrame !== frame ||
          frame.detached || frame.frameToken !== frameToken) retire();
    } catch {
      retire();
    }
  }

  function assertBound() {
    refresh();
    if (lifetime.signal.aborted) deny();
  }

  assertBound();
  try {
    detachWindow = subscribeWebContentsEvents(window,
      ['did-start-navigation', navigate],
      ['destroyed', retire],
      ['render-process-gone', retire],
    );
    signal.addEventListener('abort', retire, { once: true });
    unsubscribe = ports.onChange(refresh);
    if (lifetime.signal.aborted) unsubscribe();
    assertBound();
  } catch {
    retire();
    deny();
  }

  async function selectRoot(original: R, id: string, external: AbortSignal) {
    if (original !== registration || id !== hostId || external.aborted) deny();
    assertBound();
    const request = Object.freeze({ purpose: 'ssh-directory', hostId, requestId: randomUUID() } as const);
    const pending = AbortSignal.any([external, lifetime.signal]);
    function assertCurrent() {
      assertBound();
      if (external.aborted) deny();
    }
    const cancelled = Promise.withResolvers<never>();
    const stop = () => cancelled.reject(new Error('SSH directory selection cancelled'));
    pending.addEventListener('abort', stop, { once: true });
    try {
      const selection = Promise.resolve().then(() => {
        assertCurrent();
        return ports.pick(window, frame, request, pending);
      });
      const reply = await Promise.race([cancelled.promise, selection]);
      assertCurrent();
      if (reply === null) return null;
      const root = checkSelection(reply, window, frame, registration, request);
      assertCurrent();
      return Object.freeze({ purpose: 'ssh-directory' as const, registration, id, root, assertCurrent });
    } catch {
      deny();
    } finally {
      pending.removeEventListener('abort', stop);
    }
  }

  return { selectRoot, retire, signal: lifetime.signal };
}
