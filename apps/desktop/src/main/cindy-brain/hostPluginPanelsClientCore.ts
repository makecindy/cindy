import fs from 'node:fs';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isValidGhostId, type GhostHandoffFile, type GhostPanelMediaTarget } from '../../shared/ghost.js';
import { isGhostInstanceId, isPluginInstanceKey, parsePluginStoragePart } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { GhostPanelGuestRegistry, GhostPanelSlotAcquireResult } from './ghostPanelSlotCore.js';
import { handoffDirectory } from './handoffFolder.js';
import { panelSlotToken } from './pluginWindowRepliesCore.js';

export interface HostPanelDocumentLike {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface HostPanelSenderLike {
  readonly id: number;
  isDestroyed(): boolean;
}

export interface HostMainShellWindowLike {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  readonly webContents: {
    send(channel: string, ...args: unknown[]): void;
  };
}

export interface HostHandoffReceiptStoreLike {
  currentRoot(): string;
  hold(key: string): (() => void) | null;
}

interface HostHandoffReceipt {
  id: string;
  key: string;
  owner: HostIpcOwnerStamp;
  source: string;
  dir: string;
  identity: string;
}

const MAX_PANEL_SCOPE_LENGTH = 512;

function trimTrailingUndefined(args: readonly unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end -= 1;
  return args.slice(0, end);
}

function ownerKey(stamp: HostIpcOwnerStamp | null): HostIpcOwnerStamp | null {
  return stamp?.dataOwnerId ? stamp : null;
}

export async function invokeHostResolvePanelMedia(
  document: HostPanelDocumentLike,
  args: readonly unknown[],
  deps: {
    readOwner(): HostIpcOwnerStamp | null;
    resolveHandoverTarget(token: unknown, uri: unknown): GhostPanelMediaTarget | null;
    invoke(wireArgs: readonly unknown[]): Promise<unknown>;
  },
): Promise<unknown> {
  const [uri, purpose, instanceId, sourceToken] = args;
  if (typeof uri !== 'string') throwIpcError('INVALID_PARAMS', 'uri must be a string');
  if (instanceId !== undefined && (typeof instanceId !== 'string' || !isGhostInstanceId(instanceId))) {
    throwIpcError('INVALID_PARAMS', 'instanceId must be a valid Plugin instance');
  }
  const owner = ownerKey(deps.readOwner());
  document.signal.throwIfAborted();
  const handoverTarget = sourceToken === undefined ? null : deps.resolveHandoverTarget(sourceToken, uri);
  if (sourceToken !== undefined && (!handoverTarget || purpose === 'menu' ||
      (instanceId !== undefined && instanceId !== handoverTarget.instanceId))) {
    throwIpcError('NOT_FOUND', '媒体拖拽来源已失效，请从当前插件面板重新拖拽');
  }
  const wireArgs = handoverTarget
    ? [uri, 'attach', handoverTarget.instanceId]
    : trimTrailingUndefined([uri, purpose, instanceId]);
  const resolved = await deps.invoke(wireArgs);
  document.signal.throwIfAborted();
  if (!owner || !matchesHostIpcOwnerStamp(owner, deps.readOwner() ?? { dataOwnerId: null, ownerGeneration: -1 })) {
    throwIpcError('OWNER_CHANGED', 'Plugin media owner changed');
  }
  if (sourceToken !== undefined && !deps.resolveHandoverTarget(sourceToken, uri)) {
    throwIpcError('NOT_FOUND', '媒体来源已变化，请从当前插件面板重试');
  }
  return resolved;
}

export function createHostPanelSlotClient(deps: {
  registry(): GhostPanelGuestRegistry | null;
  readOwner(): HostIpcOwnerStamp | null;
}) {
  const trackedByDocument = new WeakMap<AbortSignal, Set<{
    instanceKey: string;
    token: string;
    ownerId: number;
    scope: string | undefined;
  }>>();

  function remember(
    signal: AbortSignal,
    entry: { instanceKey: string; token: string; ownerId: number; scope: string | undefined },
  ) {
    let set = trackedByDocument.get(signal);
    if (!set) {
      set = new Set();
      trackedByDocument.set(signal, set);
      signal.addEventListener('abort', () => {
        const reg = deps.registry();
        const items = trackedByDocument.get(signal);
        trackedByDocument.delete(signal);
        if (!reg || !items) return;
        for (const item of items) {
          reg.release(item.instanceKey, item.token, item.ownerId, item.scope);
        }
      }, { once: true });
    }
    set.add(entry);
  }

  return {
    async acquire(
      sender: HostPanelSenderLike,
      document: HostPanelDocumentLike,
      args: readonly unknown[],
      invoke: (wireArgs: readonly unknown[]) => Promise<unknown>,
      releaseLate?: (wireArgs: readonly unknown[]) => Promise<unknown>,
    ): Promise<GhostPanelSlotAcquireResult> {
      const [rawInstanceKey, rawRequestId, rawScope] = args;
      if (!isPluginInstanceKey(rawInstanceKey)) {
        throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
      }
      const requestId = rawRequestId === undefined ? undefined : panelSlotToken(rawRequestId, 'requestId');
      const scope = rawScope === undefined ? undefined : panelSlotToken(rawScope, 'scope', MAX_PANEL_SCOPE_LENGTH);
      if (sender.isDestroyed() || document.signal.aborted ||
          deps.registry()?.hasNativeReservation(rawInstanceKey, scope)) {
        return { acquired: false, token: null };
      }
      const owner = ownerKey(deps.readOwner());
      const wireArgs = trimTrailingUndefined([rawInstanceKey, requestId, scope]);
      const result = (await invoke(wireArgs)) as GhostPanelSlotAcquireResult;
      if (!result?.acquired || !result.token) return result;
      const current = owner && matchesHostIpcOwnerStamp(owner, deps.readOwner() ?? { dataOwnerId: null, ownerGeneration: -1 });
      const registry = deps.registry();
      if (registry?.hasNativeReservation(rawInstanceKey, scope)) {
        if (current) {
          try {
            await releaseLate?.(trimTrailingUndefined([rawInstanceKey, result.token, scope]));
          } catch {
          }
        }
        return { acquired: false, token: null };
      }
      if (sender.isDestroyed() || document.signal.aborted || !current ||
          registry?.trackExternalHolder(rawInstanceKey, result.token, sender.id, scope) === false) {
        return { acquired: false, token: null };
      }
      remember(document.signal, { instanceKey: rawInstanceKey, token: result.token, ownerId: sender.id, scope });
      return result;
    },

    async release(
      sender: HostPanelSenderLike,
      document: HostPanelDocumentLike,
      args: readonly unknown[],
      invoke: (wireArgs: readonly unknown[]) => Promise<unknown>,
    ): Promise<unknown> {
      const [rawInstanceKey, rawToken, rawScope] = args;
      if (!isPluginInstanceKey(rawInstanceKey)) {
        throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
      }
      const token = panelSlotToken(rawToken, 'token');
      const scope = rawScope === undefined ? undefined : panelSlotToken(rawScope, 'scope', MAX_PANEL_SCOPE_LENGTH);
      const tracked = trackedByDocument.get(document.signal);
      if (tracked) {
        for (const item of tracked) {
          if (item.instanceKey === rawInstanceKey && item.token === token &&
              item.ownerId === sender.id && item.scope === scope) {
            tracked.delete(item);
          }
        }
      }
      await deps.registry()?.waitGuestReleased(rawInstanceKey, token, sender.id, scope);
      return invoke(trimTrailingUndefined([rawInstanceKey, token, scope]));
    },
  };
}

export function createHostHandoffClient(deps: {
  readOwner(): HostIpcOwnerStamp | null;
  store(): HostHandoffReceiptStoreLike;
  readKey?(id: string): string | null;
  openPath(dir: string): Promise<string>;
}) {
  const receipts = new WeakMap<AbortSignal, HostHandoffReceipt>();
  const watched = new WeakSet<AbortSignal>();

  function watch(signal: AbortSignal) {
    if (watched.has(signal)) return;
    watched.add(signal);
    signal.addEventListener('abort', () => {
      receipts.delete(signal);
    }, { once: true });
  }

  return {
    async list(
      document: HostPanelDocumentLike,
      args: readonly unknown[],
      invoke: (wireArgs: readonly unknown[]) => Promise<unknown>,
    ): Promise<unknown> {
      const [id, withSource] = args;
      if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
      if (typeof withSource === 'string') {
        if (receipts.get(document.signal)?.source === withSource) {
          receipts.delete(document.signal);
        }
        return invoke([id, withSource]);
      }
      if (withSource !== true) {
        return invoke(trimTrailingUndefined([id, withSource]));
      }
      document.signal.throwIfAborted();
      const owner = ownerKey(deps.readOwner());
      const root = deps.store().currentRoot();
      receipts.delete(document.signal);
      const result = (await invoke([id, true])) as { files: GhostHandoffFile[]; source: string | null };
      document.signal.throwIfAborted();
      if (!owner || !matchesHostIpcOwnerStamp(owner, deps.readOwner() ?? { dataOwnerId: null, ownerGeneration: -1 })) {
        throwIpcError('OWNER_CHANGED', 'Handoff list owner changed');
      }
      if (!result || Array.isArray(result) || !result.source) return result;
      const slash = result.source.indexOf('/');
      const identity = slash > 0 ? result.source.slice(slash + 1) : '';
      if (!identity) return { files: result.files, source: null };
      const hintedKey = deps.readKey?.(id) ?? null;
      let candidateKey: string | null = hintedKey && handoffDirectory(root, hintedKey)?.identity === identity
        ? hintedKey
        : handoffDirectory(root, id)?.identity === identity
          ? id
          : null;
      if (!candidateKey) {
        try {
          for (const entry of fs.readdirSync(root)) {
            if (parsePluginStoragePart(entry)?.ghostId === id && handoffDirectory(root, entry)?.identity === identity) {
              candidateKey = entry;
              break;
            }
          }
        } catch {
          candidateKey = null;
        }
      }
      const localDir = candidateKey ? handoffDirectory(root, candidateKey) : null;
      if (!candidateKey || !localDir || localDir.identity !== identity) {
        return { files: result.files, source: null };
      }
      watch(document.signal);
      receipts.set(document.signal, {
        id,
        key: candidateKey,
        owner,
        source: result.source,
        dir: localDir.dir,
        identity,
      });
      return result;
    },

    async folder(
      document: HostPanelDocumentLike,
      args: readonly unknown[],
      invokeHostConfirm: (id: string, key: string, identity: string) => Promise<unknown>,
      fallbackLegacy: () => Promise<unknown>,
    ): Promise<unknown> {
      const [id, source, open] = args;
      if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
      const receipt = receipts.get(document.signal);
      if (!receipt || typeof source !== 'string' || receipt.id !== id || receipt.source !== source) {
        return fallbackLegacy();
      }
      const store = deps.store();
      const current = () => !document.signal.aborted
        && receipts.get(document.signal) === receipt
        && matchesHostIpcOwnerStamp(receipt.owner, deps.readOwner() ?? { dataOwnerId: null, ownerGeneration: -1 })
        && handoffDirectory(store.currentRoot(), receipt.key)?.identity === receipt.identity
        && handoffDirectory(path.dirname(receipt.dir), receipt.key)?.identity === receipt.identity;
      if (!current()) return null;
      const release = store.hold(receipt.key);
      if (!release) return null;
      try {
        if (!current()) return null;
        const confirmed = await invokeHostConfirm(id, receipt.key, receipt.identity);
        if (confirmed !== receipt.dir || !current()) return null;
        if (open === true) {
          if (await deps.openPath(receipt.dir)) throw new Error('Unable to open handoff directory');
          if (!current()) return null;
        }
        return receipt.dir;
      } finally {
        release();
      }
    },
  };
}

export async function invokeHostOpenRetirement(
  document: HostPanelDocumentLike,
  args: readonly unknown[],
  deps: {
    readOwner(): HostIpcOwnerStamp | null;
    selectMainWindow(): HostMainShellWindowLike | null;
    invoke(id: string): Promise<unknown>;
  },
): Promise<{ ok: true }> {
  const [id] = args;
  if (typeof id !== 'string' || !isValidGhostId(id)) {
    throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
  }
  document.signal.throwIfAborted();
  const owner = ownerKey(deps.readOwner());
  if (!owner) throwIpcError('PRECONDITION_FAILED', 'Plugin owner unavailable');
  if (!deps.selectMainWindow()) {
    throwIpcError('PRECONDITION_FAILED', 'Main window is unavailable');
  }
  await deps.invoke(id);
  document.signal.throwIfAborted();
  if (!matchesHostIpcOwnerStamp(owner, deps.readOwner() ?? { dataOwnerId: null, ownerGeneration: -1 })) {
    throwIpcError('OWNER_CHANGED', 'Plugin owner changed');
  }
  const target = deps.selectMainWindow();
  if (!target || target.isDestroyed()) {
    throwIpcError('PRECONDITION_FAILED', 'Main window is unavailable');
  }
  target.webContents.send('ghosts:retirement-open', id);
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
  return { ok: true };
}
