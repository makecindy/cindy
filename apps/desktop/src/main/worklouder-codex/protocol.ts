import type { AgentIslandSessionActivity } from '../../shared/agentIsland.js';
import {
  WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
  WORKLOUDER_CREATOR_LIT_TASK_KEY_COUNT,
  buildCreatorMicro2AgentKeymap,
  type WorkLouderCodexConnectionReason,
  type WorkLouderCodexDeviceState,
} from '../../shared/workLouderCodex.js';

export {
  WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
  WORKLOUDER_CREATOR_LIT_TASK_KEY_COUNT,
} from '../../shared/workLouderCodex.js';

export const enum WorkLouderLightingEffect {
  Off = 0,
  Solid = 1,
  Snake = 2,
  Rainbow = 3,
  Breath = 4,
  Gradient = 5,
  ShallowBreath = 6,
}

export type WorkLouderCodexSessionActivity = Pick<
  AgentIslandSessionActivity,
  'sessionId' | 'phase' | 'attention' | 'compactDetail'
>;

export interface WorkLouderLightingSide {
  effect: WorkLouderLightingEffect;
  brightness: number;
  speed: number;
  magic: number;
  color: number;
}

export interface WorkLouderThreadLighting {
  id: number;
  color: number;
  brightness: number;
  effect: WorkLouderLightingEffect;
  speed: number;
  syncKeysLighting: boolean;
  syncAmbientLighting: boolean;
}

export interface WorkLouderCodexLightingFrame {
  ambient: WorkLouderLightingSide;
  keys: WorkLouderLightingSide;
  threads: WorkLouderThreadLighting[];
}

export type WorkLouderCodexHostRequest =
  | { kind: 'init'; sdkEntry: string; keymapBackupDir?: string; creatorKeymap?: string[][] }
  | { kind: 'listen' }
  | { kind: 'apply'; frame: WorkLouderCodexLightingFrame }
  | { kind: 'probe' }
  | { kind: 'discover' }
  | { kind: 'rebind-creator-keymap'; keymap: string[][] }
  | { kind: 'stop' };

export type WorkLouderCodexHostMessage =
  | {
      kind: 'state';
      status: 'connected' | 'not-detected' | 'error';
      reason?: Exclude<WorkLouderCodexConnectionReason, 'sdk-unavailable'>;
    }
  | { kind: 'agent-key'; slot: number }
  | { kind: 'device'; device: WorkLouderCodexDeviceState }
  | {
      kind: 'presence';
      present: boolean;
      deviceType?: 'codex-micro' | 'creator-micro-2';
      isUsbConnection?: boolean;
    }
  | { kind: 'hid'; event: WorkLouderCodexHidEvent }
  | { kind: 'joystick'; event: WorkLouderCodexJoystickEvent }
  | { kind: 'activity' }
  | { kind: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; message: string }
  | { kind: 'stopped' };

export interface WorkLouderCodexHidEvent {
  key: string;
  act: 0 | 1 | 2;
}

export interface WorkLouderCodexJoystickEvent {
  angle: number;
  distance: number;
}

export function workLouderFirmwareIdlesHidRead(
  deviceType: 'codex-micro' | 'creator-micro-2' | null | undefined,
): boolean {
  return deviceType === 'creator-micro-2';
}

export function isWorkLouderHidContention(detail: string): boolean {
  return /0xE00002C5|device has been closed/i.test(detail);
}

export function isWorkLouderHidPermissionError(detail: string): boolean {
  return /0xE00002E2|0xE00002C1|\(iokit\/common\) (?:not permitted|not privileged)/i.test(
    detail,
  );
}

export function isWorkLouderIdleFirmwareError(
  detail: string,
  deviceType: 'codex-micro' | 'creator-micro-2' | null | undefined,
): boolean {
  if (!workLouderFirmwareIdlesHidRead(deviceType)) return false;
  return /hid_read_timeout|device disconnected|could not read/i.test(detail);
}

export function shouldRequestWorkLouderLivenessProbe(
  detail: string,
  deviceType: 'codex-micro' | 'creator-micro-2' | null | undefined,
): boolean {
  if (isWorkLouderHidContention(detail) || isWorkLouderHidPermissionError(detail)) return false;
  if (isWorkLouderIdleFirmwareError(detail, deviceType)) return false;
  return true;
}

export function isWorkLouderSdkTransportDeath(
  detail: string,
  deviceType: 'codex-micro' | 'creator-micro-2' | null | undefined,
): boolean {
  if (isWorkLouderHidContention(detail) || isWorkLouderHidPermissionError(detail)) return false;
  if (isWorkLouderIdleFirmwareError(detail, deviceType)) return false;
  if (/hid_read_timeout/i.test(detail)) {
    return Boolean(deviceType) && !workLouderFirmwareIdlesHidRead(deviceType);
  }
  return /cannot send, no device connected|device disconnected|hid_unavailable|error sending message|could not write|hid device disconnected/i.test(
    detail,
  );
}

const COLORS = {
  running: 0x4c6fff,
  'needs-interaction': 0xffa000,
  completed: 0x35c759,
  error: 0xff453a,
  brand: 0xd0060c,
} as const;

const OFF_SIDE: WorkLouderLightingSide = {
  effect: WorkLouderLightingEffect.Off,
  brightness: 0,
  speed: 0,
  magic: 0,
  color: 0,
};

const PHASE_PRIORITY: Readonly<Record<WorkLouderCodexSessionActivity['phase'], number>> = {
  'needs-interaction': 4,
  error: 3,
  running: 2,
  completed: 1,
};

export function createWorkLouderCodexLightingFrame(
  activity: readonly WorkLouderCodexSessionActivity[],
  slotSessionIds?: readonly string[],
  threadCount: number = WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
): WorkLouderCodexLightingFrame {
  const slots = projectWorkLouderCodexSlotActivity(activity, slotSessionIds, threadCount);
  const aggregate = slots.reduce<WorkLouderCodexSessionActivity['phase'] | null>((current, item) => {
    if (!item) return current;
    return current === null || PHASE_PRIORITY[item.phase] > PHASE_PRIORITY[current]
      ? item.phase
      : current;
  }, null);

  return {
    ambient: aggregate ? ambientForPhase(aggregate) : { ...OFF_SIDE },
    keys: aggregate ? keysForPhase(aggregate) : { ...OFF_SIDE },
    threads: Array.from({ length: threadCount }, (_, id) => threadForActivity(id, slots[id])),
  };
}

export function muteWorkLouderCodexKeyZone(
  frame: WorkLouderCodexLightingFrame,
): WorkLouderCodexLightingFrame {
  return { ...frame, keys: { ...OFF_SIDE } };
}

export function selectWorkLouderCodexSlotActivity(
  activity: readonly WorkLouderCodexSessionActivity[],
): WorkLouderCodexSessionActivity[] {
  return activity.filter(isLightingVisibleActivity).slice(0, WORKLOUDER_CODEX_AGENT_SLOT_COUNT);
}

export function projectWorkLouderCodexSlotActivity(
  activity: readonly WorkLouderCodexSessionActivity[],
  slotSessionIds?: readonly string[],
  threadCount: number = WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
): Array<WorkLouderCodexSessionActivity | undefined> {
  if (slotSessionIds === undefined) {
    return selectWorkLouderCodexSlotActivity(activity).slice(0, threadCount);
  }
  const visibleBySessionId = new Map(
    activity.filter(isLightingVisibleActivity).map((item) => [item.sessionId, item] as const),
  );
  return Array.from({ length: threadCount }, (_, slot) => {
    const sessionId = slotSessionIds[slot];
    return sessionId ? visibleBySessionId.get(sessionId) : undefined;
  });
}

export function parseWorkLouderCodexAgentKeyPress(value: unknown): number | null {
  const event = parseWorkLouderCodexHidEvent(value);
  if (!event || event.act !== 1) return null;
  const match = /^AG(0[0-9]|1[0-2])$/.exec(event.key);
  return match ? Number(match[1]) : null;
}

export function parseWorkLouderCodexHidEvent(value: unknown): WorkLouderCodexHidEvent | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as { key?: unknown; k?: unknown; act?: unknown };
  const key = typeof event.key === 'string' ? event.key : event.k;
  if (typeof key !== 'string' || key.length === 0 || key.length > 32) {
    return null;
  }
  if (
    !/^AG(0[0-9]|1[0-2])$/.test(key) &&
    !/^ACT(?:0[6-9]|1[0-2])$/.test(key) &&
    !/^ENC[A-Z0-9_]*$/.test(key)
  ) {
    return null;
  }
  const act = parseWorkLouderCodexHidAct(event.act);
  return act === null ? null : { key, act };
}

export function rewriteBareWorkLouderNotifyJson(data: string): string | null {
  const jsonStart = data.indexOf('{');
  if (jsonStart < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.slice(jsonStart));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.id != null || record.i != null || record.method != null || record.m != null) {
    return null;
  }
  const hidKey = record.k ?? record.key;
  if (typeof hidKey === 'string' && hidKey.length > 0 && hidKey.length <= 32) {
    return JSON.stringify({
      method: 'v.oai.hid',
      params: { k: hidKey, act: record.act, ag: record.ag ?? record.agent },
    });
  }
  const angle = record.a ?? record.angle;
  const distance = record.d ?? record.distance;
  if (
    typeof angle === 'number' &&
    Number.isFinite(angle) &&
    typeof distance === 'number' &&
    Number.isFinite(distance)
  ) {
    return JSON.stringify({
      method: 'v.oai.rad',
      params: { a: angle, d: distance },
    });
  }
  return null;
}

export function isFailedWorkLouderRpcEnvelope(result: unknown): boolean {
  return Boolean(
    result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      (result as { ok?: unknown }).ok === false,
  );
}

export function workLouderRpcFailureMessage(result: unknown): string {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return 'Work Louder RPC failed';
  }
  const error = (result as { error?: unknown }).error;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return 'Work Louder RPC failed';
}

export function readWorkLouderDeviceStatusOrThrow(result: unknown): {
  firmwareVersion?: string;
  batteryPercentage?: number;
  isCharging?: boolean;
  layerIndex?: number;
  profileIndex?: number;
} {
  if (isFailedWorkLouderRpcEnvelope(result)) {
    throw new Error(workLouderRpcFailureMessage(result));
  }
  return unwrapWorkLouderDeviceStatus(result);
}

export function unwrapWorkLouderDeviceStatus(result: unknown): {
  firmwareVersion?: string;
  batteryPercentage?: number;
  isCharging?: boolean;
  layerIndex?: number;
  profileIndex?: number;
} {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {};
  const record = result as Record<string, unknown>;
  if (record.ok === false) return {};
  const source =
    record.ok === true && record.value && typeof record.value === 'object' && !Array.isArray(record.value)
      ? (record.value as Record<string, unknown>)
      : record;
  const firmwareVersion =
    typeof source.firmwareVersion === 'string'
      ? source.firmwareVersion
      : typeof source.version === 'string'
        ? source.version
        : undefined;
  const batteryPercentage =
    typeof source.batteryPercentage === 'number'
      ? source.batteryPercentage
      : typeof source.battery === 'number'
        ? source.battery
        : undefined;
  const isCharging =
    typeof source.isCharging === 'boolean'
      ? source.isCharging
      : typeof source.is_charging === 'boolean'
        ? source.is_charging
        : undefined;
  const layerIndex = readFiniteNumber(
    source.layer_index ?? source.layerIndex ?? source.selectedLayerIndex,
  );
  const profileIndex = readFiniteNumber(
    source.profile_index ?? source.profileIndex ?? source.selectedProfileIndex,
  );
  return {
    ...(firmwareVersion !== undefined ? { firmwareVersion } : {}),
    ...(batteryPercentage !== undefined ? { batteryPercentage } : {}),
    ...(isCharging !== undefined ? { isCharging } : {}),
    ...(layerIndex !== undefined ? { layerIndex } : {}),
    ...(profileIndex !== undefined ? { profileIndex } : {}),
  };
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export const WORKLOUDER_DEVICE_KEYMAP_FILE = 'keymap.json';
export const WORKLOUDER_AGENT_KEY_MARKER = 'KV_OAI_AG00';
export const CREATOR_MICRO_2_KEYMAP_RELOAD_MS = 2_500;
export const CREATOR_MICRO_2_KEYMAP_BACKUP_FILE = 'keymap-backup.json';

export const CREATOR_MICRO_2_AGENT_KEYMAP: readonly (readonly string[])[] =
  buildCreatorMicro2AgentKeymap();

export const CREATOR_MICRO_2_AGENT_ENCODERS: readonly (readonly string[])[] = [
  ['KV_OAI_ENC_CC', 'KV_OAI_ENC_CW', 'KV_OAI_ENC_CLK'],
];

export interface WorkLouderKeymapLayer {
  id?: number;
  name?: string;
  layout?: {
    encoders?: unknown;
    buttons?: unknown;
    keymap?: unknown;
    joystick?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface WorkLouderKeymapDocument {
  profiles: Array<{ layers: WorkLouderKeymapLayer[]; [key: string]: unknown }>;
  [key: string]: unknown;
}

function unwrapWorkLouderRpcValue(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (record.ok === false) return null;
  if (record.ok === true && 'value' in record) return record.value;
  return result;
}

export function unwrapWorkLouderKeymapText(result: unknown): string | null {
  const payload = unwrapWorkLouderRpcValue(result);
  if (typeof payload === 'string') {
    return payload.trim().length > 0 ? payload : null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.data === 'string' && record.data.trim().length > 0) return record.data;
  if (Array.isArray(record.profiles)) return JSON.stringify(payload);
  return null;
}

export function parseWorkLouderKeymapDocument(text: string): WorkLouderKeymapDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const profiles = (parsed as { profiles?: unknown }).profiles;
  if (!Array.isArray(profiles) || profiles.length === 0) return null;
  const layers = (profiles[0] as { layers?: unknown } | undefined)?.layers;
  if (!Array.isArray(layers) || layers.length === 0) return null;
  return parsed as WorkLouderKeymapDocument;
}

export function workLouderLayerHasAgentKeys(layer: WorkLouderKeymapLayer | undefined): boolean {
  return Boolean(layer && JSON.stringify(layer).includes(WORKLOUDER_AGENT_KEY_MARKER));
}

export function isCindyExclusiveAgentLayer(layer: WorkLouderKeymapLayer | undefined): boolean {
  const keymap = layer?.layout?.keymap;
  if (!Array.isArray(keymap)) return false;
  const codes = keymap.flat().filter((code): code is string => typeof code === 'string');
  return (
    codes.length >= 8 &&
    codes.every((code) => code.startsWith('KV_OAI_')) &&
    codes.some((code) => code.includes('AG00'))
  );
}

export function isWorkLouderUnsupportedRpc(code: unknown, message: unknown): boolean {
  if (code === -32601) return true;
  const pattern =
    /not[_ -]?supported|unsupported|not[_ -]?implemented|method[_ -]?not[_ -]?found|unknown[_ -]?method|enosys/i;
  return (
    (typeof code === 'string' && pattern.test(code)) ||
    (typeof message === 'string' && pattern.test(message))
  );
}

export function shouldSaveCreatorKeymapSession(
  liveLayerIsCindy: boolean,
  sessionExists: boolean,
): boolean {
  return !liveLayerIsCindy || !sessionExists;
}

export function isCindyExclusiveAgentKeymap(
  text: string,
  profileIndex = 0,
  layerIndex = 0,
): boolean {
  const document = parseWorkLouderKeymapDocument(text);
  if (!document) return false;
  return isCindyExclusiveAgentLayer(document.profiles[profileIndex]?.layers?.[layerIndex]);
}

export function resolveWorkLouderActiveLayerIndex(
  layerIndex: number | undefined,
  layerCount: number,
): number {
  if (layerCount <= 0) return 0;
  const oneBased =
    typeof layerIndex === 'number' && Number.isInteger(layerIndex) && layerIndex >= 1
      ? layerIndex
      : 1;
  return Math.min(layerCount - 1, oneBased - 1);
}

export function resolveWorkLouderActiveProfileIndex(
  profileIndex: number | undefined,
  profileCount: number,
): number {
  if (profileCount <= 0) return 0;
  const zeroBased =
    typeof profileIndex === 'number' && Number.isInteger(profileIndex) && profileIndex >= 0
      ? profileIndex
      : 0;
  return Math.min(profileCount - 1, zeroBased);
}

export function applyCreatorMicro2AgentLayer(
  document: WorkLouderKeymapDocument,
  layerIndex: number,
  keymap: readonly (readonly string[])[] = CREATOR_MICRO_2_AGENT_KEYMAP,
  profileIndex = 0,
): { document: WorkLouderKeymapDocument; changed: boolean; alreadyBound: boolean } {
  const layers = document.profiles[profileIndex]?.layers;
  if (!layers || layerIndex < 0 || layerIndex >= layers.length) {
    return { document, changed: false, alreadyBound: false };
  }
  const original = layers[layerIndex] ?? {};
  const desiredKeymap = keymap.map((row) => [...row]);
  const desiredEncoders = CREATOR_MICRO_2_AGENT_ENCODERS.map((row) => [...row]);
  if (
    JSON.stringify(original.layout?.keymap) === JSON.stringify(desiredKeymap) &&
    JSON.stringify(original.layout?.encoders) === JSON.stringify(desiredEncoders)
  ) {
    return { document, changed: false, alreadyBound: true };
  }
  const nextLayer: WorkLouderKeymapLayer = {
    ...original,
    id: typeof original.id === 'number' ? original.id : layerIndex,
    layout: {
      ...(original.layout ?? {}),
      encoders: desiredEncoders,
      buttons: [],
      keymap: desiredKeymap,
      joystick: { type: 'VENDOR', sectors: [] },
    },
  };
  const nextLayers = layers.slice();
  nextLayers[layerIndex] = nextLayer;
  const nextProfiles = document.profiles.slice();
  nextProfiles[profileIndex] = { ...document.profiles[profileIndex], layers: nextLayers };
  return {
    document: { ...document, profiles: nextProfiles },
    changed: true,
    alreadyBound: false,
  };
}

const CREATOR_KEYMAP_BACKUP_ID_MAX = 64;

export function creatorMicro2KeymapBackupFileName(deviceId?: string | null): string {
  const sanitized = sanitizeCreatorKeymapBackupId(deviceId);
  return sanitized
    ? `keymap-backup-${sanitized}.json`
    : CREATOR_MICRO_2_KEYMAP_BACKUP_FILE;
}

export function creatorMicro2KeymapSessionFileName(deviceId?: string | null): string {
  const sanitized = sanitizeCreatorKeymapBackupId(deviceId);
  return sanitized ? `keymap-session-${sanitized}.json` : 'keymap-session.json';
}

function sanitizeCreatorKeymapBackupId(deviceId: string | null | undefined): string {
  if (typeof deviceId !== 'string') return '';
  const trimmed = deviceId.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return trimmed.slice(0, CREATOR_KEYMAP_BACKUP_ID_MAX);
}

function parseWorkLouderCodexHidAct(value: unknown): 0 | 1 | 2 | null {
  if (value === undefined || value === null) return 1;
  if (value === 0 || value === 1 || value === 2) return value;
  if (value === '0' || value === '1' || value === '2') return Number(value) as 0 | 1 | 2;
  return null;
}

export function parseWorkLouderCodexJoystickEvent(
  value: unknown,
): WorkLouderCodexJoystickEvent | null {
  if (!value || typeof value !== 'object') return null;
  const event = value as { angle?: unknown; distance?: unknown };
  if (
    typeof event.angle !== 'number' ||
    !Number.isFinite(event.angle) ||
    event.angle < 0 ||
    event.angle > 1 ||
    typeof event.distance !== 'number' ||
    !Number.isFinite(event.distance) ||
    event.distance < 0 ||
    event.distance > 1
  ) {
    return null;
  }
  return { angle: event.angle, distance: event.distance };
}

export function isWorkLouderCodexLightingFrameOff(frame: WorkLouderCodexLightingFrame): boolean {
  return (
    frame.ambient.brightness === 0 &&
    frame.keys.brightness === 0 &&
    frame.threads.every((thread) => thread.brightness === 0)
  );
}

export function applyWorkLouderCodexLightingBrightness(
  frame: WorkLouderCodexLightingFrame,
  brightnessPercent: number,
): WorkLouderCodexLightingFrame {
  const factor = Math.max(0, Math.min(100, brightnessPercent)) / 100;
  return {
    ambient: { ...frame.ambient, brightness: frame.ambient.brightness * factor },
    keys: { ...frame.keys, brightness: frame.keys.brightness * factor },
    threads: frame.threads.map((thread) => ({
      ...thread,
      brightness: thread.brightness * factor,
    })),
  };
}

export function createWorkLouderCodexOffFrame(
  threadCount: number = WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
): WorkLouderCodexLightingFrame {
  return {
    ambient: { ...OFF_SIDE },
    keys: { ...OFF_SIDE },
    threads: Array.from({ length: threadCount }, (_, id) => ({
      id,
      color: 0,
      brightness: 0,
      effect: WorkLouderLightingEffect.Off,
      speed: 0,
      syncKeysLighting: false,
      syncAmbientLighting: false,
    })),
  };
}

export function createWorkLouderCodexWindowRevealFrame(
  threadCount: number = WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
): WorkLouderCodexLightingFrame {
  return {
    ambient: side(WorkLouderLightingEffect.Snake, 0.78, 0.55, COLORS.brand),
    keys: side(WorkLouderLightingEffect.Breath, 0.34, 0.55, COLORS.brand),
    threads: Array.from({ length: threadCount }, (_, id) => ({
      id,
      color: COLORS.brand,
      brightness: 0.72,
      effect: WorkLouderLightingEffect.Breath,
      speed: 0.55,
      syncKeysLighting: false,
      syncAmbientLighting: false,
    })),
  };
}

export function isWorkLouderCodexHostMessage(value: unknown): value is WorkLouderCodexHostMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as { kind?: unknown; status?: unknown; level?: unknown; message?: unknown };
  if (message.kind === 'stopped') return true;
  if (message.kind === 'activity') return true;
  if (message.kind === 'agent-key') {
    const slot = (message as { slot?: unknown }).slot;
    return (
      typeof slot === 'number' &&
      Number.isInteger(slot) &&
      slot >= 0 &&
      slot < WORKLOUDER_CREATOR_LIT_TASK_KEY_COUNT
    );
  }
  if (message.kind === 'hid')
    return parseWorkLouderCodexHidEvent((message as { event?: unknown }).event) !== null;
  if (message.kind === 'joystick') {
    return parseWorkLouderCodexJoystickEvent((message as { event?: unknown }).event) !== null;
  }
  if (message.kind === 'device')
    return isWorkLouderCodexDeviceState((message as { device?: unknown }).device);
  if (message.kind === 'presence') {
    const present = (message as { present?: unknown }).present;
    const deviceType = (message as { deviceType?: unknown }).deviceType;
    const isUsbConnection = (message as { isUsbConnection?: unknown }).isUsbConnection;
    return (
      typeof present === 'boolean' &&
      (deviceType === undefined ||
        deviceType === 'codex-micro' ||
        deviceType === 'creator-micro-2') &&
      (isUsbConnection === undefined || typeof isUsbConnection === 'boolean')
    );
  }
  if (message.kind === 'state') {
    const validStatus =
      message.status === 'connected' ||
      message.status === 'not-detected' ||
      message.status === 'error';
    const reason = (message as { reason?: unknown }).reason;
    return (
      validStatus &&
      (reason === undefined ||
        reason === null ||
        reason === 'connection-timeout' ||
        reason === 'connection-failed' ||
        reason === 'permission-required' ||
        reason === 'device-in-use')
    );
  }
  if (message.kind === 'log') {
    return (
      (message.level === 'debug' ||
        message.level === 'info' ||
        message.level === 'warn' ||
        message.level === 'error') &&
      typeof message.message === 'string'
    );
  }
  return false;
}

function isWorkLouderCodexDeviceState(value: unknown): value is WorkLouderCodexDeviceState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const device = value as WorkLouderCodexDeviceState;
  return (
    (device.deviceType === null ||
      device.deviceType === 'codex-micro' ||
      device.deviceType === 'creator-micro-2') &&
    (device.isUsbConnection === null || typeof device.isUsbConnection === 'boolean') &&
    (device.firmwareVersion === null || typeof device.firmwareVersion === 'string') &&
    (device.batteryPercentage === null ||
      (typeof device.batteryPercentage === 'number' &&
        Number.isFinite(device.batteryPercentage) &&
        device.batteryPercentage >= 0 &&
        device.batteryPercentage <= 100)) &&
    (device.isCharging === null || typeof device.isCharging === 'boolean') &&
    (device.inputMonitoringPermission === 'granted' ||
      device.inputMonitoringPermission === 'denied' ||
      device.inputMonitoringPermission === 'unknown' ||
      device.inputMonitoringPermission === 'not-required') &&
    (device.factoryKeymap === undefined || typeof device.factoryKeymap === 'boolean')
  );
}

function isLightingVisibleActivity(activity: WorkLouderCodexSessionActivity): boolean {
  return (
    activity.phase === 'running' ||
    activity.phase === 'needs-interaction' ||
    activity.attention === true
  );
}

function ambientForPhase(phase: WorkLouderCodexSessionActivity['phase']): WorkLouderLightingSide {
  switch (phase) {
    case 'running':
      return side(WorkLouderLightingEffect.Snake, 0.7, 0.4, COLORS.running);
    case 'needs-interaction':
      return side(WorkLouderLightingEffect.Breath, 0.95, 0.35, COLORS['needs-interaction']);
    case 'completed':
      return side(WorkLouderLightingEffect.Solid, 0.7, 0, COLORS.completed);
    case 'error':
      return side(WorkLouderLightingEffect.Breath, 1, 0.45, COLORS.error);
  }
}

function keysForPhase(phase: WorkLouderCodexSessionActivity['phase']): WorkLouderLightingSide {
  const effect =
    phase === 'error' ? WorkLouderLightingEffect.Breath : WorkLouderLightingEffect.Solid;
  const brightness = phase === 'needs-interaction' || phase === 'error' ? 0.28 : 0.16;
  return side(effect, brightness, phase === 'error' ? 0.45 : 0, COLORS[phase]);
}

function threadForActivity(
  id: number,
  activity: WorkLouderCodexSessionActivity | undefined,
): WorkLouderThreadLighting {
  if (!activity) {
    return {
      id,
      color: 0,
      brightness: 0,
      effect: WorkLouderLightingEffect.Off,
      speed: 0,
      syncKeysLighting: false,
      syncAmbientLighting: false,
    };
  }
  const animated =
    activity.phase === 'running' ||
    activity.phase === 'needs-interaction' ||
    activity.phase === 'error';
  return {
    id,
    color: COLORS[activity.phase],
    brightness: 0.8,
    effect: animated ? WorkLouderLightingEffect.Breath : WorkLouderLightingEffect.Solid,
    speed: animated ? 0.35 : 0,
    syncKeysLighting: false,
    syncAmbientLighting: false,
  };
}

function side(
  effect: WorkLouderLightingEffect,
  brightness: number,
  speed: number,
  color: number,
): WorkLouderLightingSide {
  return { effect, brightness, speed, magic: 0, color };
}
