import { BRAND_NAME } from '@cindy/maker-shared/branding';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import type { BotAvatarHue } from './botAvatarHue.js';
import { isSupportedBotAvatarValue } from './botAvatarValue.js';
import { sliceByCodePoints } from './codePointSlice.js';

export type AgentIslandSessionPhase = 'running' | 'needs-interaction' | 'completed' | 'error';

export type AgentIslandInteractionKind =
  | 'permission'
  | 'ask_user_question'
  | 'plan_review'
  | 'plugin_setup'
  | 'issue_confirm'
  | 'input_handoff';
export type AgentIslandActivityLineKind = 'user' | 'assistant' | 'status' | 'tool';

export interface AgentIslandActivityLine {
  id: string;
  kind: AgentIslandActivityLineKind;
  text: string;
}

export interface AgentIslandCompanionSnapshot {
  name: string;
  groupName?: string;
  hue: BotAvatarHue;
  imageJpeg?: string;
  glyph: string;
  glyphIsInitial: boolean;
}

export type AgentIslandSessionVendorIcon = 'antigravity';

export interface AgentIslandSessionSnapshot {
  groupChat?: { avatars: AgentIslandCompanionSnapshot[]; mentionLabel?: string };
  completionToken?: string;
  completionNotification?: 'silent';
  turnInboxPolicy?: 'silent' | 'notify';
  sessionId: string;
  title: string;
  companion?: AgentIslandCompanionSnapshot;
  projectName: string | null;
  detail: string;
  compactDetail: string;
  workingPhase?: SessionActivitySnapshot['workingPhase'];
  messagePreview: AgentIslandActivityLine | null;
  phase: AgentIslandSessionPhase;
  agentKind: 'claude-code' | 'codex' | string;
  vendorIcon?: AgentIslandSessionVendorIcon;
  interactionKind?: AgentIslandInteractionKind;
  permissionAction: AgentIslandPermissionActionSnapshot | null;
  attention: boolean;
  activityLines: AgentIslandActivityLine[];
  startedAt: number;
  lastActivityAt: number;
  errorOccurredAt?: number;
}

export interface AgentIslandPermissionActionSnapshot {
  requestId: string;
  canAllowForSession: boolean;
  sessionScope?: string;
}

export interface AgentIslandSessionActivity
  extends Omit<SessionActivitySnapshot, 'phase' | 'interactionKind'> {
  isTurnRunning?: boolean;
  completionToken?: string;
  completionNotification?: 'silent';
  turnInboxPolicy?: 'silent' | 'notify';
  errorOccurredAtMs?: number;
  phase: AgentIslandSessionPhase;
  interactionKind?: AgentIslandInteractionKind;
  compactDetail: string;
  summaryFormat?: 'plain-text';
}

export type AgentIslandDisplayMode = 'compact' | 'expanded';
export type AgentIslandNotchStatus = 'closed' | 'peek' | 'expanded';
export type AgentIslandDisplayPolicy = 'closed' | 'peek' | 'blocking' | 'transient' | 'manualExpanded';
export type AgentIslandDisplaySurface = 'collapsed' | 'sessionList' | 'interactionCard' | 'completionCard';
export type AgentIslandLayoutMode = 'compact' | 'normal';
export type AgentIslandPillStatus = 'idle' | AgentIslandSessionPhase;
export type AgentIslandMascotSkin =
  | 'cindy'
  | 'blackcat'
  | 'pululu'
  | 'tarara'
  | 'boli'
  | 'whitesnow'
  | 'annie'
  | 'chaku'
  | 'muffin'
  | 'erika';
export type AgentIslandSoundEvent = 'start' | 'attention' | 'complete' | 'error' | 'select';
export type AgentIslandDisplayTarget =
  | { mode: 'all' }
  | {
      mode: 'display';
      displayId: number;
      displayName?: string;
      displayIndex?: number;
      displayInternal?: boolean;
      displayBounds?: {
        x: number;
        y: number;
        width: number;
        height: number;
      };
    };
export type AgentIslandSoundId =
  | 'none'
  | 'startup-chime'
  | 'ring-chime'
  | 'item-found'
  | 'gem-collect'
  | 'item-fanfare'
  | 'victory-fanfare'
  | 'error-buzz'
  | 'secret-chime';

export type AgentIslandSoundChoice =
  | { type: 'builtin'; id: AgentIslandSoundId }
  | { type: 'custom'; path: string; name: string };

export const DEFAULT_AGENT_ISLAND_SOUND_VOLUME = 0.58;

export interface AgentIslandSoundSettings {
  enabled: boolean;
  volume: number;
  sounds: Record<AgentIslandSoundEvent, AgentIslandSoundChoice>;
}

export interface AgentIslandDisplayOption {
  id: number;
  index: number;
  name: string;
  isPrimary: boolean;
  internal: boolean;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export const AGENT_ISLAND_MASCOT_SKINS: readonly AgentIslandMascotSkin[] = [
  'cindy',
  'blackcat',
  'pululu',
  'tarara',
  'boli',
  'whitesnow',
  'annie',
  'chaku',
  'muffin',
  'erika',
] as const;

export const AGENT_ISLAND_SOUND_EVENTS: readonly AgentIslandSoundEvent[] = [
  'start',
  'attention',
  'complete',
  'error',
  'select',
] as const;

export const AGENT_ISLAND_SOUND_OPTIONS: readonly AgentIslandSoundId[] = [
  'none',
  'startup-chime',
  'ring-chime',
  'item-found',
  'gem-collect',
  'item-fanfare',
  'victory-fanfare',
  'error-buzz',
  'secret-chime',
] as const;

const LEGACY_AGENT_ISLAND_SOUND_ID_ALIASES: Readonly<Record<string, AgentIslandSoundId>> = {
  'gameboy-startup': 'startup-chime',
  'sonic-ring': 'ring-chime',
  'pokemon-item-found': 'item-found',
  'zelda-rupee': 'gem-collect',
  'zelda-item-get': 'item-fanfare',
  'ff-victory': 'victory-fanfare',
  'mario-incorrect': 'error-buzz',
  'zelda-secret': 'secret-chime',
};

function resolveAgentIslandSoundId(value: unknown): AgentIslandSoundId | null {
  if (typeof value !== 'string') return null;
  if (isAgentIslandSoundId(value)) return value;
  return LEGACY_AGENT_ISLAND_SOUND_ID_ALIASES[value] ?? null;
}

export const DEFAULT_AGENT_ISLAND_SOUND_SETTINGS: AgentIslandSoundSettings = {
  enabled: true,
  volume: DEFAULT_AGENT_ISLAND_SOUND_VOLUME,
  sounds: {
    start: { type: 'builtin', id: 'startup-chime' },
    attention: { type: 'builtin', id: 'secret-chime' },
    complete: { type: 'builtin', id: 'gem-collect' },
    error: { type: 'builtin', id: 'error-buzz' },
    select: { type: 'builtin', id: 'none' },
  },
};

export const DEFAULT_AGENT_ISLAND_MASCOT_SKIN: AgentIslandMascotSkin = 'cindy';
export const DEFAULT_AGENT_ISLAND_DISPLAY_TARGET: AgentIslandDisplayTarget = { mode: 'all' };
export const AGENT_ISLAND_MIN_DARWIN_MAJOR = 23;

export function isAgentIslandSupportedPlatform(
  platform: string | undefined,
  osRelease: string | null | undefined,
): boolean {
  if (platform !== 'darwin') return false;
  const darwinMajor = parseDarwinMajor(osRelease);
  return darwinMajor !== null && darwinMajor >= AGENT_ISLAND_MIN_DARWIN_MAJOR;
}

function parseDarwinMajor(osRelease: string | null | undefined): number | null {
  if (!osRelease) return null;
  const major = Number.parseInt(osRelease.split('.')[0] ?? '', 10);
  return Number.isFinite(major) ? major : null;
}

export function normalizeAgentIslandSoundVolume(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : DEFAULT_AGENT_ISLAND_SOUND_VOLUME;
}

export function cloneAgentIslandSoundSettings(settings: AgentIslandSoundSettings): AgentIslandSoundSettings {
  return {
    enabled: settings.enabled,
    volume: normalizeAgentIslandSoundVolume(settings.volume),
    sounds: Object.fromEntries(
      AGENT_ISLAND_SOUND_EVENTS.map((event) => [
        event,
        { ...(settings.sounds[event] ?? DEFAULT_AGENT_ISLAND_SOUND_SETTINGS.sounds[event]) },
      ]),
    ) as Record<AgentIslandSoundEvent, AgentIslandSoundChoice>,
  };
}

export function isAgentIslandMascotSkin(value: unknown): value is AgentIslandMascotSkin {
  return typeof value === 'string' && (AGENT_ISLAND_MASCOT_SKINS as readonly string[]).includes(value);
}

export function isAgentIslandSoundId(value: unknown): value is AgentIslandSoundId {
  return typeof value === 'string' && (AGENT_ISLAND_SOUND_OPTIONS as readonly string[]).includes(value);
}

export function isAgentIslandSoundChoice(value: unknown): value is AgentIslandSoundChoice {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.type === 'builtin') {
    return isAgentIslandSoundId(record.id);
  }
  return record.type === 'custom'
    && typeof record.path === 'string'
    && record.path.trim().length > 0;
}

export function normalizeAgentIslandSoundChoice(
  raw: unknown,
  fallback: AgentIslandSoundChoice,
): AgentIslandSoundChoice {
  const bareId = resolveAgentIslandSoundId(raw);
  if (bareId !== null) {
    return { type: 'builtin', id: bareId };
  }
  if (typeof raw !== 'object' || raw === null) return { ...fallback };
  const record = raw as Record<string, unknown>;
  if (record.type === 'builtin') {
    const id = resolveAgentIslandSoundId(record.id);
    if (id !== null) return { type: 'builtin', id };
  }
  if (record.type === 'custom' && typeof record.path === 'string') {
    const path = record.path.trim();
    if (!path) return { ...fallback };
    const name = typeof record.name === 'string' && record.name.trim()
      ? record.name.trim()
      : fileNameFromPath(path);
    return { type: 'custom', path, name };
  }
  return { ...fallback };
}

export function isSilentAgentIslandSoundChoice(choice: AgentIslandSoundChoice): boolean {
  return choice.type === 'builtin' && choice.id === 'none';
}

export function hasAgentIslandNotificationSound(
  settings: AgentIslandSoundSettings,
  kind: 'done' | 'needs-reply' | 'error',
): boolean {
  const event = kind === 'done' ? 'complete' : kind === 'needs-reply' ? 'attention' : 'error';
  return settings.enabled && !isSilentAgentIslandSoundChoice(settings.sounds[event]);
}

export function isAgentIslandSoundEvent(value: unknown): value is AgentIslandSoundEvent {
  return typeof value === 'string' && (AGENT_ISLAND_SOUND_EVENTS as readonly string[]).includes(value);
}

export function cloneAgentIslandDisplayTarget(target: AgentIslandDisplayTarget): AgentIslandDisplayTarget {
  return target.mode === 'display'
    ? {
        mode: 'display',
        displayId: target.displayId,
        ...(typeof target.displayName === 'string' ? { displayName: target.displayName } : {}),
        ...(typeof target.displayIndex === 'number' ? { displayIndex: target.displayIndex } : {}),
        ...(typeof target.displayInternal === 'boolean' ? { displayInternal: target.displayInternal } : {}),
        ...(target.displayBounds ? { displayBounds: { ...target.displayBounds } } : {}),
      }
    : { mode: 'all' };
}

export function normalizeAgentIslandDisplayTarget(raw: unknown): AgentIslandDisplayTarget {
  if (typeof raw !== 'object' || raw === null) return cloneAgentIslandDisplayTarget(DEFAULT_AGENT_ISLAND_DISPLAY_TARGET);
  const record = raw as Record<string, unknown>;
  if (record.mode === 'display' && typeof record.displayId === 'number' && Number.isFinite(record.displayId)) {
    const rawBounds = record.displayBounds;
    const displayBounds = typeof rawBounds === 'object' && rawBounds !== null
      ? rawBounds as Record<string, unknown>
      : null;
    const hasBounds = displayBounds
      && typeof displayBounds.x === 'number'
      && typeof displayBounds.y === 'number'
      && typeof displayBounds.width === 'number'
      && typeof displayBounds.height === 'number';
    return cloneAgentIslandDisplayTarget({
      mode: 'display',
      displayId: record.displayId,
      ...(typeof record.displayName === 'string' && record.displayName.trim()
        ? { displayName: record.displayName.trim() }
        : {}),
      ...(typeof record.displayIndex === 'number' && Number.isFinite(record.displayIndex)
        ? { displayIndex: record.displayIndex }
        : {}),
      ...(typeof record.displayInternal === 'boolean'
        ? { displayInternal: record.displayInternal }
        : {}),
      ...(hasBounds
        ? {
            displayBounds: {
              x: displayBounds.x as number,
              y: displayBounds.y as number,
              width: displayBounds.width as number,
              height: displayBounds.height as number,
            },
          }
        : {}),
    });
  }
  if (record.mode === 'all') {
    return { mode: 'all' };
  }
  return cloneAgentIslandDisplayTarget(DEFAULT_AGENT_ISLAND_DISPLAY_TARGET);
}

export function normalizeAgentIslandSoundSettings(raw: unknown): AgentIslandSoundSettings {
  const fallback = cloneAgentIslandSoundSettings(DEFAULT_AGENT_ISLAND_SOUND_SETTINGS);
  if (typeof raw !== 'object' || raw === null) return fallback;
  const record = raw as Record<string, unknown>;
  const rawSounds = typeof record.sounds === 'object' && record.sounds !== null
    ? record.sounds as Record<string, unknown>
    : {};
  const sounds = { ...fallback.sounds };
  for (const event of AGENT_ISLAND_SOUND_EVENTS) {
    sounds[event] = normalizeAgentIslandSoundChoice(rawSounds[event], fallback.sounds[event]);
  }
  return {
    enabled: typeof record.enabled === 'boolean' ? record.enabled : fallback.enabled,
    volume: normalizeAgentIslandSoundVolume(record.volume),
    sounds,
  };
}

function fileNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts.at(-1) ?? filePath;
}

export interface AgentIslandPillSnapshot {
  priorityId: string | null;
  priorityStatus: AgentIslandPillStatus;
  priorityMicroTitle: string;
  priorityCompactTitle: string;
  sessionCount: number;
  runningSessionCount: number;
  pendingInteractionCount: number;
  unreadCompletedCount: number;
  deferredRevealCount: number;
  attentionCount: number;
}

export function createEmptyAgentIslandPillSnapshot(): AgentIslandPillSnapshot {
  return {
    priorityId: null,
    priorityStatus: 'idle',
    priorityMicroTitle: '',
    priorityCompactTitle: '',
    sessionCount: 0,
    runningSessionCount: 0,
    pendingInteractionCount: 0,
    unreadCompletedCount: 0,
    deferredRevealCount: 0,
    attentionCount: 0,
  };
}

export interface AgentIslandStrings {
  appName: string;
  markRead?: string;
  archive?: string;
  newConversationTitle: string;
  newConversationHint: string;
  muteSound: string;
  enableSound: string;
  settings: string;
  newMessage: string;
  review: string;
  needsInput: string;
  completed: string;
  error: string;
  outputLimit: string;
  input: string;
  done: string;
  running: string;
  networkReconnecting: string;
  updatingTasks: string;
  awaitingPermission: string;
  awaitingQuestion: string;
  awaitingPlan: string;
  permissionPromptTitle: string;
  allowOnce: string;
  alwaysAllowForSession: string;
  deny: string;
}

export const DEFAULT_AGENT_ISLAND_STRINGS: AgentIslandStrings = {
  appName: BRAND_NAME,
  newConversationTitle: 'New Session',
  newConversationHint: 'Start a new session',
  muteSound: 'Mute Agent Notch',
  enableSound: 'Enable Agent Notch sound',
  settings: 'Agent Notch settings',
  newMessage: 'New message',
  review: 'Review',
  needsInput: 'Needs input',
  completed: 'Completed',
  error: 'Error',
  outputLimit: 'The model reached its output limit, so this response may be incomplete. Send the next message to continue.',
  input: 'Input',
  done: 'Done',
  running: 'Running',
  networkReconnecting: 'Connection interrupted — reconnecting ({{attempt}}/{{maxAttempts}})…',
  updatingTasks: 'Updating to-do list',
  awaitingPermission: 'Awaiting permission',
  awaitingQuestion: 'Awaiting your reply',
  awaitingPlan: 'Awaiting plan review',
  permissionPromptTitle: 'Confirm permission',
  allowOnce: 'Allow once',
  alwaysAllowForSession: 'Always allow',
  deny: 'Deny',
};

export const AGENT_ISLAND_MAX_EXPANDED_WIDTH = 440;
export const AGENT_ISLAND_MAX_RESIZABLE_WIDTH = 920;
export const AGENT_ISLAND_MIN_EXPANDED_WIDTH = 360;
export const AGENT_ISLAND_IDLE_EXPANDED_WIDTH = 340;
export const AGENT_ISLAND_COMPACT_IDLE_WIDTH = 210;
export const AGENT_ISLAND_COMPACT_MIN_WIDTH = 80;
export const AGENT_ISLAND_COMPACT_ACTIVE_WIDTH = 298;
export const AGENT_ISLAND_SIMULATED_NOTCH_WIDTH_RATIO = 0.14;
export const AGENT_ISLAND_SIMULATED_NOTCH_MIN_WIDTH = 160;
export const AGENT_ISLAND_SIMULATED_NOTCH_MAX_WIDTH = 240;
export const AGENT_ISLAND_COMPACT_SIMULATED_ACTIVE_EXTRA_WIDTH = 88;
export const AGENT_ISLAND_COMPACT_HARDWARE_IDLE_EXTRA_WIDTH = 64;
export const AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH = 64;
export const AGENT_ISLAND_COMPACT_HARDWARE_HIDDEN_PULL_DISTANCE = 48;
export const AGENT_ISLAND_COMPACT_BADGE_MIN_WIDTH = 22;
export const AGENT_ISLAND_COMPACT_BADGE_PAIR_MIN_WIDTH = 30;
export const AGENT_ISLAND_COMPACT_BADGE_CONTENT_INSET = 2;
export const AGENT_ISLAND_COMPACT_BADGE_TEXT_SPACING = 1;
export const AGENT_ISLAND_COMPACT_BADGE_CHAR_WIDTH_BOUND = 7;
export const AGENT_ISLAND_COMPACT_BADGE_SEGMENT_ROUNDING_SLACK = 1;
export const AGENT_ISLAND_COMPACT_HARDWARE_BADGE_RESERVED_INSET = 9;
export const AGENT_ISLAND_MAX_EXPANDED_HEIGHT = 560;
export const AGENT_ISLAND_SCREEN_EDGE_GUTTER = 112;
export const AGENT_ISLAND_CARRIER_COMPACT_INSET = 20;
export const AGENT_ISLAND_CARRIER_EXPANDED_INSET = 80;
export const AGENT_ISLAND_CLOSED_HEIGHT = 34;
export const AGENT_ISLAND_IDLE_EXPANDED_HEIGHT = 154;
export const AGENT_ISLAND_EXPANDED_MIN_HEIGHT = 176;
export const AGENT_ISLAND_EXPANDED_MEASURED_MIN_HEIGHT = 118;
export const AGENT_ISLAND_EXPANDED_FALLBACK_HEIGHT = 190;
export const AGENT_ISLAND_EXPANDED_LIST_MAX_VISIBLE_ROWS = 5;
export const AGENT_ISLAND_EXPANDED_LIST_ROW_HEIGHT = 90;
export const AGENT_ISLAND_EXPANDED_LIST_VERTICAL_CHROME = 60;
export const AGENT_ISLAND_EXPANDED_MEASURED_HEIGHT_OFFSET = 8;
export const AGENT_ISLAND_EXPANDED_HARDWARE_NOTCH_SIDE_WIDTH = 96;
export const AGENT_ISLAND_EXPANDED_HARDWARE_NOTCH_HORIZONTAL_PADDING = 36;

export const AGENT_ISLAND_SYSTEM_ISLAND_EXPANDED_HALF_WIDTH = 131;
export const AGENT_ISLAND_SYSTEM_ISLAND_GAP = 12;

export function computeAgentIslandSystemIslandDefaultCenterXRatio(displayWidth: number): number {
  if (!(displayWidth > 0)) return 0.5;
  const offset = AGENT_ISLAND_SYSTEM_ISLAND_EXPANDED_HALF_WIDTH
    + AGENT_ISLAND_SYSTEM_ISLAND_GAP
    + AGENT_ISLAND_COMPACT_ACTIVE_WIDTH / 2;
  return Math.min(1, 0.5 + offset / displayWidth);
}

export interface AgentIslandScreenLayoutMetrics {
  hasNotch: boolean;
  notchWidth: number;
}

export function computeAgentIslandSimulatedNotchWidth(displayWidth: number): number {
  return Math.min(
    AGENT_ISLAND_SIMULATED_NOTCH_MAX_WIDTH,
    Math.max(AGENT_ISLAND_SIMULATED_NOTCH_MIN_WIDTH, displayWidth * AGENT_ISLAND_SIMULATED_NOTCH_WIDTH_RATIO),
  );
}

export type AgentIslandCompactBadgeCounts = Pick<
  AgentIslandPillSnapshot,
  'attentionCount' | 'runningSessionCount' | 'sessionCount'
>;

export function getAgentIslandCompactBadgeSegments(input: AgentIslandCompactBadgeCounts): string[] {
  if (input.attentionCount > 0 && input.runningSessionCount > 0) {
    return [`${input.attentionCount}`, '·', `${input.runningSessionCount}`];
  }
  if (input.attentionCount > 0) return [`${input.attentionCount}`];
  if (input.runningSessionCount > 0) return [`${input.runningSessionCount}`];
  return [`${Math.max(1, input.sessionCount)}`];
}

export function getAgentIslandCompactBadgeWidth(input: AgentIslandCompactBadgeCounts): number {
  const segments = getAgentIslandCompactBadgeSegments(input);
  const segmentsWidth = segments.reduce(
    (total, segment) => total
      + segment.length * AGENT_ISLAND_COMPACT_BADGE_CHAR_WIDTH_BOUND
      + AGENT_ISLAND_COMPACT_BADGE_SEGMENT_ROUNDING_SLACK,
    0,
  );
  const spacing = AGENT_ISLAND_COMPACT_BADGE_TEXT_SPACING * Math.max(0, segments.length - 1);
  const minWidth = segments.length > 1
    ? AGENT_ISLAND_COMPACT_BADGE_PAIR_MIN_WIDTH
    : AGENT_ISLAND_COMPACT_BADGE_MIN_WIDTH;
  return Math.max(
    minWidth,
    segmentsWidth + spacing + AGENT_ISLAND_COMPACT_BADGE_CONTENT_INSET * 2,
  );
}

export interface AgentIslandQuotaItem {
  id: string;
  logoSvg: string;
  text: string;
  level: 'normal' | 'warn' | 'error';
  stale: boolean;
  accessibilityLabel: string;
  lowest: boolean;
  compactText?: string;
  width: number;
  textWidth: number;
}

export const AGENT_ISLAND_QUOTA_LOGO_SIZE = 10;
export const AGENT_ISLAND_QUOTA_LOGO_GAP = 3;
export const AGENT_ISLAND_QUOTA_CHAR_WIDTH_BOUND = 7;
export const AGENT_ISLAND_QUOTA_WIDE_CHAR_WIDTH_BOUND = 11;
export const AGENT_ISLAND_QUOTA_ROUNDING_SLACK = 1;

function isWideQuotaChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || code >= 0x20000;
}

export function getAgentIslandQuotaTextWidth(text: string): number {
  let textWidth = 0;
  for (const char of text) {
    textWidth += isWideQuotaChar(char) ? AGENT_ISLAND_QUOTA_WIDE_CHAR_WIDTH_BOUND : AGENT_ISLAND_QUOTA_CHAR_WIDTH_BOUND;
  }
  return textWidth + AGENT_ISLAND_QUOTA_ROUNDING_SLACK;
}

export function getAgentIslandQuotaChipWidth(text: string): number {
  return AGENT_ISLAND_QUOTA_LOGO_SIZE + AGENT_ISLAND_QUOTA_LOGO_GAP + getAgentIslandQuotaTextWidth(text);
}

export function getAgentIslandDefaultContentWidth(input: {
  expanded: boolean;
  hasSession: boolean;
  displayWidth?: number;
  screenMetrics?: AgentIslandScreenLayoutMetrics | null;
  pillSnapshot?: AgentIslandCompactBadgeCounts | null;
}): number {
  if (input.expanded) {
    return input.hasSession ? AGENT_ISLAND_MAX_EXPANDED_WIDTH : AGENT_ISLAND_IDLE_EXPANDED_WIDTH;
  }
  const notchWidth = input.screenMetrics
    ? input.screenMetrics.notchWidth
    : (typeof input.displayWidth === 'number'
      ? computeAgentIslandSimulatedNotchWidth(input.displayWidth)
      : AGENT_ISLAND_COMPACT_IDLE_WIDTH);
  if (input.screenMetrics?.hasNotch) {
    const baseExtra = input.hasSession
      ? AGENT_ISLAND_COMPACT_HARDWARE_ACTIVE_EXTRA_WIDTH
      : AGENT_ISLAND_COMPACT_HARDWARE_IDLE_EXTRA_WIDTH;
    const badgeExtra = input.hasSession && input.pillSnapshot
      ? (getAgentIslandCompactBadgeWidth(input.pillSnapshot)
        + AGENT_ISLAND_COMPACT_HARDWARE_BADGE_RESERVED_INSET) * 2
      : 0;
    return Math.max(
      AGENT_ISLAND_COMPACT_IDLE_WIDTH,
      notchWidth + Math.max(baseExtra, badgeExtra),
    );
  }
  if (typeof input.displayWidth === 'number' || input.screenMetrics) {
    return Math.max(
      AGENT_ISLAND_COMPACT_IDLE_WIDTH,
      notchWidth + (input.hasSession ? AGENT_ISLAND_COMPACT_SIMULATED_ACTIVE_EXTRA_WIDTH : 0),
    );
  }
  return input.hasSession ? AGENT_ISLAND_COMPACT_ACTIVE_WIDTH : AGENT_ISLAND_COMPACT_IDLE_WIDTH;
}

export function getAgentIslandMinimumContentWidth(input: {
  expanded: boolean;
  screenMetrics?: AgentIslandScreenLayoutMetrics | null;
}): number {
  if (input.expanded) {
    if (input.screenMetrics?.hasNotch) {
      return Math.max(
        AGENT_ISLAND_MIN_EXPANDED_WIDTH,
        input.screenMetrics.notchWidth
          + AGENT_ISLAND_EXPANDED_HARDWARE_NOTCH_SIDE_WIDTH * 2
          + AGENT_ISLAND_EXPANDED_HARDWARE_NOTCH_HORIZONTAL_PADDING,
      );
    }
    return AGENT_ISLAND_MIN_EXPANDED_WIDTH;
  }
  if (input.screenMetrics?.hasNotch) {
    return Math.max(1, input.screenMetrics.notchWidth);
  }
  return AGENT_ISLAND_COMPACT_MIN_WIDTH;
}

export function snapAgentIslandCompactHardwareContentWidth(input: {
  desiredWidth: number;
  clampedWidth: number;
  maxWidth: number;
  hasSession: boolean;
  screenMetrics?: AgentIslandScreenLayoutMetrics | null;
  pillSnapshot?: AgentIslandCompactBadgeCounts | null;
}): number {
  if (!input.screenMetrics?.hasNotch) {
    return input.clampedWidth;
  }
  const hiddenWidth = Math.min(input.maxWidth, Math.max(1, input.screenMetrics.notchWidth));
  const baseBasicWidth = Math.min(
    input.maxWidth,
    Math.max(hiddenWidth, getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: input.hasSession,
      screenMetrics: input.screenMetrics,
    })),
  );
  const basicWidth = Math.min(
    input.maxWidth,
    Math.max(hiddenWidth, getAgentIslandDefaultContentWidth({
      expanded: false,
      hasSession: input.hasSession,
      screenMetrics: input.screenMetrics,
      pillSnapshot: input.pillSnapshot,
    })),
  );
  const gap = baseBasicWidth - hiddenWidth;
  if (gap <= 8) {
    return hiddenWidth;
  }
  const hiddenThreshold = baseBasicWidth - Math.min(
    AGENT_ISLAND_COMPACT_HARDWARE_HIDDEN_PULL_DISTANCE,
    Math.max(24, gap * 0.5),
  );
  if (input.desiredWidth <= hiddenThreshold) {
    return hiddenWidth;
  }
  if (input.desiredWidth <= baseBasicWidth) {
    return basicWidth;
  }
  return input.clampedWidth;
}

export interface AgentIslandDisplayState {
  visible: boolean;
  mode: AgentIslandDisplayMode;
  notchStatus: AgentIslandNotchStatus;
  displayPolicy: AgentIslandDisplayPolicy;
  displaySurface: AgentIslandDisplaySurface;
  layoutMode: AgentIslandLayoutMode;
  appFocused: boolean;
  smartSuppressed: boolean;
  shadowVisible: boolean;
  currentSessionId: string | null;
  expandedDisplayId: number | null;
  pillSnapshot: AgentIslandPillSnapshot;
  sessions: AgentIslandSessionSnapshot[];
  totalCount: number;
  measuredContentHeight: number;
  compactReminder?: { phase: AgentIslandSessionPhase; until: number };
  quota?: AgentIslandQuotaItem[];
  strings: AgentIslandStrings;
  soundSettings: AgentIslandSoundSettings;
  mascotSkin: AgentIslandMascotSkin;
  updatedAt: number;
}

export function createDefaultAgentIslandDisplayConfig(): Pick<
  AgentIslandDisplayState,
  'strings' | 'soundSettings' | 'mascotSkin'
> {
  return {
    strings: { ...DEFAULT_AGENT_ISLAND_STRINGS },
    soundSettings: cloneAgentIslandSoundSettings(DEFAULT_AGENT_ISLAND_SOUND_SETTINGS),
    mascotSkin: DEFAULT_AGENT_ISLAND_MASCOT_SKIN,
  };
}

export function computeAgentIslandContentHeight(input: {
  mode: AgentIslandDisplayMode;
  displaySurface: AgentIslandDisplaySurface;
  hasSession: boolean;
  totalCount: number;
  measuredContentHeight: number;
}): number {
  if (input.mode !== 'expanded') {
    return AGENT_ISLAND_CLOSED_HEIGHT;
  }
  if (!input.hasSession) return AGENT_ISLAND_IDLE_EXPANDED_HEIGHT;
  if (input.measuredContentHeight > 0) {
    return Math.min(
      AGENT_ISLAND_MAX_EXPANDED_HEIGHT,
      Math.max(
        AGENT_ISLAND_EXPANDED_MEASURED_MIN_HEIGHT,
        Math.ceil(input.measuredContentHeight + AGENT_ISLAND_EXPANDED_MEASURED_HEIGHT_OFFSET),
      ),
    );
  }
  if (input.displaySurface === 'sessionList' && input.totalCount > 1) {
    const visibleRows = Math.min(input.totalCount, AGENT_ISLAND_EXPANDED_LIST_MAX_VISIBLE_ROWS);
    return Math.max(
      AGENT_ISLAND_EXPANDED_MIN_HEIGHT,
      Math.min(
        AGENT_ISLAND_MAX_EXPANDED_HEIGHT,
        AGENT_ISLAND_EXPANDED_LIST_VERTICAL_CHROME
          + visibleRows * AGENT_ISLAND_EXPANDED_LIST_ROW_HEIGHT,
      ),
    );
  }
  return Math.max(
    AGENT_ISLAND_EXPANDED_MIN_HEIGHT,
    Math.min(AGENT_ISLAND_MAX_EXPANDED_HEIGHT, AGENT_ISLAND_EXPANDED_FALLBACK_HEIGHT),
  );
}

export const AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL = 'agent-island:session-snapshots';
export const AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL = 'agent-island:restored-awaiting-questions';
export const AGENT_ISLAND_RESTORED_QUESTION_CARDS_CHANNEL = 'agent-island:restored-question-cards';
export const AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL = 'agent-island:set-visible-session';
export const AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL = 'agent-island:consume-entry-alert';
export const AGENT_ISLAND_SET_ENABLED_CHANNEL = 'agent-island:set-enabled';
export const AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL = 'agent-island:set-sound-settings';
export const AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL = 'agent-island:set-mascot-skin';
export const AGENT_ISLAND_SET_LIVE_ACTIVITY_CHANNEL = 'agent-island:set-live-activity';
export const AGENT_ISLAND_GET_LIVE_ACTIVITY_SUPPORT_CHANNEL = 'agent-island:get-live-activity-support';
export const DEFAULT_AGENT_ISLAND_LIVE_ACTIVITY = true;
export const AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL = 'agent-island:set-subtle-reminders';
export const AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL = 'agent-island:set-display-target';
export const AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL = 'agent-island:get-display-options';
export const AGENT_ISLAND_PREVIEW_SOUND_CHANNEL = 'agent-island:preview-sound';
export const AGENT_ISLAND_SELECT_SOUND_FILE_CHANNEL = 'agent-island:select-sound-file';
export const AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL = 'agent-island:set-remote-sessions';
export const AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL = 'agent-island:set-sidebar-visibility';
export const AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL = 'agent-island:set-companion-chats';
export const AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL = 'agent-island:read-companion-chat';

export interface AgentIslandSidebarVisibilityFallbackRules {
  hideAutomations: boolean;
  hideIm?: boolean;
  hideTaskCreated: boolean;
  hideGroupChat?: boolean;
  hideTeammates: boolean;
}

export interface AgentIslandSidebarVisibilitySnapshot {
  hiddenSessionIds: string[];
  knownSessionIds: string[];
  taskCreatedOnlyHiddenSessionIds?: string[];
  fallbackRules: AgentIslandSidebarVisibilityFallbackRules;
}

export interface AgentIslandSidebarVisibilityInput extends AgentIslandSidebarVisibilitySnapshot {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export const AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS = 10_000;

export function parseAgentIslandSidebarVisibility(
  raw: unknown,
): AgentIslandSidebarVisibilitySnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const hiddenSessionIds = readBoundedUniqueStringArray(
    record.hiddenSessionIds,
    AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS,
    AGENT_ISLAND_REMOTE_ID_MAX_LENGTH,
  );
  const knownSessionIds = readBoundedUniqueStringArray(
    record.knownSessionIds,
    AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS,
    AGENT_ISLAND_REMOTE_ID_MAX_LENGTH,
  );
  if (!hiddenSessionIds || !knownSessionIds) return null;
  let taskCreatedOnlyHiddenSessionIds: string[] | undefined;
  if (record.taskCreatedOnlyHiddenSessionIds !== undefined) {
    const parsedTaskCreatedOnly = readBoundedUniqueStringArray(
      record.taskCreatedOnlyHiddenSessionIds,
      AGENT_ISLAND_SIDEBAR_VISIBILITY_MAX_SESSIONS,
      AGENT_ISLAND_REMOTE_ID_MAX_LENGTH,
    );
    if (!parsedTaskCreatedOnly) return null;
    if (parsedTaskCreatedOnly.length > 0) taskCreatedOnlyHiddenSessionIds = parsedTaskCreatedOnly;
  }
  if (!record.fallbackRules || typeof record.fallbackRules !== 'object') return null;
  const rules = record.fallbackRules as Record<string, unknown>;
  if (
    typeof rules.hideAutomations !== 'boolean'
    || (rules.hideIm !== undefined && typeof rules.hideIm !== 'boolean')
    || typeof rules.hideTaskCreated !== 'boolean'
    || (rules.hideGroupChat !== undefined && typeof rules.hideGroupChat !== 'boolean')
    || typeof rules.hideTeammates !== 'boolean'
  ) {
    return null;
  }
  return {
    hiddenSessionIds,
    knownSessionIds,
    ...(taskCreatedOnlyHiddenSessionIds ? { taskCreatedOnlyHiddenSessionIds } : {}),
    fallbackRules: {
      hideAutomations: rules.hideAutomations,
      hideIm: rules.hideIm === true,
      hideTaskCreated: rules.hideTaskCreated,
      hideGroupChat: rules.hideGroupChat === true,
      hideTeammates: rules.hideTeammates,
    },
  };
}

function readBoundedUniqueStringArray(
  raw: unknown,
  maxItems: number,
  maxLength: number,
): string[] | null {
  if (!Array.isArray(raw) || raw.length > maxItems) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const value = readBoundedString(item, maxLength);
    if (!value) return null;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export interface AgentIslandCompanionChatInput {
  sessionId: string;
  botId: string;
  deviceId: string | null;
  companion: AgentIslandRemoteCompanionInput;
  visible: boolean;
  unread: boolean;
  lastMessageAt: number;
  preview: string;
}

export interface AgentIslandCompanionChatsInput {
  dataOwnerId: string | null;
  ownerGeneration: number;
  chats: AgentIslandCompanionChatInput[];
}

export interface AgentIslandCompanionChatRead extends AgentIslandCompanionChatInput {
  readThroughAt: number;
}

export function parseAgentIslandCompanionChats(raw: unknown): AgentIslandCompanionChatInput[] | null {
  if (!Array.isArray(raw) || raw.length > AGENT_ISLAND_REMOTE_SESSIONS_MAX) return null;
  const chats: AgentIslandCompanionChatInput[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const row = item as Record<string, unknown>;
    const sessionId = readBoundedString(row.sessionId, AGENT_ISLAND_REMOTE_ID_MAX_LENGTH);
    const botId = readBoundedString(row.botId, AGENT_ISLAND_REMOTE_ID_MAX_LENGTH);
    const deviceId = row.deviceId === null ? null : readBoundedString(row.deviceId, AGENT_ISLAND_REMOTE_ID_MAX_LENGTH);
    const companion = readRemoteCompanion(row.companion);
    if (!sessionId || !botId || !companion || (row.deviceId !== null && !deviceId)
      || typeof row.visible !== 'boolean' || typeof row.unread !== 'boolean'
      || typeof row.lastMessageAt !== 'number' || !Number.isFinite(row.lastMessageAt) || row.lastMessageAt < 0
      || seen.has(sessionId)) return null;
    seen.add(sessionId);
    chats.push({ sessionId, botId, deviceId, companion, visible: row.visible, unread: row.unread,
      lastMessageAt: row.lastMessageAt, preview: readBoundedString(row.preview, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH) ?? '' });
  }
  return chats;
}

export interface AgentIslandRemoteSessionInput {
  summaryFormat?: 'plain-text';
  completionToken?: string;
  completionNotification?: 'pending' | 'teammate' | 'silent';
  sessionId: string;
  deviceId: string;
  deviceName: string | null;
  title: string | null;
  workingDir: string | null;
  projectDir?: string | null;
  workspaceKind: string | null;
  agentKind: string | null;
  providerId?: string | null;
  phase: AgentIslandSessionPhase;
  detail: string;
  workingPhase?: string;
  interactionKind?: AgentIslandInteractionKind;
  companion?: AgentIslandRemoteCompanionInput;
  sidebarHidden?: boolean;
}

export interface AgentIslandRemoteCompanionInput {
  name: string;
  avatar: string;
  avatarColor: string;
}

export const AGENT_ISLAND_REMOTE_SESSIONS_MAX = 500;
const AGENT_ISLAND_REMOTE_ID_MAX_LENGTH = 256;
const AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH = 1024;
const AGENT_ISLAND_REMOTE_AVATAR_MAX_LENGTH = 2048;
const AGENT_ISLAND_SESSION_PHASES: readonly AgentIslandSessionPhase[] = [
  'running',
  'needs-interaction',
  'completed',
  'error',
];
const AGENT_ISLAND_INTERACTION_KINDS: readonly AgentIslandInteractionKind[] = [
  'permission',
  'ask_user_question',
  'plan_review',
  'plugin_setup',
  'issue_confirm',
  'input_handoff',
];

export function parseAgentIslandRemoteSessions(raw: unknown): AgentIslandRemoteSessionInput[] | null {
  if (!Array.isArray(raw) || raw.length > AGENT_ISLAND_REMOTE_SESSIONS_MAX) return null;
  const out: AgentIslandRemoteSessionInput[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const sessionId = readBoundedString(record.sessionId, AGENT_ISLAND_REMOTE_ID_MAX_LENGTH);
    const deviceId = readBoundedString(record.deviceId, AGENT_ISLAND_REMOTE_ID_MAX_LENGTH);
    const phase = record.phase;
    if (!sessionId || !deviceId || seen.has(sessionId)) continue;
    if (!(AGENT_ISLAND_SESSION_PHASES as readonly unknown[]).includes(phase)) continue;
    seen.add(sessionId);
    const interactionKind = (AGENT_ISLAND_INTERACTION_KINDS as readonly unknown[]).includes(record.interactionKind)
      ? record.interactionKind as AgentIslandInteractionKind
      : undefined;
    const workingPhase = readBoundedString(record.workingPhase, 64);
    const completionToken = readBoundedString(record.completionToken, 128);
    const providerId = readBoundedString(record.providerId, AGENT_ISLAND_REMOTE_ID_MAX_LENGTH);
    const companion = readRemoteCompanion(record.companion);
    out.push({
      sessionId,
      deviceId,
      ...(completionToken ? { completionToken } : {}),
      deviceName: readBoundedString(record.deviceName, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH),
      title: readBoundedString(record.title, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH),
      workingDir: readBoundedString(record.workingDir, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH * 4),
      ...(record.projectDir !== undefined
        ? { projectDir: readBoundedString(record.projectDir, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH * 4) } : {}),
      workspaceKind: readBoundedString(record.workspaceKind, 64),
      agentKind: readBoundedString(record.agentKind, 64),
      ...(providerId ? { providerId } : {}),
      phase: phase as AgentIslandSessionPhase,
      ...(record.completionNotification === 'pending' || record.completionNotification === 'teammate' || record.completionNotification === 'silent'
        ? { completionNotification: record.completionNotification } : {}),
      detail: readBoundedString(record.detail, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH) ?? '',
      ...(record.summaryFormat === 'plain-text' ? { summaryFormat: 'plain-text' as const } : {}),
      ...(workingPhase ? { workingPhase } : {}),
      ...(interactionKind ? { interactionKind } : {}),
      ...(companion ? { companion } : {}),
      ...(record.sidebarHidden === true ? { sidebarHidden: true } : {}),
    });
  }
  return out;
}

function readRemoteCompanion(value: unknown): AgentIslandRemoteCompanionInput | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const name = readBoundedString(record.name, AGENT_ISLAND_REMOTE_TEXT_MAX_LENGTH);
  if (!name) return null;
  const rawAvatar = typeof record.avatar === 'string' && record.avatar.length <= AGENT_ISLAND_REMOTE_AVATAR_MAX_LENGTH
    ? record.avatar
    : '';
  const avatar = rawAvatar.trim();
  const supportedAvatar = (avatar.startsWith('https://') && avatar.length <= AGENT_ISLAND_REMOTE_AVATAR_MAX_LENGTH)
    || isSupportedBotAvatarValue(avatar);
  return {
    name,
    avatar: supportedAvatar ? avatar : '',
    avatarColor: readBoundedString(record.avatarColor, 64) ?? '',
  };
}

function readBoundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return sliceByCodePoints(trimmed, maxLength);
}
