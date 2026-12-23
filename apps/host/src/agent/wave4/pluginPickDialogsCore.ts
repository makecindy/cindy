import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { issueGhostPickedDirectory } from '../../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { GhostPickSlot, type PickSlotDeps } from '../../../../desktop/src/main/cindy-brain/pickSlot.js';
import type { GhostPipePickResult } from '../../../../desktop/src/shared/ghost.js';
import type { HostPromptDocumentTarget } from '../../host-confirmations.js';

export interface HostPluginPickPlatform {
  canPickPluginDirectory(): boolean;
  requestPluginPickDialog(request: {
    documentId: string;
    ownerGeneration: number;
    ghostName: string;
    purpose: string | null;
    fileAccess: boolean;
  }, signal: AbortSignal): Promise<{ cancelled: boolean; directory: string | null; assertCurrent(): void }>;
}

export interface HostPluginPickCall extends Pick<PickSlotDeps, 'getGhost' | 'getMutationTarget' | 'depositDir'> {
  readonly signal: AbortSignal;
  isLive(): boolean;
  getPendingCallSignal(id: string, callId: string): AbortSignal | null;
  holdCall(id: string, callId: string, budgetMs: number): void;
  releaseCall(id: string, callId: string): void;
  recordPickedDir(id: string, dirAbs: string): void;
  issueDirectory(id: string, dirAbs: string, assertCurrent: () => void): Promise<string>;
}

export interface HostPluginPickDialogsPorts {
  selectMainDocument(): HostPromptDocumentTarget | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  platform(): HostPluginPickPlatform | null | undefined;
  isRemoteCallActive?: (id: string, callId?: string) => boolean;
  now?(): number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginPickDialogs {
  available(): boolean;
  handlePickRequest(id: string, payload: unknown, call: HostPluginPickCall): Promise<GhostPipePickResult>;
  invalidatePlugin(id: string): void;
  invalidateAll(): void;
  close(): void;
}

interface ActivePick {
  readonly id: string;
  readonly call: HostPluginPickCall;
  readonly owner: HostIpcOwnerStamp;
  readonly callSignal: AbortSignal | null;
  readonly cancel: AbortController;
  target?: HostPromptDocumentTarget | null;
  requested: boolean;
  dialog?: Promise<unknown>;
}

const WINDOW_UNAVAILABLE = 'PLUGIN_PICK_WINDOW_UNAVAILABLE';

function unsupported(message: string): GhostPipePickResult {
  return { ok: false, errorCode: 'UNSUPPORTED', message };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function overlaps(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export async function issueHostPickedDirectory(
  protectedRoot: string,
  ghostId: string,
  selected: string,
  assertCurrent: () => void,
): Promise<string> {
  const [directory, managed] = await Promise.all([fs.realpath(selected), fs.realpath(protectedRoot)]);
  if (overlaps(directory, managed) || overlaps(managed, directory)) throw new Error('HOST_STORAGE_PROTECTED');
  return issueGhostPickedDirectory(ghostId, directory, assertCurrent);
}

export function createHostPluginPickDialogs(ports: HostPluginPickDialogsPorts): HostPluginPickDialogs {
  const stop = new AbortController();
  let active: ActivePick | null = null;

  const accountCurrent = (entry: ActivePick) => {
    const owner = ports.readOwnerStamp();
    return !stop.signal.aborted && !!owner?.dataOwnerId && matchesHostIpcOwnerStamp(owner, entry.owner);
  };
  const windowCurrent = (entry: ActivePick) => {
    const target = entry.target;
    return target === undefined || (!!target && !target.registration.signal.aborted
      && matchesHostIpcOwnerStamp(target.registration.owner, entry.owner)
      && ports.selectMainDocument()?.registration === target.registration);
  };
  const current = (entry: ActivePick) => active === entry && !entry.cancel.signal.aborted && entry.call.isLive()
    && accountCurrent(entry) && windowCurrent(entry);
  const callOf = (id: string) => (active?.id === id ? active.call : null);

  async function openOnOriginalWindow(params: Parameters<PickSlotDeps['showDirectoryDialog']>[0]): Promise<string | null> {
    const entry = active;
    if (!entry || entry.requested || params.ghostId !== entry.id || params.mobilePageId !== undefined) {
      throw new Error(WINDOW_UNAVAILABLE);
    }
    entry.requested = true;
    const platform = ports.platform();
    entry.target = ports.selectMainDocument();
    const target = entry.target;
    if (!platform?.canPickPluginDirectory() || !target || !current(entry)) throw new Error(WINDOW_UNAVAILABLE);
    const signal = AbortSignal.any([stop.signal, entry.cancel.signal, entry.call.signal, target.registration.signal,
      ...(entry.callSignal ? [entry.callSignal] : [])]);
    const request = platform.requestPluginPickDialog({
      documentId: target.registration.document,
      ownerGeneration: entry.owner.ownerGeneration,
      ghostName: params.ghostName,
      purpose: params.purpose,
      fileAccess: params.fileAccess === true,
    }, signal);
    entry.dialog = request.catch(() => undefined);
    const reply = await untilAborted(request, signal);
    reply.assertCurrent();
    if (!current(entry)) throw new Error(WINDOW_UNAVAILABLE);
    return reply.cancelled ? null : reply.directory;
  }

  const slot = new GhostPickSlot({
    getGhost: id => callOf(id)?.getGhost(id) ?? null,
    ...(ports.isRemoteCallActive ? { isRemoteCallActive: ports.isRemoteCallActive } : {}),
    getMutationTarget: id => callOf(id)?.getMutationTarget(id) ?? null,
    getPendingCallSignal: (id, callId) => callOf(id)?.getPendingCallSignal(id, callId) ?? null,
    holdCall: (id, callId, budgetMs) => callOf(id)?.holdCall(id, callId, budgetMs),
    releaseCall: (id, callId) => callOf(id)?.releaseCall(id, callId),
    showDirectoryDialog: openOnOriginalWindow,
    issueDirectory: (id, dirAbs, assertCurrent) => {
      const call = callOf(id);
      return call ? call.issueDirectory(id, dirAbs, assertCurrent) : Promise.reject(new Error(WINDOW_UNAVAILABLE));
    },
    depositDir: (id, dirAbs) => callOf(id)?.depositDir(id, dirAbs) ?? { ok: false, message: WINDOW_UNAVAILABLE },
    recordPickedDir: (id, dirAbs) => callOf(id)?.recordPickedDir(id, dirAbs),
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.log ? { log: ports.log } : {}),
  });

  const available = () => {
    if (stop.signal.aborted || ports.platform()?.canPickPluginDirectory() !== true) return false;
    const owner = ports.readOwnerStamp();
    const target = ports.selectMainDocument();
    return !!owner?.dataOwnerId && !!target && !target.registration.signal.aborted
      && matchesHostIpcOwnerStamp(target.registration.owner, owner);
  };

  return {
    available,
    async handlePickRequest(id, payload, call) {
      const request = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload as { mode?: unknown; mobilePageId?: unknown; callId?: unknown } : null;
      if (request?.mode === 'file') return unsupported('This Host cannot import picked files');
      if (request?.mobilePageId !== undefined) return unsupported('This Host cannot pick from a phone plugin page');
      if (!available()) return unsupported('The original Cindy window is unavailable');
      if (active) return { ok: false, errorCode: 'BUSY', message: 'Another directory picker is waiting for the user' };
      const owner = ports.readOwnerStamp();
      if (!owner?.dataOwnerId || !call.isLive()) return unsupported('The original Cindy window is unavailable');
      const entry: ActivePick = {
        id,
        call,
        owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
        callSignal: typeof request?.callId === 'string' && request.callId ? call.getPendingCallSignal(id, request.callId) : null,
        cancel: new AbortController(),
        requested: false,
      };
      active = entry;
      try {
        return await slot.handleRequest(id, payload, () => current(entry));
      } finally {
        const release = () => { if (active === entry) active = null; };
        if (entry.dialog) void entry.dialog.then(release);
        else release();
      }
    },
    invalidatePlugin(id) {
      if (active?.id === id) active.cancel.abort();
    },
    invalidateAll() {
      active?.cancel.abort();
    },
    close() {
      stop.abort();
    },
  };
}
