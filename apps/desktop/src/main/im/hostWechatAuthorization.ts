import { createIpcError } from '../../shared/ipc-errors.js';
import type {
  DocumentScopedImPushStream,
  FeishuRegistrationInvokeDocument,
  FeishuRegistrationInvokeEvent,
} from './feishuRegistrationPushDelivery.js';
import {
  WECHAT_AUTHORIZATION_PUSH_CHANNEL,
  type RegionalPushContents,
  type RegionalPushDeliveryPorts,
  type RegionalPushDocumentTarget,
  type RegionalPushOwner,
  type RegionalPushRegistration,
} from './regionalPushDelivery.js';

export const WECHAT_AUTHORIZATION_MAX_URL_LENGTH = 2048;

const VALID_ATTEMPT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SEEN_URLS_PER_DOCUMENT = 32;
const PROGRESS_WECHAT_AUTH_PHASES = new Set([
  'authorizing',
  'waiting_confirmation',
]);
const TERMINAL_WECHAT_AUTH_PHASES = new Set([
  'connected',
  'disconnected',
  'needs_reauth',
  'disabled_by_policy',
  'error',
]);
const DEFINITE_REJECTION_CODES = new Set([
  'INVALID_PARAMS',
  'INVALID_ARGUMENT',
  'PERMISSION_DENIED',
  'PRECONDITION_FAILED',
  'OWNER_CHANGED',
  'UNSUPPORTED_CAPABILITY',
  'NOT_FOUND',
  'INTERNAL',
]);

export function validateWechatAuthorizationUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > WECHAT_AUTHORIZATION_MAX_URL_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'weixin.qq.com' && !host.endsWith('.weixin.qq.com')) return null;
  return parsed.toString();
}

export interface HostWechatAuthorizationPorts extends RegionalPushDeliveryPorts {
  currentStream(): DocumentScopedImPushStream | undefined;
  isTrustedWindow?(contents: RegionalPushContents): boolean;
  openExternal(url: string): Promise<void>;
  onOpenError?(error: unknown): void;
}

interface ActiveSlot {
  readonly contents: RegionalPushDocumentTarget['contents'];
  readonly frame: RegionalPushDocumentTarget['frame'];
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly page: number;
  readonly target: RegionalPushDocumentTarget;
  readonly seen: Set<string>;
  generation: number;
  cancelledGeneration: number;
  committed: boolean;
  sawAuthProgress: boolean;
  retire(): void;
}

function ownerStamp(value: unknown): (RegionalPushOwner & { readonly dataOwnerId: string }) | null {
  if (!value || typeof value !== 'object') return null;
  const stamp = value as { dataOwnerId?: unknown; ownerGeneration?: unknown };
  if (typeof stamp.dataOwnerId !== 'string' || !stamp.dataOwnerId || !Number.isSafeInteger(stamp.ownerGeneration)) {
    return null;
  }
  return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration as number };
}

function sameOwner(left: RegionalPushOwner, right: RegionalPushOwner | null): boolean {
  return Boolean(right && left.dataOwnerId === right.dataOwnerId && left.ownerGeneration === right.ownerGeneration);
}

function alive(target: RegionalPushDocumentTarget): boolean {
  try {
    return !target.contents.isDestroyed() && !target.frame.isDestroyed() && target.frame.detached !== true;
  } catch {
    return false;
  }
}

function isDefiniteHostRejection(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return DEFINITE_REJECTION_CODES.has((error as { code: string }).code);
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const match = /^\[([A-Z_]+)\]/.exec(message);
  return Boolean(match && DEFINITE_REJECTION_CODES.has(match[1]));
}

export function createHostWechatAuthorizationDelivery(ports: HostWechatAuthorizationPorts) {
  const slotsByStream = new WeakMap<DocumentScopedImPushStream, Map<string, ActiveSlot>>();
  const openMaps = new Set<Map<string, ActiveSlot>>();
  const trackedStreams = new WeakSet<DocumentScopedImPushStream>();
  let nextSlotGeneration = 0;
  let closed = false;

  function currentOwner(): RegionalPushOwner | null {
    if (ports.boundaryPending()) return null;
    return ports.owner();
  }

  function closeConnection(stream: DocumentScopedImPushStream): void {
    const map = slotsByStream.get(stream);
    if (!map) return;
    for (const slot of [...map.values()]) slot.retire();
    slotsByStream.delete(stream);
    openMaps.delete(map);
  }

  function close(): void {
    closed = true;
    for (const map of [...openMaps]) {
      for (const slot of [...map.values()]) slot.retire();
    }
    openMaps.clear();
  }

  function register(
    stream: DocumentScopedImPushStream,
    document: string,
    stamp: unknown,
    target: RegionalPushDocumentTarget,
  ): RegionalPushRegistration | null {
    if (closed || !stream || stream.signal.aborted || ports.currentStream() !== stream) return null;
    if (typeof document !== 'string' || !document || !target || !alive(target)) return null;
    if (ports.isTrustedWindow && !ports.isTrustedWindow(target.contents)) return null;
    const owner = ownerStamp(stamp);
    if (!owner || !sameOwner(owner, currentOwner())) return null;
    let page: number;
    try {
      page = target.pageGeneration();
    } catch {
      return null;
    }
    const existing = slotsByStream.get(stream)?.get(document);
    if (existing) {
      if (
        existing.contents === target.contents
        && existing.frame === target.frame
        && existing.ownerId === owner.dataOwnerId
        && existing.ownerGeneration === owner.ownerGeneration
        && existing.page === page
      ) {
        return { retire: () => existing.retire() };
      }
      return null;
    }
    let map = slotsByStream.get(stream);
    if (!map) {
      map = new Map();
      slotsByStream.set(stream, map);
    }
    const activeMap = map;
    let unwatch = () => {};
    let retired = false;
    const slot: ActiveSlot = {
      contents: target.contents,
      frame: target.frame,
      ownerId: owner.dataOwnerId,
      ownerGeneration: owner.ownerGeneration,
      page,
      target,
      seen: new Set(),
      generation: 0,
      cancelledGeneration: 0,
      committed: false,
      sawAuthProgress: false,
      retire() {
        if (activeMap.get(document) !== slot) return;
        retired = true;
        activeMap.delete(document);
        if (!activeMap.size) openMaps.delete(activeMap);
        unwatch();
      },
    };
    activeMap.set(document, slot);
    openMaps.add(activeMap);
    try {
      unwatch = target.watchGone(() => slot.retire());
    } catch {
      slot.retire();
      return null;
    }
    if (retired) {
      unwatch();
      return null;
    }
    if (!trackedStreams.has(stream)) {
      trackedStreams.add(stream);
      stream.signal.addEventListener('abort', () => closeConnection(stream), { once: true });
    }
    return { retire: () => slot.retire() };
  }

  async function invokeAuthorize<T>(
    event: FeishuRegistrationInvokeEvent,
    document: FeishuRegistrationInvokeDocument,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const stream = ports.currentStream();
    const owner = currentOwner();
    const frame = event.senderFrame;
    const sender = event.sender;
    if (
      closed
      || !stream
      || stream.signal.aborted
      || !owner?.dataOwnerId
      || !document.id
      || document.signal.aborted
      || !sender
      || !frame
      || sender.isDestroyed()
      || frame.isDestroyed()
      || frame.detached === true
      || (sender.mainFrame !== undefined && frame !== sender.mainFrame)
      || (ports.isTrustedWindow && !ports.isTrustedWindow(sender))
    ) {
      throw createIpcError('PERMISSION_DENIED', 'WeChat authorization window unavailable');
    }
    const alreadyRegistered = slotsByStream.get(stream)?.has(document.id) === true;
    const registration = register(stream, document.id, owner, {
      contents: sender,
      frame,
      pageGeneration: () => (document.signal.aborted ? 1 : 0),
      watchGone(onGone) {
        if (document.signal.aborted) {
          onGone();
          return () => {};
        }
        const retire = () => onGone();
        document.signal.addEventListener('abort', retire, { once: true });
        return () => document.signal.removeEventListener('abort', retire);
      },
    });
    if (!registration) {
      throw createIpcError('PERMISSION_DENIED', 'WeChat authorization window unavailable');
    }
    const activeSlot = slotsByStream.get(stream)?.get(document.id);
    const prevGeneration = activeSlot?.generation ?? 0;
    const prevSawAuthProgress = activeSlot?.sawAuthProgress ?? false;
    const prevCommitted = activeSlot?.committed ?? false;
    const nextGeneration = activeSlot ? ++nextSlotGeneration : 0;
    if (activeSlot) {
      activeSlot.generation = nextGeneration;
      activeSlot.sawAuthProgress = false;
      activeSlot.committed = false;
    }
    try {
      const result = await invoke();
      const liveSlot = slotsByStream.get(stream)?.get(document.id);
      if (liveSlot && liveSlot === activeSlot && liveSlot.generation === nextGeneration) {
        liveSlot.committed = true;
      }
      return result;
    } catch (error) {
      const definiteOrDead = (
        isDefiniteHostRejection(error)
        || stream.signal.aborted
        || document.signal.aborted
        || !sameOwner(owner, currentOwner())
      );
      if (definiteOrDead) {
        if (!alreadyRegistered) {
          registration.retire();
        } else if (activeSlot && activeSlot.generation === nextGeneration) {
          if (activeSlot.cancelledGeneration >= prevGeneration) {
            activeSlot.retire();
          } else {
            activeSlot.generation = prevGeneration;
            activeSlot.sawAuthProgress = prevSawAuthProgress;
            activeSlot.committed = prevCommitted;
          }
        }
      }
      throw error;
    }
  }

  async function invokeCancel<T>(
    _event: FeishuRegistrationInvokeEvent,
    document: FeishuRegistrationInvokeDocument,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const stream = ports.currentStream();
    const targetSlot = stream && document.id ? slotsByStream.get(stream)?.get(document.id) : undefined;
    const targetGeneration = targetSlot?.generation;
    try {
      return await invoke();
    } finally {
      if (targetSlot && targetGeneration !== undefined) {
        if (targetGeneration > targetSlot.cancelledGeneration) {
          targetSlot.cancelledGeneration = targetGeneration;
        }
        if (targetSlot.generation === targetGeneration) targetSlot.retire();
      }
    }
  }

  function receive(channel: string, envelope: unknown, ownerStampInput: unknown): boolean {
    if (closed || channel !== WECHAT_AUTHORIZATION_PUSH_CHANNEL) return false;
    const stream = ports.currentStream();
    const frame = envelope as { document?: unknown; streamId?: unknown; value?: unknown } | null;
    if (!stream || stream.signal.aborted || frame?.streamId !== stream.id || typeof frame.document !== 'string') {
      return false;
    }
    const stamp = ownerStamp(ownerStampInput);
    if (!stamp || !sameOwner(stamp, currentOwner())) return false;
    const slot = slotsByStream.get(stream)?.get(frame.document);
    if (!slot) return false;
    if (slot.ownerId !== stamp.dataOwnerId || slot.ownerGeneration !== stamp.ownerGeneration) {
      slot.retire();
      return false;
    }
    if (!alive(slot.target) || (ports.isTrustedWindow && !ports.isTrustedWindow(slot.contents))) {
      slot.retire();
      return false;
    }
    try {
      if (slot.target.pageGeneration() !== slot.page) {
        slot.retire();
        return false;
      }
    } catch {
      slot.retire();
      return false;
    }
    const payload = frame.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const { url, attemptId } = payload as { url?: unknown; attemptId?: unknown };
    if (typeof attemptId !== 'string' || !VALID_ATTEMPT_ID.test(attemptId)) return false;
    const validUrl = validateWechatAuthorizationUrl(url);
    if (!validUrl) return false;
    const dedupeKey = `${attemptId}\u0000${validUrl}`;
    if (slot.seen.has(dedupeKey)) return true;
    if (slot.seen.size >= MAX_SEEN_URLS_PER_DOCUMENT) {
      const oldest = slot.seen.values().next().value;
      if (oldest !== undefined) slot.seen.delete(oldest);
    }
    slot.seen.add(dedupeKey);
    slot.sawAuthProgress = true;
    void Promise.resolve(ports.openExternal(validUrl)).catch(error => ports.onOpenError?.(error));
    return true;
  }

  function applyObservedPhase(slot: ActiveSlot, phase: string): void {
    if (PROGRESS_WECHAT_AUTH_PHASES.has(phase)) {
      slot.sawAuthProgress = true;
      return;
    }
    if (!TERMINAL_WECHAT_AUTH_PHASES.has(phase)) return;
    if (slot.sawAuthProgress || (phase === 'connected' && slot.committed)) {
      slot.retire();
    }
  }

  function observeState(envelope: unknown, ownerStampInput: unknown): void {
    if (closed) return;
    const stream = ports.currentStream();
    if (!stream || stream.signal.aborted) return;
    const stamp = ownerStamp(ownerStampInput);
    if (!stamp || !sameOwner(stamp, currentOwner())) return;
    const raw = envelope as { document?: unknown; streamId?: unknown; value?: unknown; phase?: unknown } | null;
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.streamId === 'string' && typeof raw.document === 'string') {
      if (raw.streamId !== stream.id) return;
      const phase = (raw.value as { phase?: unknown } | null)?.phase;
      if (typeof phase === 'string') {
        const slot = slotsByStream.get(stream)?.get(raw.document);
        if (slot) applyObservedPhase(slot, phase);
      }
      return;
    }
    if (typeof raw.phase === 'string') {
      const map = slotsByStream.get(stream);
      if (!map) return;
      for (const slot of [...map.values()]) {
        if (slot.ownerId === stamp.dataOwnerId && slot.ownerGeneration === stamp.ownerGeneration) {
          applyObservedPhase(slot, raw.phase);
        }
      }
    }
  }

  function size(): number {
    let total = 0;
    for (const map of openMaps) total += map.size;
    return total;
  }

  return {
    register,
    invokeAuthorize,
    invokeCancel,
    receive,
    observeState,
    closeConnection,
    close,
    size,
  };
}

export type HostWechatAuthorizationDelivery = ReturnType<typeof createHostWechatAuthorizationDelivery>;
