import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';
import { pickProviderImportFile } from '../host-window-adapters/m7ProviderImportPicker.js';

type Document = { id: string; signal: AbortSignal };
type Approval = {
  providerId: string;
  action: 'create' | 'update' | 'replace-key';
  destination?: string;
  interrupt?: true;
  displayName?: string;
};
type PreviewEntry = {
  owner: string;
  target: string | undefined;
  providerId: string;
  action: Approval['action'];
  displayName: string;
};
type DocumentPreviewCache = {
  entries: Map<string, PreviewEntry>;
  versions: Map<string, number>;
  signal?: AbortSignal;
  onAbort?: () => void;
};
type WindowServices = {
  window(event: IpcMainInvokeEvent): BrowserWindow | null;
  owner(): string | null;
  openAuthorization?(url: string): Promise<void>;
  dialog: Parameters<typeof pickProviderImportFile>[3];
  approve(window: BrowserWindow, approval: Approval, signal: AbortSignal): Promise<boolean>;
};

let services: WindowServices | undefined;
let previewSeq = 0;
const previewCaches = new Map<string, DocumentPreviewCache>();

function cleanupPreviewCache(documentId: string, cache: DocumentPreviewCache) {
  if (cache.entries.size > 0 || cache.versions.size > 0) return;
  if (cache.signal && cache.onAbort) cache.signal.removeEventListener('abort', cache.onAbort);
  if (previewCaches.get(documentId) === cache) previewCaches.delete(documentId);
}

function clearAllPreviewCaches() {
  for (const cache of previewCaches.values()) {
    if (cache.signal && cache.onAbort) cache.signal.removeEventListener('abort', cache.onAbort);
  }
  previewCaches.clear();
}

function ensurePreviewCache(documentId: string, signal: AbortSignal): DocumentPreviewCache {
  let cache = previewCaches.get(documentId);
  if (!cache) {
    cache = { entries: new Map(), versions: new Map() };
    previewCaches.set(documentId, cache);
  }
  if (cache.signal !== signal) {
    if (cache.signal && cache.onAbort) cache.signal.removeEventListener('abort', cache.onAbort);
    const current = cache;
    const onAbort = () => {
      if (current.signal !== signal) return;
      if (previewCaches.get(documentId) === current) previewCaches.delete(documentId);
    };
    current.signal = signal;
    current.onAbort = onAbort;
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return cache;
}

function invalidatePreview(documentId: string, id: string) {
  const cache = previewCaches.get(documentId);
  if (!cache) return;
  cache.entries.delete(id);
  cache.versions.delete(id);
  cleanupPreviewCache(documentId, cache);
}

function readPreviewDisplayName(value: unknown): {
  providerId: string;
  action: Approval['action'];
  displayName: string;
} | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (typeof row.providerId !== 'string' || !row.providerId) return null;
  if (row.action !== 'create' && row.action !== 'update' && row.action !== 'replace-key') return null;
  const displayName = typeof row.existingProviderName === 'string' && row.existingProviderName.trim()
    ? row.existingProviderName
    : typeof row.name === 'string' && row.name.trim()
      ? row.name
      : null;
  if (!displayName) return null;
  return { providerId: row.providerId, action: row.action, displayName };
}

export function installProviderImportWindow(input: WindowServices) {
  clearAllPreviewCaches();
  services = input;
}

function deny(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original import window required');
}

export function captureProviderWindow(event: IpcMainInvokeEvent, document: Document) {
  const native = services ?? deny();
  const frame = event.senderFrame;
  const owner = native.owner();
  const window = native.window(event) ?? deny();
  const check = () => {
    if (!owner || native.owner() !== owner || !frame || frame.detached || frame.isDestroyed() || frame.parent ||
        document.signal.aborted || window.isDestroyed() || window.webContents !== event.sender ||
        event.sender.isDestroyed() || frame !== event.sender.mainFrame || window !== native.window(event)) deny();
  };
  check();
  return { native, window, owner: owner!, check };
}

export async function observeProviderImportChannel(
  document: Document,
  channel: 'maker:provider:import:preview' | 'maker:provider:import:cancel' | 'maker:provider:import:local-edit',
  args: readonly unknown[],
  call: () => Promise<unknown>,
) {
  const id = args[0];
  if (typeof id !== 'string' || !id) return call();
  if (channel === 'maker:provider:import:cancel' || channel === 'maker:provider:import:local-edit') {
    invalidatePreview(document.id, id);
    return call();
  }
  if (!services || document.signal.aborted) {
    invalidatePreview(document.id, id);
    return call();
  }
  const target = typeof args[1] === 'string' ? args[1] : undefined;
  const owner = services.owner();
  const cache = ensurePreviewCache(document.id, document.signal);
  const token = ++previewSeq;
  cache.entries.delete(id);
  cache.versions.set(id, token);
  try {
    const result = await call();
    if (
      cache.versions.get(id) === token &&
      !document.signal.aborted &&
      owner &&
      services?.owner() === owner
    ) {
      const parsed = readPreviewDisplayName(result);
      if (parsed) cache.entries.set(id, { owner, target, ...parsed });
    }
    return result;
  } finally {
    if (cache.versions.get(id) === token) {
      cache.versions.delete(id);
      cleanupPreviewCache(document.id, cache);
    }
  }
}

export async function invokeProviderImport(event: IpcMainInvokeEvent, document: Document,
  channel: string, args: readonly unknown[], call: (intent: unknown) => Promise<unknown>) {
  const { native, window, owner, check } = captureProviderWindow(event, document);
  if (channel === 'maker:provider:import:file') {
    if (args.length) deny();
    const { ticket } = await call({ start: true }) as { ticket: string };
    check();
    const selected = await pickProviderImportFile(document.id, window, check, native.dialog);
    check();
    if (!selected) return null;
    const { ids } = await call({ ticket, selected }) as { ids: string[] };
    check();
    return ids.length === 1 ? ids[0] : ids;
  }
  const [id, target, interrupt] = args;
  if (channel !== 'maker:provider:import:confirm' || args.length > 3 || typeof id !== 'string' ||
      (target !== undefined && typeof target !== 'string') || (interrupt !== undefined && interrupt !== true)) deny();
  const { ticket, providerId, action, destination } = await call({ id, ...(target !== undefined && { target }),
    ...(interrupt && { interrupt }) }) as Omit<Approval, 'interrupt' | 'displayName'> & { ticket: string };
  const cached = previewCaches.get(document.id)?.entries.get(id);
  const displayName = cached &&
    cached.owner === owner &&
    cached.target === target &&
    cached.providerId === providerId &&
    cached.action === action
    ? cached.displayName
    : undefined;
  const approval: Approval = {
    providerId,
    action,
    ...(destination !== undefined ? { destination } : {}),
    ...(interrupt && !destination ? { interrupt: true as const } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
  };
  check();
  if (approval.destination || approval.action !== 'create' || interrupt) {
    if (!await native.approve(window, approval, document.signal))
      throw createIpcError('MUTATION_CANCELLED', 'Import not confirmed');
    check();
  }
  const result = await call({ ticket });
  check();
  if (result && typeof result === 'object' && (result as { ok?: unknown }).ok === true) {
    invalidatePreview(document.id, id);
  }
  return result;
}
