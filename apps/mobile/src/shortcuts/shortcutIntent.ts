import { allDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
import type { ShortcutDestination, ShortcutForegroundAction } from './native';

const VALID_DESTINATIONS = new Set<ShortcutDestination>([
  'pending-tasks',
  'new-task',
  'remote-desktop',
  'usage',
  'automations',
  'home',
]);

const MAX_PARAM_LENGTH = 256;
const MAX_TEXT_LENGTH = 8_000;
const AUTO_VOICE_TTL_MS = 15_000;
const MAX_SEEN_IDS = 64;

const seenActionIds = new Set<string>();
const pendingActions: ShortcutForegroundAction[] = [];
const actionListeners = new Set<() => void>();

export interface ShortcutAutoVoiceRequest {
  id: string;
  deviceId?: string;
  expiresAtMs: number;
}

let pendingAutoVoice: ShortcutAutoVoiceRequest | null = null;
let autoVoiceAttempted = false;
const autoVoiceListeners = new Set<() => void>();

function trimString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function validId(value: unknown): string | undefined {
  const trimmed = trimString(value, MAX_PARAM_LENGTH);
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function rememberActionId(id: string): boolean {
  if (seenActionIds.has(id)) return false;
  if (seenActionIds.size >= MAX_SEEN_IDS) {
    const oldest = seenActionIds.values().next().value;
    if (oldest !== undefined) seenActionIds.delete(oldest);
  }
  seenActionIds.add(id);
  return true;
}

function parseDestination(value: unknown): ShortcutDestination {
  if (typeof value === 'string' && VALID_DESTINATIONS.has(value as ShortcutDestination)) {
    return value as ShortcutDestination;
  }
  return 'pending-tasks';
}

/**
 * Validates an untrusted native `CindyShortcuts` foreground action payload.
 * Returns null if the action kind or required identifiers are malformed.
 */
export function parseNativeForegroundAction(
  raw: Record<string, unknown> | null | undefined,
): ShortcutForegroundAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = raw.kind;
  const id = validId(raw.id) ?? `native:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const createdAtMs = typeof raw.createdAtMs === 'number' && Number.isFinite(raw.createdAtMs)
    ? raw.createdAtMs
    : undefined;
  switch (kind) {
    case 'voice_new_task':
      return {
        id,
        kind: 'voice_new_task',
        deviceId: validId(raw.deviceId),
        deviceName: trimString(raw.deviceName, MAX_PARAM_LENGTH),
        initialText: trimString(raw.initialText, MAX_TEXT_LENGTH),
        createdAtMs,
      };
    case 'voice_call':
      return {
        id,
        kind: 'voice_call',
        companionId: validId(raw.companionId),
        botId: validId(raw.botId),
        companionName: trimString(raw.companionName, MAX_PARAM_LENGTH),
        createdAtMs,
      };
    case 'new_task':
      return {
        id,
        kind: 'new_task',
        deviceId: validId(raw.deviceId),
        deviceName: trimString(raw.deviceName, MAX_PARAM_LENGTH),
        initialText: trimString(raw.initialText, MAX_TEXT_LENGTH),
        createdAtMs,
      };
    case 'open_destination':
      return {
        id,
        kind: 'open_destination',
        destination: parseDestination(raw.destination),
        deviceId: validId(raw.deviceId),
        deviceName: trimString(raw.deviceName, MAX_PARAM_LENGTH),
        createdAtMs,
      };
    case 'open_session': {
      const sessionId = validId(raw.sessionId);
      const deviceId = validId(raw.deviceId);
      if (!sessionId || !deviceId) return null;
      return {
        id,
        kind: 'open_session',
        sessionId,
        deviceId,
        deviceName: trimString(raw.deviceName, MAX_PARAM_LENGTH),
        createdAtMs,
      };
    }
    default:
      return null;
  }
}

function supportedShortcutSchemes(): Set<string> {
  return new Set([
    ...allDeepLinkSchemes().map((s) => s.toLowerCase()),
    'cindy',
    'cindycn',
    'cindydev',
  ]);
}

/**
 * Recognizes `<scheme>://shortcut/<action>?...` or `/shortcut/<action>?...`
 * emitted by iOS 18+ Action Button / Control Center / Lock Screen Controls and URL-scheme launchers.
 */
export function parseShortcutDeepLink(rawPath: string): ShortcutForegroundAction | null {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const schemeMatch = /^([a-zA-Z][\w+.-]*):\/\//.exec(rawPath);
  if (schemeMatch && !supportedShortcutSchemes().has(schemeMatch[1]!.toLowerCase())) {
    return null;
  }
  const noScheme = rawPath.replace(/^[a-zA-Z][\w+.-]*:\/\//, '/');
  const withoutHash = noScheme.split('#')[0] ?? '';
  const queryIndex = withoutHash.indexOf('?');
  const rawPathname = (queryIndex < 0 ? withoutHash : withoutHash.slice(0, queryIndex)).replace(/\/+$/, '');
  const queryString = queryIndex < 0 ? '' : withoutHash.slice(queryIndex + 1);

  const match = /^\/shortcut\/([a-z0-9-]+)$/i.exec(rawPathname);
  if (!match) return null;
  const actionSlug = match[1]!.toLowerCase();

  const params = new Map<string, string>();
  for (const pair of queryString.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const rawKey = eq < 0 ? pair : pair.slice(0, eq);
    const rawVal = eq < 0 ? '' : pair.slice(eq + 1);
    try {
      params.set(decodeURIComponent(rawKey), decodeURIComponent(rawVal));
    } catch {
      // Ignore malformed query pairs rather than forwarding corrupted bytes.
    }
  }

  const nonce = validId(params.get('nonce'));
  const id = nonce
    ? `url:${actionSlug}:${nonce}`
    : `url:${actionSlug}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const deviceId = validId(params.get('deviceId') ?? params.get('device'));
  const deviceName = trimString(params.get('deviceName'), MAX_PARAM_LENGTH);
  const initialText = trimString(params.get('initialText') ?? params.get('text'), MAX_TEXT_LENGTH);

  switch (actionSlug) {
    case 'voice-new-task':
      return { id, kind: 'voice_new_task', deviceId, deviceName, initialText };
    case 'voice-call':
      return {
        id,
        kind: 'voice_call',
        companionId: validId(params.get('companionId') ?? params.get('buddyId')),
        botId: validId(params.get('botId')),
        companionName: trimString(params.get('companionName'), MAX_PARAM_LENGTH),
      };
    case 'new-task':
      return { id, kind: 'new_task', deviceId, deviceName, initialText };
    case 'open':
      return {
        id,
        kind: 'open_destination',
        destination: parseDestination(params.get('destination')),
        deviceId,
        deviceName,
      };
    default:
      return null;
  }
}

export function isShortcutDeepLinkPath(rawPath: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') return false;
  const schemeMatch = /^([a-zA-Z][\w+.-]*):\/\//.exec(rawPath);
  if (schemeMatch && !supportedShortcutSchemes().has(schemeMatch[1]!.toLowerCase())) {
    return false;
  }
  const noScheme = rawPath.replace(/^[a-zA-Z][\w+.-]*:\/\//, '/');
  const pathname = (noScheme.split('?')[0] ?? '').split('#')[0] ?? '';
  return pathname === '/shortcut' || pathname.startsWith('/shortcut/');
}

function emitActionChange(): void {
  for (const listener of actionListeners) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function enqueueShortcutForegroundAction(action: ShortcutForegroundAction): boolean {
  if (!rememberActionId(action.id)) return false;
  // Keep the most recent foreground shortcut intent if multiple arrive before mount.
  pendingActions.splice(0, pendingActions.length, action);
  emitActionChange();
  return true;
}

/**
 * Intercepts `<scheme>://shortcut/...` in `app/+native-intent.ts`.
 * Returns true for any `/shortcut` path (even malformed ones) so expo-router never lands on 404.
 */
export function receiveShortcutDeepLink(rawPath: string): boolean {
  if (!isShortcutDeepLinkPath(rawPath)) return false;
  const parsed = parseShortcutDeepLink(rawPath);
  if (parsed) {
    enqueueShortcutForegroundAction(parsed);
  }
  return true;
}

export function consumePendingShortcutAction(): ShortcutForegroundAction | null {
  return pendingActions.shift() ?? null;
}

export function peekPendingShortcutAction(): ShortcutForegroundAction | null {
  return pendingActions[0] ?? null;
}

export function subscribePendingShortcutAction(listener: () => void): () => void {
  actionListeners.add(listener);
  return () => {
    actionListeners.delete(listener);
  };
}

// MARK: - One-Shot Auto-Voice Arming for `sessions/new`

function emitAutoVoiceChange(): void {
  for (const listener of autoVoiceListeners) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function armShortcutAutoVoice(
  opts: { id?: string; deviceId?: string; now?: number } = {},
): ShortcutAutoVoiceRequest {
  const now = opts.now ?? Date.now();
  const next: ShortcutAutoVoiceRequest = {
    id: opts.id ?? `voice:${now}:${Math.random().toString(36).slice(2, 8)}`,
    ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
    expiresAtMs: now + AUTO_VOICE_TTL_MS,
  };
  pendingAutoVoice = next;
  autoVoiceAttempted = false;
  emitAutoVoiceChange();
  return next;
}

export function peekShortcutAutoVoice(now = Date.now()): ShortcutAutoVoiceRequest | null {
  if (!pendingAutoVoice) return null;
  if (pendingAutoVoice.expiresAtMs <= now) {
    pendingAutoVoice = null;
    return null;
  }
  return pendingAutoVoice;
}

export function claimShortcutAutoVoice(expected: ShortcutAutoVoiceRequest, routeId: string | null | undefined): boolean {
  if (routeId !== expected.id || autoVoiceAttempted || peekShortcutAutoVoice() !== expected) return false;
  autoVoiceAttempted = true;
  return true;
}

export function consumeShortcutAutoVoice(
  now = Date.now(), expected?: ShortcutAutoVoiceRequest,
): ShortcutAutoVoiceRequest | null {
  if (expected && pendingAutoVoice !== expected) return null;
  const current = peekShortcutAutoVoice(now);
  if (!current) return null;
  pendingAutoVoice = null;
  emitAutoVoiceChange();
  return current;
}

export function clearShortcutAutoVoice(): void {
  if (!pendingAutoVoice) return;
  pendingAutoVoice = null;
  emitAutoVoiceChange();
}

export function subscribeShortcutAutoVoice(listener: () => void): () => void {
  autoVoiceListeners.add(listener);
  return () => {
    autoVoiceListeners.delete(listener);
  };
}

/** Test-only reset for deterministic Vitest runs. */
export function resetShortcutIntentStateForTests(): void {
  seenActionIds.clear();
  pendingActions.length = 0;
  pendingAutoVoice = null;
  autoVoiceAttempted = false;
}
