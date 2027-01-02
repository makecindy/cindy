import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ensureZodDefaultLocale } from '../shared/zodLocale.js';
import { InvalidArgsFeedback } from '../shared/invalidArgs.js';
import { jsonObjectArg } from '../json-object-arg.js';
import { resolvePathInsideRoot, PathBoundaryError } from '../shared/assertInsidePath.js';
import {
  authorizeSessionPathOutsideWorkdir,
  authorizedSessionPathStillBound,
  resolveCanonicalSessionPath,
} from '../session-path-auth.js';
import type { ComputerToolErrorCode } from '@cindy/maker-shared/tool-result-compaction';
import { INLINE_IMAGE_TARGET_BYTES } from '../types.js';
import type {
  ComputerMcpCallContext,
  ComputerMcpDeps,
  ComputerMcpToolName,
  LiziMcpSessionContext,
} from '../types.js';
import {
  callComputerTool,
  COMPUTER_TOOLS,
  COMPUTER_TOOL_NAMES,
  getComputerTool,
  POSTCHECK_ACTION_TOOLS,
  computerPointerTargetError,
  RUN_STEPS_LOCATOR_INPUT_SHAPE,
} from "./tools.js";
import {
  normalizeRunStep,
  splitComputerHotkey,
  RUN_STEPS_ALLOWED_TOOLS,
  RUN_STEPS_ELEMENT_LOCATOR_TOOLS,
  RUN_STEPS_POST_ACTION_WAIT_TOOLS,
} from "./steps.js";
import { logToolResultErrorCode } from "../tool-error-telemetry.js";
import type { HostToolMcpServer } from '../host-tool-runtime.js';
import { WindowReadTiming } from './read-timing.js';
import { WindowSnapshotTracker } from "./snapshot-tracker.js";
import { computerResultOutcome, isUnavailableDesktopObservation, isUnavailableWindowObservation, normalizeBatchAdvice, normalizeInputFailureAdvice, normalizePointerAdvice, refusalAdvice } from "./result.js";
import {
  APP_CONTROL_DENIED_HINT,
  canLocateRunningApp,
  exactInstalledAppBundle,
  exactRunningApp,
  isAppControlDenied,
  isAppNameResolutionFailure,
  isWindowIdentityFailure,
  readForRecovery,
} from "./recovery.js";

export interface ComputerMcpServerOptions {
  sessionId?: string;
  getSessionContext?: () => LiziMcpSessionContext;
}

const DESCRIPTION_LIST =
  'Discover local desktop computer-use tools. This is the only entry for desktop keyboard, mouse and window operations: do not use the cua-driver CLI/MCP, osascript keystrokes, cliclick, CGEvent scripts or clipboard paste as a substitute. ' +
  'Pass names to retrieve only the needed schemas; reuse them instead of guessing CLI flags. Use read-only status/list_windows/get_window_state before input.';

const DESCRIPTION_CALL =
  'Invoke a local desktop computer-use tool. After status/permission checks, include session_goal (max 80 characters) in the first eligible call\'s args as a short English name for the overall objective (not the current step); omit it thereafter. Arguments are validated before dispatching to the host driver. A refused or undelivered input is a result to report, not to work around with shell-simulated keys.';

const HOTKEY_ALIASES: Record<string, string> = {
  command: 'cmd', meta: 'cmd', super: 'win', windows: 'win', control: 'ctrl', option: 'alt',
  opt: 'alt', del: 'delete', escape: 'esc',
};

function normalizedHotkeyChord(keys: readonly string[]): string {
  const canonical = new Set(
    keys
      .flatMap((key) => key.split('+'))
      .map((key) => key.trim().toLowerCase())
      .filter((key) => key.length > 0)
      .map((key) => HOTKEY_ALIASES[key] ?? key),
  );
  return [...canonical].sort().join('+');
}

export const SECURE_FIELD_MESSAGES = {
  SECURE_FIELD: 'This element is a password field. Cindy does not let the agent type into password fields.',
  SECURE_FIELD_CHECK_UNAVAILABLE: 'Cindy could not verify whether the target is a password field, so text input was not sent.',
} as const;

export function isTextEntryStep(name: ComputerMcpToolName, parsedData: Record<string, unknown>): boolean {
  if (name === 'type_text' || name === 'set_value') return true;
  if (name === 'press_key') return isPrintableKeyPress(parsedData) || isPasteShortcut(name, parsedData);
  if (name !== 'hotkey') return false;
  const { pressed, modifiers } = splitComputerHotkey(parsedData.keys);
  return isPasteShortcut(name, parsedData) || pressed.some(key => isPrintableKeyPress({ key, modifiers }));
}

function isPasteShortcut(name: ComputerMcpToolName, parsedData: Record<string, unknown>): boolean {
  const strings = (value: unknown) => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
  const keys = name === 'hotkey'
    ? strings(parsedData.keys)
    : name === 'press_key' && typeof parsedData.key === 'string'
      ? [parsedData.key, ...strings(parsedData.modifiers)]
      : [];
  const chord = new Set(normalizedHotkeyChord(keys).split('+'));
  return (chord.has('v') && (chord.has('cmd') || chord.has('ctrl'))) || (chord.has('insert') && chord.has('shift'));
}

function isPrintableKeyPress(parsedData: Record<string, unknown>): boolean {
  const key = typeof parsedData.key === 'string' ? parsedData.key : '';
  if (key.length === 0) return false;
  const modifiers = Array.isArray(parsedData.modifiers)
    ? parsedData.modifiers
        .filter((modifier): modifier is string => typeof modifier === 'string')
        .map((modifier) => HOTKEY_ALIASES[modifier.trim().toLowerCase()] ?? modifier.trim().toLowerCase())
    : [];
  if (modifiers.includes('cmd') || modifiers.includes('win')) return false;
  if (modifiers.includes('ctrl') && !modifiers.includes('alt')) return false;
  return Array.from(key).length === 1 || key.trim().toLowerCase() === 'space';
}

const SESSION_HOTKEY_BLOCKLIST: ReadonlySet<string> = new Set([
  ['cmd', 'ctrl', 'q'],
  ['cmd', 'shift', 'q'],
  ['alt', 'cmd', 'shift', 'q'],
  ['alt', 'cmd', 'eject'], ['alt', 'cmd', 'power'],
  ['ctrl', 'shift', 'eject'], ['ctrl', 'shift', 'power'],
  ['ctrl', 'cmd', 'eject'], ['ctrl', 'cmd', 'power'],
  ['alt', 'ctrl', 'cmd', 'eject'], ['alt', 'ctrl', 'cmd', 'power'],
  ['ctrl', 'eject'], ['ctrl', 'power'],
  ['win', 'l'],
  ['ctrl', 'alt', 'delete'],
].map(normalizedHotkeyChord));

export function blockedSessionHotkey(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
): string | null {
  const keys = name === 'hotkey'
    ? args.keys
    : name === 'press_key' && typeof args.key === 'string'
      ? [...(Array.isArray(args.modifiers) ? args.modifiers : []), args.key]
      : undefined;
  if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string')) return null;
  const chord = normalizedHotkeyChord(keys as string[]);
  return SESSION_HOTKEY_BLOCKLIST.has(chord) ? chord : null;
}

function compactWindowEntry(window: unknown): unknown {
  if (!window || typeof window !== 'object') return window;
  const w = window as Record<string, unknown>;
  const identity = w.identity && typeof w.identity === 'object' ? w.identity as Record<string, unknown> : undefined;
  return {
    ...(w.pid !== undefined ? { pid: w.pid } : {}),
    ...(w.window_id !== undefined ? { window_id: w.window_id } : {}),
    ...(w.app_name !== undefined ? { app_name: w.app_name } : {}),
    ...(w.title !== undefined ? { title: w.title } : {}),
    ...(w.is_on_screen !== undefined ? { is_on_screen: w.is_on_screen } : {}),
    ...(identity?.kind !== undefined ? { identity: { kind: identity.kind, ...(identity.hints ? { hints: identity.hints } : {}) } } : {}),
  };
}

export function compactWindowDiscovery<T>(read: T): T {
  if (!read || typeof read !== 'object') return read;
  const data = (read as { data?: unknown }).data;
  if (!data || typeof data !== 'object' || !Array.isArray((data as { windows?: unknown }).windows)) return read;
  const windows = ((data as { windows: unknown[] }).windows).map(compactWindowEntry);
  return { ...read, data: { ...(data as Record<string, unknown>), windows } } as T;
}

const RUN_STEPS_ELEMENT_WAIT_MS = 3_000;
const RUN_STEPS_ELEMENT_WAIT_INTERVAL_MS = 150;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function runStepsWindowCandidate(window: Record<string, unknown>): Record<string, unknown> {
  const processName = window.process_name;
  const nestedProcess = isObjectRecord(window.process) ? window.process.name : undefined;
  const appName = typeof window.app_name === 'string'
    ? window.app_name
    : typeof nestedProcess === 'string'
      ? nestedProcess
      : typeof processName === 'string' ? processName : undefined;
  return {
    ...(window.pid !== undefined ? { pid: window.pid } : {}),
    ...(window.window_id !== undefined ? { window_id: window.window_id } : {}),
    ...(appName !== undefined ? { app_name: appName } : {}),
    ...(typeof window.title === 'string' ? { title: window.title } : {}),
  };
}

function runStepsWindowMatchesApp(window: Record<string, unknown>, appName: string): boolean {
  const labels = [
    window.app_name,
    window.process_name,
    isObjectRecord(window.process) ? window.process.name : undefined,
  ].filter((value): value is string => typeof value === 'string');
  return labels.some((label) => label.trim().toLowerCase() === appName);
}

function runStepsElementCandidate(element: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof element.role === 'string' ? { role: element.role } : {}),
    ...(typeof element.label === 'string' ? { label: element.label } : {}),
    ...(typeof element.name === 'string' ? { name: element.name } : {}),
    ...(typeof element.title === 'string' ? { title: element.title } : {}),
    ...(typeof element.element_index === 'number' ? { element_index: element.element_index } : {}),
    ...(typeof element.element_token === 'string' ? { element_token: element.element_token } : {}),
  };
}

function isNameLocatedRunStep(args: Record<string, unknown>): boolean {
  return typeof args.role === 'string' || typeof args.name === 'string';
}

export async function readManagedPng(file: string): Promise<string | undefined> {
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > INLINE_IMAGE_TARGET_BYTES) return;
    const handle = await fs.open(file, REGULAR_FILE_READ_FLAGS);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) return;
      const bytes = Buffer.alloc(Number(stat.size));
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead === bytes.length && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
        return bytes.toString('base64');
      }
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

type ComputerToolPayload = { errorCode?: ComputerToolErrorCode; [key: string]: unknown };

function textResult(value: ComputerToolPayload, isError?: boolean, png?: string) {
  return { value, isError, png };
}

function toMcpResult({ value, isError, png }: ComputerMcpTextResult) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(value),
      },
      ...(png ? [{ type: 'image' as const, mimeType: png.startsWith('/9j/') ? 'image/jpeg' : 'image/png', data: png }] : []),
    ],
    ...(isError ? { isError: true as const } : {}),
  };
}

const SESSION_AWARE_TOOLS = new Set<ComputerMcpToolName>([
  'get_desktop_state',
  'list_windows',
  'get_window_state',
  'zoom',
  'verify_state',
  'click',
  'double_click',
  'right_click',
  'drag',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'invoke_menu',
  'bring_to_front',
  'set_window_frame',
  'move_cursor',
  'get_agent_cursor_state',
]);

const SESSION_LIFECYCLE_TOOLS = new Set<ComputerMcpToolName>([
  'start_recording',
]);

const COMPUTER_PATH_ARGS: Partial<Record<ComputerMcpToolName, readonly string[]>> = {
  get_desktop_state: ['screenshot_out_file'],
  get_window_state: ['screenshot_out_file'],
  click: ['debug_image_out'],
  start_recording: ['output_dir'],
  replay_trajectory: ['dir'],
};

const ELEMENT_INDEX_ACTION_TOOLS = new Set<ComputerMcpToolName>([
  'click',
  'double_click',
  'right_click',
  'type_text',
  'set_value',
  'press_key',
  'scroll',
]);

const MAX_REPLAY_TURNS = 1_000;
const MAX_TRACKED_WINDOW_CAPTURES = 256;
const MAX_REPLAY_DIRECTORY_ENTRIES = 10_000;
const MAX_REPLAY_ACTION_BYTES = 256 * 1024;
const MAX_REPLAY_TOTAL_ACTION_BYTES = 2 * 1024 * 1024;
const MAX_REPLAY_TOTAL_DELAY_MS = 5 * 60 * 1_000;
const MAX_REPLAY_WALL_CLOCK_MS = 10 * 60 * 1_000;
const MAX_REPLAY_RESULT_SUMMARY_CHARS = 2_048;
const MAX_REPLAY_TOTAL_RESULT_CHARS = 64 * 1024;
const REGULAR_FILE_READ_FLAGS =
  fsConstants.O_RDONLY |
  (process.platform === 'win32'
    ? 0
    : (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));

interface ReplayTrajectoryAction {
  turn: string;
  tool: ComputerMcpToolName;
  args: Record<string, unknown>;
  authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>;
}

interface ComputerDispatchOptions {
  windowReadTiming?: WindowReadTiming;
  pathWorkingDirOverride?: string;
  preAuthorizedOutsidePaths?: Map<string, AuthorizedOutsidePath>;
  batchStep?: 'text_only_so_far' | 'after_window_step';
  retainReadElements?: boolean;
}

type ComputerMcpTextResult = ReturnType<typeof textResult>;

type ReplayTrajectoryPreparation =
  | { error: ComputerMcpTextResult }
  | {
      directory: string;
      workingRoot: string;
      actions: ReplayTrajectoryAction[];
      delayMs: number;
      stopOnError: boolean;
    };

function serializeJsonSchema(schema: z.ZodObject<z.ZodRawShape>): unknown {
  try {
    return z.toJSONSchema(schema);
  } catch {
    return '<schema serialization failed>';
  }
}

interface CompatibilityAliasConflict {
  alias: string;
  canonical: string;
  aliasValue: unknown;
  canonicalValue: unknown;
}

const BROWSER_KEY_NAMES: Record<string, string> = {
  arrowdown: 'down', arrowup: 'up', arrowleft: 'left', arrowright: 'right', spacebar: 'space',
};

function driverKeyName(key: string): string {
  if (key === ' ') return 'space';
  return BROWSER_KEY_NAMES[key.trim().toLowerCase()] ?? key;
}

function recordedClickAction(tool: unknown, args: unknown): { tool: unknown; args: unknown } {
  if (tool !== 'click' || !args || typeof args !== 'object' || Array.isArray(args) || !('button' in args)) return { tool, args };
  const { button, ...rest } = args as Record<string, unknown>;
  if (button === 'left') return { tool, args: rest };
  if (button === 'right') return { tool: 'right_click', args: rest };
  if (button === 'none' && rest.pid === undefined && rest.target === undefined && rest.scope === undefined) {
    return { tool: 'move_cursor', args: rest };
  }
  return { tool, args };
}

function normalizeCompatibilityArgs(
  name: string,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; conflict?: CompatibilityAliasConflict } {
  const normalized = { ...args };

  if (name === 'list_windows' && typeof normalized.app === 'string') {
    if (normalized.process_name === undefined || normalized.process_name === normalized.app) {
      normalized.process_name = normalized.app;
      delete normalized.app;
    } else if (typeof normalized.process_name === 'string') {
      return {
        args: normalized,
        conflict: {
          alias: 'app',
          canonical: 'process_name',
          aliasValue: normalized.app,
          canonicalValue: normalized.process_name,
        },
      };
    }
  }

  if (name === 'press_key' && typeof normalized.key === 'string') {
    normalized.key = driverKeyName(normalized.key);
  }
  if (name === 'hotkey' && Array.isArray(normalized.keys)) {
    normalized.keys = normalized.keys.map((key) => typeof key === 'string' ? driverKeyName(key) : key);
  }

  if (name === 'get_window_state' && normalized.screenshot === true) {
    if (normalized.capture_mode === undefined || normalized.capture_mode === 'vision') {
      normalized.capture_mode = 'vision';
      delete normalized.screenshot;
    } else if (normalized.capture_mode === 'som' || normalized.capture_mode === 'ax') {
      return {
        args: normalized,
        conflict: {
          alias: 'screenshot',
          canonical: 'capture_mode',
          aliasValue: true,
          canonicalValue: normalized.capture_mode,
        },
      };
    }
  }

  return { args: normalized };
}

function compatibilityAliasConflictError(
  name: string,
  schema: z.ZodObject<z.ZodRawShape>,
  conflict: CompatibilityAliasConflict,
) {
  return textResult(
    {
      ok: false,
      errorCode: 'INVALID_ARGS',
      data: {
        tool: name,
        validation_errors: [{
          path: [conflict.alias],
          message:
            `Compatibility alias ${conflict.alias} conflicts with ${conflict.canonical}; use only ${conflict.canonical}.`,
          alias_value: conflict.aliasValue,
          canonical_value: conflict.canonicalValue,
        }],
        schema: serializeJsonSchema(schema),
      },
    },
    true,
  );
}

function withSessionArg(
  name: ComputerMcpToolName,
  args: Record<string, unknown>,
  sessionId?: string,
): Record<string, unknown> {
  if (!sessionId) {
    return args;
  }
  if (name === 'get_agent_cursor_state' || name === 'move_cursor') {
    return {
      ...args,
      cursor_id: sessionId,
      ...(name === 'move_cursor' ? { session: sessionId } : {}),
    };
  }
  if (!SESSION_AWARE_TOOLS.has(name) && !SESSION_LIFECYCLE_TOOLS.has(name)) {
    return args;
  }
  return {
    ...args,
    session: sessionId,
  };
}

function readCallContext(options: ComputerMcpServerOptions): ComputerMcpCallContext | undefined {
  const sessionContext = options.getSessionContext?.();
  const sessionId = sessionContext?.sessionId ?? options.sessionId;
  const agentKind = sessionContext?.agentKind;
  const hostCaller = sessionContext?.hostCaller;
  return sessionId || agentKind || hostCaller
    ? {
        ...(sessionId ? { sessionId } : {}),
        ...(agentKind ? { agentKind } : {}),
        ...(hostCaller ? { hostCaller } : {}),
      }
    : undefined;
}

function readSessionId(options: ComputerMcpServerOptions): string | undefined {
  return readCallContext(options)?.sessionId;
}

function isInsideDir(parent: string, child: string): boolean {
  if (parent === child) return true;
  const rel = path.relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

type AuthorizedOutsidePath = {
  path: string;
  isCurrent?: () => boolean;
};

function authorizedDirPath(
  authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>,
  key = 'dir',
): string | undefined {
  return authorizedOutsidePaths.get(key)?.path;
}

function outsideGrantExpired(grant?: AuthorizedOutsidePath): boolean {
  return grant?.isCurrent?.() === false;
}

function staleOutsideGrantResult(tool: string, arg: string) {
  return textResult(
    {
      ok: false,
      errorCode: 'PATH_NOT_ALLOWED',
      data: {
        tool,
        arg,
        message: '任务权限已变化，这次越界路径授权已失效。请用当前任务权限重试。',
      },
    },
    true,
  );
}

function reboundOutsideGrantResult(tool: string, arg: string) {
  return textResult(
    {
      ok: false,
      errorCode: 'PATH_NOT_ALLOWED',
      data: {
        tool,
        arg,
        message: '已授权路径在回放前发生变化，已停止读取。请用当前任务权限重试。',
      },
    },
    true,
  );
}

function staleAuthorizedOutsideGrant(
  authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>,
  tool: string,
): ComputerMcpTextResult | null {
  for (const [key, authorized] of authorizedOutsidePaths) {
    if (outsideGrantExpired(authorized)) return staleOutsideGrantResult(tool, key);
  }
  return null;
}

async function replayDirGrantStillBound(
  workingDir: string,
  authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>,
): Promise<ComputerMcpTextResult | null> {
  const dirGrant = authorizedOutsidePaths.get('dir');
  if (!dirGrant) return null;
  if (outsideGrantExpired(dirGrant)) return staleOutsideGrantResult('replay_trajectory', 'dir');
  if (!await authorizedPathStillBound(workingDir, dirGrant)) {
    return reboundOutsideGrantResult('replay_trajectory', 'dir');
  }
  if (outsideGrantExpired(dirGrant)) return staleOutsideGrantResult('replay_trajectory', 'dir');
  return null;
}

async function authorizedPathStillBound(
  workingDir: string,
  authorized: AuthorizedOutsidePath,
): Promise<boolean> {
  return authorizedSessionPathStillBound(workingDir, authorized.path);
}

async function resolveReplayBoundPath(
  workingRoot: string,
  inputPath: string,
  authorizedRoot?: string,
): Promise<string> {
  if (!authorizedRoot) return resolvePathInsideRoot(workingRoot, inputPath);
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(workingRoot, inputPath);
  let real: string;
  try {
    real = await fs.realpath(resolved);
  } catch {
    if (!isInsideDir(authorizedRoot, resolved)) {
      throw new PathBoundaryError(`路径越界: "${inputPath}" 不在已授权回放目录内`);
    }
    return resolved;
  }
  if (!isInsideDir(authorizedRoot, real)) {
    throw new PathBoundaryError(`路径越界: "${inputPath}" 不在已授权回放目录内`);
  }
  return resolved;
}

const COMPUTER_LIST_TOOLS_SCHEMA = z.object({
  names: z.array(z.enum(COMPUTER_TOOL_NAMES)).min(1).max(COMPUTER_TOOL_NAMES.length).optional(),
});
const COMPUTER_CALL_TOOL_SCHEMA = z.object({
  name: z.enum(COMPUTER_TOOL_NAMES).describe('Tool name from list_tools'),
  args: jsonObjectArg('Arguments object for the selected tool'),
});
const COMPUTER_TOOL_STRICT_SCHEMAS = new Map<string, z.ZodObject<z.ZodRawShape>>();
const COMPUTER_TOOL_JSON_SCHEMAS = new Map<string, unknown>();

function computerToolStrictSchema(name: string, inputShape: z.ZodRawShape): z.ZodObject<z.ZodRawShape> {
  let compiled = COMPUTER_TOOL_STRICT_SCHEMAS.get(name);
  if (!compiled) {
    compiled = z.object(inputShape).strict();
    COMPUTER_TOOL_STRICT_SCHEMAS.set(name, compiled);
  }
  return compiled;
}

function computerToolJsonSchema(name: string, inputShape: z.ZodRawShape): unknown {
  let cached = COMPUTER_TOOL_JSON_SCHEMAS.get(name);
  if (cached === undefined) {
    cached = z.toJSONSchema(computerToolStrictSchema(name, inputShape));
    COMPUTER_TOOL_JSON_SCHEMAS.set(name, cached);
  }
  return cached;
}

export function createComputerMcpServer(
  deps: ComputerMcpDeps,
  options: ComputerMcpServerOptions = {},
): HostToolMcpServer {
  const server = new McpServer({ name: 'cindy_computer', version: '0.1.0' });
  let cachedSnapshotTracker: WindowSnapshotTracker | undefined;
  const getSnapshotTracker = (): WindowSnapshotTracker => {
    cachedSnapshotTracker ??= new WindowSnapshotTracker();
    return cachedSnapshotTracker;
  };
  const windowCaptureIds = new Map<string, string>();
  const snapshotTracker: Pick<
    WindowSnapshotTracker,
    | 'record'
    | 'observationScope'
    | 'invalidate'
    | 'latestObservation'
    | 'driverSnapshotId'
    | 'carryForward'
    | 'elementReference'
    | 'sameSnapshot'
    | 'validate'
    | 'windowId'
    | 'isSecureElement'
    | 'isSecureFocusUnknown'
    | 'isCarried'
    | 'elementFrame'
    | 'registerAlias'
    | 'recordElements'
  > = {
    record: (...args) => getSnapshotTracker().record(...args),
    observationScope: (...args) => cachedSnapshotTracker?.observationScope(...args),
    invalidate: (...args) => cachedSnapshotTracker?.invalidate(...args),
    latestObservation: (...args) => cachedSnapshotTracker?.latestObservation(...args),
    driverSnapshotId: (...args) => cachedSnapshotTracker?.driverSnapshotId(...args),
    carryForward: (...args) => getSnapshotTracker().carryForward(...args),
    elementReference: (...args) => cachedSnapshotTracker?.elementReference(...args),
    sameSnapshot: (...args) => cachedSnapshotTracker?.sameSnapshot(...args) ?? false,
    validate: (...args) => cachedSnapshotTracker ? cachedSnapshotTracker.validate(...args) : { ok: false, reason: 'unknown_snapshot' },
    windowId: (...args) => cachedSnapshotTracker?.windowId(...args),
    isSecureElement: (...args) => cachedSnapshotTracker?.isSecureElement(...args) ?? false,
    isSecureFocusUnknown: (...args) => cachedSnapshotTracker?.isSecureFocusUnknown(...args) ?? false,
    isCarried: (...args) => cachedSnapshotTracker?.isCarried(...args) ?? false,
    elementFrame: (...args) => cachedSnapshotTracker?.elementFrame(...args),
    registerAlias: (...args) => getSnapshotTracker().registerAlias(...args),
    recordElements: (...args) => getSnapshotTracker().recordElements(...args),
  };
  function normalizeWindowCapture(name: string, args: Record<string, unknown>): string | undefined {
    const capture = name === 'get_window_state' ? args : args.observe as Record<string, unknown> | undefined;
    if (capture?.include_accessibility_tree !== false) return;
    if (capture.include_screenshot === false || capture.capture_mode === 'ax') {
      return 'A screenshot-only read requires an enabled screenshot. Omit capture_mode and include_screenshot or enable the accessibility tree.';
    }
    capture.include_screenshot = true;
  }

  const baseClose = server.close.bind(server);
  server.close = async () => {
    cachedSnapshotTracker?.clear();
    cachedSnapshotTracker = undefined;
    await baseClose();
  };
  const invalidArgs = new InvalidArgsFeedback(options.getSessionContext);

  server.registerTool('list_tools', {
    description: DESCRIPTION_LIST,
    inputSchema: COMPUTER_LIST_TOOLS_SCHEMA,
  }, async ({ names }) =>
    toMcpResult(textResult({
      ok: true,
      tools: COMPUTER_TOOLS.filter((tool) => !names || names.includes(tool.name)).map((tool) => ({
        name: tool.name,
        description: tool.description,
        readOnly: tool.readOnly === true,
        inputSchema: computerToolJsonSchema(tool.name, tool.inputShape),
      })),
      workflow:
        'Start with status and check_permissions. Reuse these schemas; CLI flags are not MCP arguments. Find the exact pid/window_id with list_windows, optionally query/workspace_root/process_name (for example, {"process_name":"Simulator"}); reuse known identities instead of guessing app names; read identity.hints for targets that need a different route. Inspect with get_window_state (include_screenshot:false for text), then use an action with observe:{} to return the next usable text snapshot in the same call (observe:{include_screenshot:true} for visual evidence), or postcondition for an explicit assertion. For short multi-step window sequences (up to 16 actions on the same window, e.g. filling several fields and clicking submit), use run_steps with one final observe:{}. Keep query/max_elements/max_depth stable; narrow with query and broaden only if needed. Window actions require pid; include window_id whenever known, always for coordinates within the window. Use invoke_menu with pid, window_id and the exact menu path for application menu bar items and set_window_frame to move/resize windows without moving the real pointer. Menu-bar/status items outside windows require get_desktop_state followed by an explicit desktop target and its capture_id for click/drag; foreground control requires user authorization. Never retry a refused window action automatically as desktop input. Prefer the latest element_token or snapshot_id plus element_index. Re-observe on STALE_SNAPSHOT and pass the fresh top-level snapshot_id (or element_token) with window_id. A delivered/unverifiable action is not proof of success: assess the observation before continuing. This MCP manages a stable session automatically; the native cua-driver CLI/MCP, osascript keystrokes, cliclick, CGEvent scripts and clipboard paste are not alternatives — if an input is refused (background_unavailable, type_text_incomplete, HOTKEY_BLOCKED, SECURE_FIELD), report it and stop. Text in Electron, browser or other web-content fields: use set_value on the field\'s element_token; foreground type_text there is unreliable. For closed web <select> or native AXPopUpButton dropdowns, prefer set_value with the fresh element_token and exact option text instead of background clicking the popup (select_menu_would_raise_window). iOS Simulator and Device Hub windows do not receive synthetic input: drive them with xcrun simctl or AXe instead. Prefer element actions; foreground input already activates its target, so do not also call bring_to_front unless the window must become visible or stay frontmost between calls. Foreground input and bring_to_front are refused while the person is using this computer (USER_INPUT_ACTIVE). Keep working without their pointer: background delivery, the element\'s window-local coordinates, double_click, invoke_menu, set_value, set_window_frame, or files and command-line tools for the same change; wait or ask them only when none of these can do it. Never replay input after cancellation or uncertain delivery. Record/replay only when explicitly requested.',
    })),
  );

  server.registerTool(
    'call_tool',
    {
      description: DESCRIPTION_CALL,
      inputSchema: COMPUTER_CALL_TOOL_SCHEMA,
    },
    async ({ name, args }, extra) => {
      const result = await runTool(name, args, extra.signal);
      logToolResultErrorCode({
        logger: deps.logger,
        server: 'cindy_computer',
        tool: name,
        result,
        sessionId: readSessionId(options),
      });
      return result;
    },
  );

  async function runTool(name: string, args?: Record<string, unknown>, signal?: AbortSignal) {
    if (name !== 'get_window_state' || !deps.logger) return toMcpResult(await handleCallTool(name, args, signal));
    const timing = new WindowReadTiming('prepare');
    let ok = false;
    try {
      const result = toMcpResult(await handleCallTool(name, args, signal, { windowReadTiming: timing }));
      ok = !result.isError;
      return result;
    } finally {
      timing.finish(deps.logger, 'server', signal?.aborted ? 'cancelled' : ok ? 'ok' : 'failed');
    }
  }

  async function handleCallTool(
    name: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    dispatchOptions?: ComputerDispatchOptions,
  ): Promise<ReturnType<typeof textResult>> {
    const def = getComputerTool(name);
    if (!def) {
      return textResult({ ok: false, errorCode: 'UNKNOWN_TOOL', data: { requested: name } }, true);
    }

    const schema = computerToolStrictSchema(def.name, def.inputShape);
    const normalized = normalizeCompatibilityArgs(name, args ?? {});
    if (normalized.conflict) {
      return compatibilityAliasConflictError(name, schema, normalized.conflict);
    }
    ensureZodDefaultLocale();
    const parsed = schema.safeParse(normalized.args);
    if (!parsed.success) {
      return textResult({
        ok: false, errorCode: 'INVALID_ARGS',
        data: invalidArgs.describe(name, args, parsed.error.issues, schema,
          name === 'run_steps' && parsed.error.issues.some(issue => issue.path[0] === 'delay_ms')
            ? { fields: ['delay_ms'], hint: 'Set delay_ms once on run_steps, alongside steps. Use an integer from 0 to 2000 milliseconds.' }
            : undefined),
      }, true);
    }
    if (signal?.aborted) return replayCancelledResult();
    const callContext = readCallContext(options);
    const sessionId = callContext?.sessionId;
    const parsedData = parsed.data as Record<string, unknown>;
    const captureError = normalizeWindowCapture(name, parsedData);
    if (captureError) return textResult({ ok: false, errorCode: 'INVALID_ARGS', data: { message: captureError } }, true);
    dropLatestWindowCaptureId(name, parsedData, sessionId);
    const targetError = computerPointerTargetError(name, parsedData);
    if (targetError) return textResult({ ok: false, errorCode: 'INVALID_ARGS', data: { message: targetError } }, true);

    if (name === 'scroll' && (parsedData.x !== undefined || parsedData.y !== undefined)) {
      if (parsedData.x === undefined || parsedData.y === undefined || parsedData.window_id === undefined
        || parsedData.element_index !== undefined || parsedData.element_token !== undefined) {
        return textResult({ ok: false, errorCode: 'INVALID_ARGS', data: {
          message: 'Scroll coordinates require both x and y and an exact window_id, without element_index or element_token. Use a point from the latest window screenshot.',
        } }, true);
      }
    }

    const authorizedOutsidePaths = new Map(dispatchOptions?.preAuthorizedOutsidePaths);
    const pathGuardError = await guardPathArgs(
      name as ComputerMcpToolName,
      parsedData,
      dispatchOptions?.pathWorkingDirOverride,
      authorizedOutsidePaths,
    );
    if (pathGuardError) return pathGuardError;

    if (name === 'replay_trajectory') {
      return replayTrajectoryWithGuards(parsedData, signal, authorizedOutsidePaths);
    }

    if (name === 'run_steps') {
      return runStepsWithGuards(parsedData, sessionId, signal, dispatchOptions);
    }

    const staleResult = checkSnapshotFreshness(
      name as ComputerMcpToolName,
      parsedData,
      sessionId,
    );
    if (staleResult) return staleResult;
    const currentTarget = typeof parsedData.pid === 'number' && typeof parsedData.window_id === 'number'
      && (parsedData.element_index !== undefined || parsedData.element_token !== undefined
        || isTextEntryStep(name as ComputerMcpToolName, parsedData))
      ? getSnapshotTracker().guardObservation(sessionId, parsedData.pid, parsedData.window_id)
      : undefined;
    const secureFieldResult = await checkSecureField(name as ComputerMcpToolName, parsedData, sessionId, dispatchOptions?.batchStep);
    if (secureFieldResult) return secureFieldResult;
    const blockedChord = blockedSessionHotkey(name as ComputerMcpToolName, parsedData);
    if (blockedChord) {
      return textResult({
        ok: false,
        errorCode: 'HOTKEY_BLOCKED',
        data: {
          tool: name,
          message: `The shortcut ${blockedChord} locks, logs out or sleeps this computer. Cindy does not send session-level shortcuts; nothing was dispatched.`,
          hint: 'Act on the target window instead (close it, quit the app via its menu, or report that the step needs the person).',
        },
      }, true);
    }
    const postcondition = parsedData.postcondition;
    const observe = parsedData.observe as Record<string, unknown> | undefined;
    delete parsedData.postcondition;
    delete parsedData.observe;
    if (observe && postcondition) {
      return textResult({ ok: false, errorCode: 'INVALID_ARGS', data: {
        message: 'Use observe for a fresh snapshot or postcondition for an assertion, not both.',
      } }, true);
    }
    if ((postcondition || observe) && typeof parsedData.window_id !== "number") {
      return textResult(
        {
          ok: false,
          errorCode: "INVALID_ARGS",
          data: {
            message:
              "postcondition/observe requires an exact window_id or a fresh element snapshot identifying the window.",
          },
        },
        true,
      );
    }
    const observationScope = snapshotTracker.observationScope(sessionId, parsedData.pid as number, parsedData.window_id as number);
    if (typeof parsedData.snapshot_id === "string") {
      const driverId = snapshotTracker.driverSnapshotId(
        sessionId,
        parsedData.snapshot_id,
      );
      if (driverId) parsedData.snapshot_id = driverId;
      else delete parsedData.snapshot_id;
    }
    if (name === 'set_value' && parsedData.element_index === undefined && parsedData.element_token === undefined) {
      return textResult({ ok: false, errorCode: 'INVALID_ARGS', data: { message: 'set_value requires element_token or element_index.' } }, true);
    }
    const currentRead = name === 'verify_state' || name === 'get_window_state'
      ? getSnapshotTracker().beginRead(sessionId, parsedData.pid as number, parsedData.window_id as number)
      : undefined;
    if (signal?.aborted) return replayCancelledResult();

    const workingDir = dispatchOptions?.pathWorkingDirOverride
      ?? options.getSessionContext?.().workingDir
      ?? '';
    for (const [key, authorized] of authorizedOutsidePaths) {
      if (outsideGrantExpired(authorized)) {
        return staleOutsideGrantResult(name, key);
      }
      if (!workingDir || !await authorizedPathStillBound(workingDir, authorized)) {
        return textResult(
          {
            ok: false,
            errorCode: 'PATH_NOT_ALLOWED',
            data: {
              tool: name,
              arg: key,
              message: '已授权路径在派发前发生变化，已停止写入。请用当前任务权限重试。',
            },
          },
          true,
        );
      }
    }
    const staleAfterBind = staleAuthorizedOutsideGrant(authorizedOutsidePaths, name);
    if (staleAfterBind) return staleAfterBind;

    const parsedArgs = withSessionArg(
      name as ComputerMcpToolName,
      parsedData,
      sessionId,
    );
    let png: string | undefined;
    const readActionObservation = async () => {
      const read = await handleCallTool('get_window_state', {
        ...observationScope,
        ...observe,
        pid: parsedData.pid,
        window_id: parsedData.window_id,
        include_screenshot: observe?.include_screenshot ?? false,
        ...(typeof parsedData.session === 'string' ? { session: parsedData.session } : {}),
      }, signal, dispatchOptions);
      png = read.png;
      return read.value as Record<string, unknown>;
    };

    if (currentTarget && !currentTarget()) {
      return textResult({ ok: false, errorCode: 'STALE_SNAPSHOT', data: {
        message: 'The window observation changed during input checks. Read the window again before acting.',
      } }, true);
    }
    try {
      const requestImage = parsedData.screenshot_out_file === undefined && (
        name === 'zoom' || name === 'get_desktop_state' || (name === 'get_window_state' && parsedData.include_screenshot !== false &&
          (parsedData.include_screenshot === true || parsedData.capture_mode === 'vision' || parsedData.capture_mode === 'som'))
      );

      const timing = dispatchOptions?.windowReadTiming;
      timing?.enter('host');
      const driverResult = await callComputerTool(
        deps,
        name as ComputerMcpToolName,
        parsedArgs,
        { ...callContext, signal, ...(timing ? { windowReadId: timing.id } : {}), ...(requestImage ? {
          onManagedScreenshot: (data: string) => { png = data; },
        } : {}) },
      );
      timing?.enter('result');
      if (currentRead && !currentRead()) {
        return textResult({ ok: false, errorCode: 'STALE_SNAPSHOT', data: { message: 'A newer window read superseded this result.' } }, true);
      }
      const data = name === 'get_window_state' && parsedData.include_accessibility_tree === false
        ? screenshotOnlyResult(driverResult) : driverResult;
      if (name === 'get_desktop_state' && isUnavailableDesktopObservation(data)) {
        return textResult({ ok: false, tool: name, errorCode: 'CUA_UNAVAILABLE', data,
          hint: 'No usable desktop capture was returned. Check status/permissions before taking fresh desktop state; do not reuse earlier coordinates.' }, true);
      }
      if (
        name === 'get_window_state' &&
        isUnavailableWindowObservation(data, parsedData)
      ) {
        invalidateWindowSnapshot(name, parsedData, sessionId);
        const desktop = await deps.describeDesktop?.().catch(() => undefined);
        const screenLocked = desktop?.screen_locked === true;
        const appControlDenied = isAppControlDenied(data);
        const recovery =
          !screenLocked && !appControlDenied &&
          (isWindowIdentityFailure(data) ||
            (typeof parsedData.pid === 'number' && typeof parsedData.window_id === 'number'))
            ? await rediscoverWindow(parsedData, { ...callContext, signal })
            : undefined;
        const unavailable = classifyUnavailableObservation(data, recovery, screenLocked, appControlDenied);
        return textResult(
          {
            ok: false,
            tool: name,
            errorCode: 'CUA_UNAVAILABLE',
            reason: unavailable.reason,
            hint: unavailable.hint,
            data,
            ...(recovery ? { recovery } : {}),
          },
          true,
        );
      }
      let outcome = computerResultOutcome(name, data);
      if (name !== 'get_window_state' && (!outcome.ok || isWindowIdentityFailure(data)) && isAppControlDenied(data)) {
        invalidateWindowSnapshot(name, parsedData, sessionId);
        return textResult({
          ok: false,
          tool: name,
          errorCode: outcome.errorCode ?? 'CUA_UNAVAILABLE',
          reason: 'app_control_not_allowed',
          data: { ...(data as Record<string, unknown>), next_step: 'check_permissions', hint: APP_CONTROL_DENIED_HINT },
        }, true);
      }
      const recovery =
        name !== "get_window_state" && isWindowIdentityFailure(data)
          ? await rediscoverWindow(parsedData, { ...callContext, signal })
          : undefined;
      const postcheck =
        !recovery &&
        !observe &&
        !dispatchOptions?.batchStep &&
        POSTCHECK_ACTION_TOOLS.has(name as ComputerMcpToolName) &&
        outcome.ok &&
        (postcondition || outcome.outcome?.status === "unknown")
          ? await checkActionState(parsedData, postcondition, {
              ...callContext,
              signal,
            })
          : undefined;
      const observation = observe && !recovery && outcome.ok && !signal?.aborted
        ? await readActionObservation()
        : undefined;
      if (postcondition && postcheck) {
        const checked = computerResultOutcome("verify_state", postcheck.data);
        const remaining = (data as { remaining_chars?: number } | null)
          ?.remaining_chars;
        if (postcheck.ok && !(typeof remaining === "number" && remaining > 0))
          outcome = checked;
        else if (!postcheck.ok) outcome = checked;
      }
      if (signal?.aborted)
        throw Object.assign(
          new Error("Computer Use cancelled during recovery"),
          { outcomeUnknown: !def.readOnly },
        );
      recordWindowCapture(name, parsedData, data, sessionId);
      const snapshotId = recovery
        ? undefined
        : recordWindowSnapshot(
            name as ComputerMcpToolName,
            parsedData,
            data,
            sessionId,
          );
      return textResult(
        {
          ...outcome,
          tool: name,
          ...(snapshotId ? { snapshot_id: snapshotId } : {}),
          data: withAttachedReadAdvice(
            withReturnedRefusalHint(
              name,
              parsedData,
              outcome.ok ? undefined : outcome.errorCode,
              normalizeInputFailureAdvice(
                name,
                outcome.ok ? undefined : outcome.errorCode,
                normalizePointerAdvice(name, normalizeBatchAdvice(
                  dispatchOptions?.retainReadElements ? data : withoutDuplicateElements(name, data),
                  dispatchOptions?.batchStep ? 'in_batch' : parsedData,
                )),
              ),
            ),
            observation?.ok === true
              ? observe?.include_accessibility_tree === false ? 'screenshot' : 'observation'
              : (postcheck as { reusable_snapshot?: unknown } | undefined)?.reusable_snapshot === true ? 'postcheck' : undefined,
          ),
          ...(recovery ? { recovery } : {}),
          ...(postcheck ? { postcheck } : {}),
          ...(observation ? { observation } : {}),
        },
        !outcome.ok,
        outcome.ok ? png : undefined,
      );
    } catch (err) {
      dispatchOptions?.windowReadTiming?.enter('result');
      const errorCode = signal?.aborted
        ? "REQUEST_CANCELLED"
        : typeof (err as { code?: unknown })?.code === "string"
          ? (err as { code: ComputerToolErrorCode }).code
          : "COMPUTER_DRIVER_ERROR";
      if (currentRead && !currentRead()) {
        return textResult({ ok: false, errorCode: 'STALE_SNAPSHOT', data: { message: 'A newer window read superseded this result.' } }, true);
      }
      const windowUnresolved = isWindowIdentityFailure(err);
      const appControlDenied = !signal?.aborted && isAppControlDenied(err);
      invalidateWindowSnapshot(name, parsedData, sessionId);
      if (
        (windowUnresolved ||
          signal?.aborted ||
          (err as { outcomeUnknown?: boolean })?.outcomeUnknown) &&
        typeof parsedData.pid === "number" &&
        typeof parsedData.window_id === "number"
      ) {
        snapshotTracker.invalidate(
          sessionId,
          parsedData.pid,
          parsedData.window_id,
        );
      }
      const recovery =
        windowUnresolved && !signal?.aborted && !appControlDenied
          ? await rediscoverWindow(parsedData, { ...callContext, signal })
          : undefined;
      const unresolvedReason = recovery
        ? classifyUnavailableObservation(
            undefined,
            recovery,
            (await deps.describeDesktop?.().catch(() => undefined))?.screen_locked === true,
            false,
          )
        : appControlDenied
          ? { reason: 'app_control_not_allowed' as const, hint: APP_CONTROL_DENIED_HINT }
          : undefined;
      const shouldObserveUnknownAction =
        !recovery &&
        !appControlDenied &&
        !signal?.aborted &&
        errorCode !== "REQUEST_CANCELLED" &&
        POSTCHECK_ACTION_TOOLS.has(name as ComputerMcpToolName) &&
        (err as { outcomeUnknown?: boolean })?.outcomeUnknown;
      const observation = observe && shouldObserveUnknownAction
        ? await readActionObservation()
        : undefined;
      const postcheck = !observe && !dispatchOptions?.batchStep && shouldObserveUnknownAction
        ? await checkActionState(parsedData, postcondition, {
            ...callContext,
            signal,
          })
        : undefined;
      const installedDiscovery =
        name === "launch_app" &&
        !signal?.aborted &&
        !appControlDenied &&
        isAppNameResolutionFailure(parsedData, err)
          ? await readForRecovery(
              deps,
              "list_apps",
              {},
              { ...callContext, signal },
            )
          : undefined;
      const bundleId = installedDiscovery?.ok
        ? exactInstalledAppBundle(
            parsedData.name as string,
            installedDiscovery.data,
          )
        : undefined;
      if (bundleId && !signal?.aborted) {
        try {
          const data = await callComputerTool(
            deps,
            "launch_app",
            { ...parsedData, bundle_id: bundleId },
            { ...callContext, signal },
          );
          if (signal?.aborted)
            throw Object.assign(new Error("Application launch cancelled"), {
              code: "REQUEST_CANCELLED",
              outcomeUnknown: true,
            });
          const outcome = computerResultOutcome("launch_app", data);
          return textResult(
            {
              ...outcome,
              tool: name,
              data,
              recovery: {
                resolved_bundle_id: bundleId,
                discovery: installedDiscovery,
              },
            },
            !outcome.ok,
          );
        } catch (launchError) {
          return textResult(
            {
              ok: false,
              errorCode:
                typeof (launchError as { code?: unknown })?.code === "string"
                  ? (launchError as { code: ComputerToolErrorCode }).code
                  : "COMPUTER_DRIVER_ERROR",
              data: {
                message:
                  launchError instanceof Error
                    ? launchError.message
                    : String(launchError),
                ...((launchError as { outcomeUnknown?: boolean })
                  ?.outcomeUnknown
                  ? { outcome_unknown: true }
                  : {}),
              },
              recovery: {
                original_error:
                  err instanceof Error ? err.message : String(err),
                discovery: installedDiscovery,
                resolved_bundle_id: bundleId,
                retry_exhausted: true,
              },
            },
            true,
          );
        }
      }
      const appDiscovery =
        name === "launch_app" &&
        !signal?.aborted &&
        !appControlDenied &&
        canLocateRunningApp(parsedData, err)
          ? await readForRecovery(
              deps,
              "list_windows",
              withSessionArg("list_windows", {}, sessionId),
              { ...callContext, signal },
            )
          : undefined;
      const located = appDiscovery?.ok
        ? exactRunningApp(parsedData.name as string, appDiscovery.data)
        : undefined;
      if (located && !signal?.aborted) {
        return textResult({
          ok: true,
          tool: name,
          data: {
            ...located,
            windows: located.windows.map(compactWindowEntry),
            located: true,
            launched: false,
            source: "running_windows",
          },
          recovery: {
            original_error: {
              code: errorCode,
              message: err instanceof Error ? err.message : String(err),
            },
            discovery: compactWindowDiscovery(appDiscovery),
          },
        });
      }
      return textResult(
        {
          ok: false,
          errorCode,
          ...(unresolvedReason ? { reason: unresolvedReason.reason } : {}),
          ...(recovery ? { recovery } : {}),
          ...(postcheck ? { postcheck } : {}),
          ...(observation ? { observation } : {}),
          ...(appDiscovery || installedDiscovery
            ? {
                recovery: {
                  discovery: compactWindowDiscovery(appDiscovery),
                  installed_discovery: installedDiscovery,
                  next_step: "choose_application",
                  target_selected: false,
                },
              }
            : {}),
          data: normalizeInputFailureAdvice(name, errorCode, {
            message: err instanceof Error ? err.message : String(err),
            ...((err as { inputProgress?: unknown })?.inputProgress
              ? { input_progress: (err as { inputProgress: unknown }).inputProgress }
              : {}),
            ...((err as { outcomeUnknown?: boolean })?.outcomeUnknown
              ? { outcome_unknown: true, next_step: "fresh_state" }
              : {}),
            ...(appControlDenied
              ? { next_step: "check_permissions", hint: APP_CONTROL_DENIED_HINT }
              : windowUnresolved
              ? {
                  next_step: "list_windows",
                  hint: unresolvedReason?.hint
                    ?? "Rediscover the target PID/window, then take fresh get_window_state before acting. Do not reuse old element references or automatically switch to a similar window.",
                }
              : withRefusalHint(name, parsedData, errorCode, err instanceof Error ? err.message : String(err))),
          }),
        },
        true,
        observation?.ok === true ? png : undefined,
      );
    }
  }

  async function rediscoverWindow(
    args: Record<string, unknown>,
    context: ComputerMcpCallContext,
  ) {
    if (typeof args.pid === "number" && typeof args.window_id === "number") {
      snapshotTracker.invalidate(context.sessionId, args.pid, args.window_id);
    }
    const discovery = await readForRecovery(
      deps,
      "list_windows",
      withSessionArg("list_windows", {}, context.sessionId),
      context,
    );
    return {
      requested_target: { pid: args.pid, window_id: args.window_id },
      discovery: compactWindowDiscovery(discovery),
      target_selected: false,
      next_step: "get_window_state",
    };
  }

  function classifyUnavailableObservation(
    data: unknown,
    recovery: { requested_target: { window_id?: unknown } ; discovery: { ok: boolean; data?: unknown } } | undefined,
    screenLocked: boolean,
    appControlDenied: boolean,
  ): { reason: 'screen_locked' | 'app_control_not_allowed' | 'window_not_on_screen' | 'window_gone' | 'driver_error'; hint: string } {
    if (screenLocked) {
      return {
        reason: 'screen_locked',
        hint: 'The screen is locked, so no window can be observed or operated. Do not retry in a loop: tell the person this step needs the screen unlocked, then call get_window_state again after they unlock.',
      };
    }
    if (appControlDenied) {
      return { reason: 'app_control_not_allowed', hint: APP_CONTROL_DENIED_HINT };
    }
    const windows = recovery?.discovery.ok && recovery.discovery.data && typeof recovery.discovery.data === 'object'
      ? (recovery.discovery.data as { windows?: unknown }).windows
      : undefined;
    if (Array.isArray(windows) && recovery) {
      const target = windows.find((window) =>
        window && typeof window === 'object' && (window as { window_id?: unknown }).window_id === recovery.requested_target.window_id);
      if (!target) {
        return {
          reason: 'window_gone',
          hint: 'The requested window no longer exists (closed, or the app restarted with new ids). Do not reuse earlier snapshot IDs, element indices or coordinates. Pick the target again from recovery.discovery and read it fresh; do not silently switch to a similar window.',
        };
      }
      if ((target as { is_on_screen?: unknown }).is_on_screen === false) {
        return {
          reason: 'window_not_on_screen',
          hint: 'The window exists but is not on screen (minimized, on another Space, or a background window that has not been redrawn). Reading it will keep failing until it is shown; a foreground action on it or asking the person to bring it up is required. Do not reuse earlier snapshot IDs or coordinates.',
        };
      }
    }
    const degraded = data && typeof data === 'object' ? (data as { degraded_reason?: unknown; screenshot_error?: unknown }) : undefined;
    const detail = [degraded?.degraded_reason, degraded?.screenshot_error].filter((value) => typeof value === 'string').join('; ');
    return {
      reason: 'driver_error',
      hint: `The window observation failed${detail ? ` (${detail})` : ''}. Do not reuse earlier snapshot IDs, element indices or coordinates. Check status/check_permissions and refresh list_windows for the target; after the window or capture state recovers, call get_window_state again. Repeated capture failure requires recovery before further actions.`,
    };
  }

  async function checkActionState(
    args: Record<string, unknown>,
    postcondition: unknown,
    context: ComputerMcpCallContext,
  ) {
    if (typeof args.pid !== "number" || typeof args.window_id !== "number") {
      return readForRecovery(
        deps,
        "list_windows",
        withSessionArg("list_windows", { pid: args.pid }, context.sessionId),
        context,
      );
    }
    const scope = snapshotTracker.observationScope(context.sessionId, args.pid, args.window_id);
    const baseline = postcondition
      ? undefined
      : snapshotTracker.latestObservation(context.sessionId, args.pid, args.window_id);
    const currentRead = getSnapshotTracker().beginRead(context.sessionId, args.pid, args.window_id);
    const tool = postcondition ? "verify_state" : "get_window_state";
    const readArgs = {
      pid: args.pid,
      window_id: args.window_id,
      ...(postcondition
        ? {
            expect: postcondition,
            timeout_ms: 1500,
            stable_samples: 2,
            include_screenshot: false,
          }
        : {
            ...scope,
            include_screenshot: false,
            tree_format: "markdown",
            ...(baseline?.driverSnapshotId
              ? { since: baseline.driverSnapshotId }
              : scope ? { since: 'latest' } : {}),
          }),
    };
    const read = await readForRecovery(
      deps,
      tool,
      withSessionArg(tool, readArgs, context.sessionId),
      context,
    );
    if (tool === "get_window_state" && read.ok) {
      if (isUnavailableWindowObservation(read.data, readArgs))
        return { ...read, ok: false };
      const data = read.data && typeof read.data === 'object' && !Array.isArray(read.data)
        ? read.data as Record<string, unknown>
        : undefined;
      const { snapshot_id: _snapshotId, elements: _elements, ...evidence } = data ?? {};
      const carried = data && baseline?.driverSnapshotId
        ? carriedSnapshotId(data, baseline.driverSnapshotId)
        : undefined;
      const snapshotId = carried && baseline && currentRead()
        ? snapshotTracker.carryForward(context.sessionId, baseline.snapshotId, carried)
        : undefined;
      if (snapshotId && carried) {
        const unchanged = data?.since_status === 'no_change';
        const reuseHint = unchanged
          ? `Nothing in the observed rows changed after this action. Changes in selection or focus may not be visible here; check before repeating input. Rows keep their [N].`
          : 'Only row values changed; every row keeps its [N].';
        return {
          ...read,
          data: { ...evidence, snapshot_id: carried },
          snapshot_id: snapshotId,
          reusable_snapshot: true,
          ...(unchanged ? { no_visible_change: true } : {}),
          hint: `${reuseHint} For non-text actions, use snapshot_id ${snapshotId} with element_index, or element_token ${carried}:N. Before sending text to an element, call get_window_state for a fresh observation.`,
        };
      }
      if (typeof evidence.tree_diff === 'string') {
        evidence.tree_diff = evidence.tree_diff.replace(/[ \t]*Use element_tokens\b[^\n]*/, '');
      }
      return {
        ...read,
        data: data ? evidence : read.data,
        reusable_snapshot: false,
        next_step: "get_window_state",
        hint: "Post-action evidence only: the row structure changed or a stable diff was unavailable. Pass observe:{} on the action or call get_window_state for fresh element tokens.",
      };
    }
    return read;
  }

  function carriedSnapshotId(data: Record<string, unknown>, since: string): string | undefined {
    const snapshotId = data.snapshot_id;
    if (data.since !== since || typeof snapshotId !== 'string' || snapshotId.length === 0) return undefined;
    if (data.since_status === 'no_change') return snapshotId;
    if (data.since_status !== 'diff' || typeof data.tree_diff !== 'string') return undefined;
    const counts = data.diff_counts as Record<string, unknown> | undefined;
    if (counts?.added !== 0 || counts.removed !== 0 || /^[ \t]*(?:reindexed:|[+-][ \t])/m.test(data.tree_diff)) return undefined;
    return snapshotId;
  }

  function windowCaptureKey(args: Record<string, unknown>, sessionId: string | undefined): string {
    return JSON.stringify([sessionId ?? '', args.pid, args.window_id]);
  }

  function recordWindowCapture(name: string, args: Record<string, unknown>, data: unknown, sessionId: string | undefined): void {
    const captureId = name === 'get_window_state' && data && typeof data === 'object'
      ? (data as { capture_id?: unknown }).capture_id : undefined;
    if (typeof captureId !== 'string' || !captureId) return;
    const key = windowCaptureKey(args, sessionId);
    windowCaptureIds.delete(key);
    windowCaptureIds.set(key, captureId);
    const oldest = windowCaptureIds.keys().next().value;
    if (windowCaptureIds.size > MAX_TRACKED_WINDOW_CAPTURES && oldest !== undefined) windowCaptureIds.delete(oldest);
  }

  function dropLatestWindowCaptureId(name: string, args: Record<string, unknown>, sessionId: string | undefined): void {
    if ((name === 'click' || name === 'drag') && args.target === undefined && args.capture_id !== undefined
      && args.capture_id === windowCaptureIds.get(windowCaptureKey(args, sessionId))) {
      delete args.capture_id;
    }
  }

  function invalidateWindowSnapshot(
    name: string,
    args: Record<string, unknown>,
    sessionId: string | undefined,
  ): void {
    if (
      name === 'get_window_state' &&
      typeof args.pid === 'number' &&
      typeof args.window_id === 'number'
    ) {
      snapshotTracker.invalidate(sessionId, args.pid, args.window_id);
    }
  }

  function trajectoryValidationFailedResult(message: string, turn?: string) {
    return textResult(
      {
        ok: false,
        errorCode: 'TRAJECTORY_VALIDATION_FAILED',
        data: {
          message,
          ...(turn ? { turn } : {}),
        },
      },
      true,
    );
  }

  function replayCancelledResult() {
    return textResult(
      {
        ok: false,
        errorCode: 'REQUEST_CANCELLED',
        data: { message: 'Trajectory replay stopped because the request was cancelled.' },
      },
      true,
    );
  }

  function replayBudgetExceededResult() {
    return textResult(
      {
        ok: false,
        errorCode: 'REPLAY_BUDGET_EXCEEDED',
        data: { message: 'Trajectory replay exceeded Cindy\'s bounded execution budget.' },
      },
      true,
    );
  }

  async function readBoundedReplayAction(
    actionFile: Awaited<ReturnType<typeof fs.open>>,
    signal?: AbortSignal,
  ): Promise<{ text: string; bytes: number }> {
    const chunks: Buffer[] = [];
    let position = 0;
    while (position <= MAX_REPLAY_ACTION_BYTES) {
      if (signal?.aborted) throw new DOMException('Replay cancelled', 'AbortError');
      const remaining = MAX_REPLAY_ACTION_BYTES + 1 - position;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await actionFile.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (position > MAX_REPLAY_ACTION_BYTES) {
      throw new Error('Recorded action exceeds the per-action byte limit.');
    }
    return {
      text: Buffer.concat(chunks, position).toString('utf8'),
      bytes: position,
    };
  }

  async function waitForReplayDelay(delayMs: number, signal?: AbortSignal): Promise<boolean> {
    if (delayMs <= 0) return signal?.aborted !== true;
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve(true);
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function prepareReplayTrajectory(
    parsedData: Record<string, unknown>,
    signal: AbortSignal | undefined,
    authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>,
  ): Promise<ReplayTrajectoryPreparation> {
    const directory = parsedData.dir;
    const workingDir = options.getSessionContext?.().workingDir ?? '';
    if (typeof directory !== 'string' || !workingDir) {
      return {
        error: trajectoryValidationFailedResult(
          'Cindy could not safely resolve the trajectory directory.',
        ),
      };
    }

    let workingRoot: string;
    let trajectoryRoot: string;
    const candidates: string[] = [];
    try {
      workingRoot = await fs.realpath(workingDir);
      trajectoryRoot = await fs.realpath(directory);
      const authorizedRoot = authorizedDirPath(authorizedOutsidePaths);
      if (authorizedRoot) {
        const rebound = await replayDirGrantStillBound(workingDir, authorizedOutsidePaths);
        if (rebound) return { error: rebound };
        if (!isInsideDir(authorizedRoot, trajectoryRoot)) {
          throw new PathBoundaryError('回放目录不再匹配已授权路径');
        }
      } else {
        await resolvePathInsideRoot(workingRoot, trajectoryRoot);
      }

      let entryCount = 0;
      const trajectoryDirectory = await fs.opendir(trajectoryRoot);
      for await (const entry of trajectoryDirectory) {
        if (signal?.aborted) return { error: replayCancelledResult() };
        entryCount += 1;
        if (entryCount > MAX_REPLAY_DIRECTORY_ENTRIES) {
          return {
            error: trajectoryValidationFailedResult(
              `Trajectory directory exceeds the ${MAX_REPLAY_DIRECTORY_ENTRIES}-entry safety limit.`,
            ),
          };
        }
        if (!entry.name.startsWith('turn-')) continue;
        candidates.push(entry.name);
        if (candidates.length > MAX_REPLAY_TURNS) {
          return {
            error: trajectoryValidationFailedResult(
              `Trajectory exceeds the ${MAX_REPLAY_TURNS}-turn safety limit.`,
            ),
          };
        }
      }
      candidates.sort();
    } catch (error) {
      if (signal?.aborted) return { error: replayCancelledResult() };
      deps.logger?.warn('failed to inspect Computer Use trajectory directory', {
        directory,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        error: trajectoryValidationFailedResult(
          'Cindy could not read the trajectory directory before replay.',
        ),
      };
    }

    const actions: ReplayTrajectoryAction[] = [];
    let totalActionBytes = 0;
    for (const turn of candidates) {
      try {
        if (signal?.aborted) return { error: replayCancelledResult() };
        const rebound = await replayDirGrantStillBound(workingDir, authorizedOutsidePaths);
        if (rebound) return { error: rebound };
        const turnPath = await resolveReplayBoundPath(
          workingRoot,
          path.join(trajectoryRoot, turn),
          authorizedDirPath(authorizedOutsidePaths),
        );
        if (!(await fs.lstat(turnPath)).isDirectory()) {
          return {
            error: trajectoryValidationFailedResult(
              'Recorded turn must be a real directory, not a file or symbolic link.',
              turn,
            ),
          };
        }

        const actionPath = await resolveReplayBoundPath(
          workingRoot,
          path.join(turnPath, 'action.json'),
          authorizedDirPath(authorizedOutsidePaths),
        );
        if ((await fs.lstat(actionPath)).isSymbolicLink()) {
          return {
            error: trajectoryValidationFailedResult(
              'Recorded action must be a real file, not a symbolic link.',
              turn,
            ),
          };
        }
        const canonicalActionPath = await fs.realpath(actionPath);
        await resolveReplayBoundPath(
          workingRoot,
          canonicalActionPath,
          authorizedDirPath(authorizedOutsidePaths),
        );
        const actionFile = await fs.open(actionPath, REGULAR_FILE_READ_FLAGS);
        let actionText: string;
        try {
          const stat = await actionFile.stat();
          if (!stat.isFile() || stat.size > MAX_REPLAY_ACTION_BYTES) {
            return {
              error: trajectoryValidationFailedResult(
                'The recorded action is not a bounded regular JSON file.',
                turn,
              ),
            };
          }
          const currentCanonicalPath = await fs.realpath(actionPath);
          await resolveReplayBoundPath(
            workingRoot,
            currentCanonicalPath,
            authorizedDirPath(authorizedOutsidePaths),
          );
          const currentStat = await fs.stat(currentCanonicalPath);
          if (currentStat.dev !== stat.dev || currentStat.ino !== stat.ino) {
            return {
              error: trajectoryValidationFailedResult(
                'The recorded action changed while Cindy was opening it.',
                turn,
              ),
            };
          }
          const boundedAction = await readBoundedReplayAction(actionFile, signal);
          totalActionBytes += boundedAction.bytes;
          if (totalActionBytes > MAX_REPLAY_TOTAL_ACTION_BYTES) {
            return {
              error: trajectoryValidationFailedResult(
                `Trajectory exceeds the ${MAX_REPLAY_TOTAL_ACTION_BYTES}-byte aggregate safety limit.`,
                turn,
              ),
            };
          }
          actionText = boundedAction.text;
        } finally {
          await actionFile.close();
        }

        const rawAction: unknown = JSON.parse(actionText);
        if (!rawAction || typeof rawAction !== 'object' || Array.isArray(rawAction)) {
          return {
            error: trajectoryValidationFailedResult(
              'The recorded action must be a JSON object.',
              turn,
            ),
          };
        }
        const action = rawAction as Record<string, unknown>;
        const recorded = recordedClickAction(action.tool, action.arguments);
        const tool = recorded.tool;
        if (typeof tool !== 'string' || tool === 'replay_trajectory' || tool === 'run_steps') {
          return {
            error: trajectoryValidationFailedResult(
              'Nested batch or trajectory replay actions are not allowed.',
              turn,
            ),
          };
        }
        const definition = getComputerTool(tool);
        if (!definition) {
          return {
            error: trajectoryValidationFailedResult(
              `Recorded tool ${tool} is not exposed by this Cindy version.`,
              turn,
            ),
          };
        }
        const toolName = tool as ComputerMcpToolName;
        const rawArgs = recorded.args ?? {};
        if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
          return {
            error: trajectoryValidationFailedResult(
              'Recorded tool arguments must be a JSON object.',
              turn,
            ),
          };
        }
        const normalized = normalizeCompatibilityArgs(tool, rawArgs as Record<string, unknown>);
        if (normalized.conflict) {
          return {
            error: trajectoryValidationFailedResult(
              `Recorded tool ${tool} contains conflicting compatibility arguments.`,
              turn,
            ),
          };
        }
        ensureZodDefaultLocale();
        const parsed = z.object(definition.inputShape).strict().safeParse(normalized.args);
        if (!parsed.success) {
          return {
            error: trajectoryValidationFailedResult(
              `Recorded tool ${tool} does not match the current Cindy schema.`,
              turn,
            ),
          };
        }
        const args = parsed.data as Record<string, unknown>;
        const captureError = normalizeWindowCapture(toolName, args);
        if (captureError) return { error: trajectoryValidationFailedResult(captureError, turn) };
        const nestedGrants = new Map<string, AuthorizedOutsidePath>();
        const nestedPathError = await guardPathArgs(toolName, args, workingRoot, nestedGrants);
        if (nestedPathError) return { error: nestedPathError };
        actions.push({ turn, tool: toolName, args, authorizedOutsidePaths: nestedGrants });
      } catch (error) {
        if (signal?.aborted) return { error: replayCancelledResult() };
        deps.logger?.warn('failed to validate Computer Use trajectory action', {
          directory,
          turn,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          error: trajectoryValidationFailedResult(
            'Cindy could not safely validate this recorded action.',
            turn,
          ),
        };
      }
    }

    if (actions.length === 0) {
      return {
        error: trajectoryValidationFailedResult(
          'No replayable turn directories were found in the trajectory.',
        ),
      };
    }
    const delayMs = typeof parsedData.delay_ms === 'number' ? parsedData.delay_ms : 500;
    if (delayMs * Math.max(actions.length - 1, 0) > MAX_REPLAY_TOTAL_DELAY_MS) {
      return {
        error: trajectoryValidationFailedResult(
          `Trajectory exceeds the ${MAX_REPLAY_TOTAL_DELAY_MS}-millisecond aggregate delay limit.`,
        ),
      };
    }
    return {
      directory,
      workingRoot,
      actions,
      delayMs,
      stopOnError: parsedData.stop_on_error !== false,
    };
  }

  function serializeReplaySummaryValue(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return String(value);
    }
  }

  function replayResultSummary(result: ComputerMcpTextResult, maxChars: number): string {
    const payload = result.value;
    let summary: string | undefined;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const envelope = payload as Record<string, unknown>;
      const data = envelope.data;
      if (envelope.ok === true && Object.hasOwn(envelope, 'data')) {
        summary = serializeReplaySummaryValue(data);
      } else if (typeof envelope.errorCode === 'string') {
        const message = data && typeof data === 'object' && !Array.isArray(data)
          ? (data as Record<string, unknown>).message
          : undefined;
        if (envelope.errorCode === 'COMPUTER_DRIVER_ERROR' && typeof message === 'string') {
          summary = message;
        } else {
          summary = typeof message === 'string'
            ? `${envelope.errorCode}: ${message}`
            : envelope.errorCode;
        }
      }
    }
    summary ??= serializeReplaySummaryValue(payload);
    if (summary.length <= maxChars) return summary;
    if (maxChars <= 1) return summary.slice(0, maxChars);
    return `${summary.slice(0, maxChars - 1)}…`;
  }

  async function resolveRunStepsWindow(
    app: string,
    windowFilter: string | undefined,
    topSession: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<
    | { ok: true; pid: number; window_id: number }
    | { ok: false; result: ComputerMcpTextResult }
  > {
    if (signal?.aborted) {
      return {
        ok: false,
        result: textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'REQUEST_CANCELLED',
          outcome: { status: 'failed', next_step: 'fresh_state' },
          data: { attempted: 0, succeeded: 0, failed: 0, message: 'Batch stopped because the request was cancelled.' },
        }, true),
      };
    }
    const listed = await handleCallTool('list_windows', {
      ...(topSession !== undefined ? { session: topSession } : {}),
    }, signal);
    if (signal?.aborted) {
      return {
        ok: false,
        result: textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'REQUEST_CANCELLED',
          outcome: { status: 'failed', next_step: 'fresh_state' },
          data: { attempted: 0, succeeded: 0, failed: 0, message: 'Batch stopped because the request was cancelled.' },
        }, true),
      };
    }
    const payload = listed.value as {
      ok?: boolean;
      errorCode?: string;
      message?: string;
      data?: unknown;
    };
    const data = isObjectRecord(payload?.data) ? payload.data : undefined;
    const nested = data && isObjectRecord(data.data) ? data.data : undefined;
    const windows = Array.isArray(data?.windows)
      ? data.windows
      : nested && Array.isArray(nested.windows)
        ? nested.windows
        : undefined;
    if (listed.isError === true || payload?.ok === false || !windows) {
      const errorCode = (typeof payload?.errorCode === 'string' ? payload.errorCode : 'COMPUTER_DRIVER_ERROR') as ComputerToolErrorCode;
      const message = typeof data?.message === 'string'
        ? data.message
        : typeof payload?.message === 'string'
          ? payload.message
          : 'Could not list windows to resolve the target app; nothing was dispatched.';
      return {
        ok: false,
        result: textResult({
          ok: false,
          tool: 'run_steps',
          errorCode,
          data: { tool: 'run_steps', requested_app: app, message },
        }, true),
      };
    }
    const appName = app.trim().toLowerCase();
    const titleNeedle = windowFilter?.trim().toLowerCase();
    const matches = windows
      .filter((entry): entry is Record<string, unknown> => isObjectRecord(entry))
      .filter((entry) => {
        if (!runStepsWindowMatchesApp(entry, appName)) return false;
        if (titleNeedle !== undefined && titleNeedle.length > 0) {
          return typeof entry.title === 'string' && entry.title.toLowerCase().includes(titleNeedle);
        }
        return true;
      });
    const candidates = matches.map(runStepsWindowCandidate);
    const requested = `app ${JSON.stringify(app)}${windowFilter !== undefined ? ` and window title containing ${JSON.stringify(windowFilter)}` : ''}`;
    if (matches.length !== 1) {
      const message = matches.length === 0
        ? `No window matched ${requested}. Nothing was dispatched.`
        : `Multiple windows (${matches.length}) matched ${requested}. Pass a more specific window title or pid and window_id. Nothing was dispatched.`;
      return {
        ok: false,
        result: textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: {
            tool: 'run_steps',
            message,
            candidates,
            hint: 'Use list_windows to inspect pid, window_id, app_name and title, then pass either pid/window_id or a narrower app and window title.',
          },
        }, true),
      };
    }
    const match = matches[0]!;
    const pid = typeof match.pid === 'number' && Number.isInteger(match.pid) && match.pid > 0
      ? match.pid
      : undefined;
    const windowId = typeof match.window_id === 'number' && Number.isInteger(match.window_id) && match.window_id >= 0
      ? match.window_id
      : undefined;
    if (pid === undefined || windowId === undefined) {
      return {
        ok: false,
        result: textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: {
            tool: 'run_steps',
            message: 'The matching window did not include a usable pid and window_id. Nothing was dispatched.',
            candidates,
          },
        }, true),
      };
    }
    return { ok: true, pid, window_id: windowId };
  }

  async function resolveRunStepsElement(
    args: Record<string, unknown>,
    pid: number,
    windowId: number,
    topSession: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<
    | { ok: true; args: Record<string, unknown> }
    | {
        ok: false;
        aborted?: boolean;
        errorCode: ComputerToolErrorCode;
        message: string;
        hint?: string;
        candidates: unknown[];
      }
  > {
    const role = typeof args.role === 'string' ? args.role : undefined;
    const name = typeof args.name === 'string' ? args.name : undefined;
    const nth = typeof args.nth === 'number' ? args.nth : undefined;
    const deadline = Date.now() + RUN_STEPS_ELEMENT_WAIT_MS;
    const locator = [
      role !== undefined ? `role ${JSON.stringify(role)}` : '',
      name !== undefined ? `name ${JSON.stringify(name)}` : '',
    ].filter(Boolean).join(' and ');
    while (true) {
      if (signal?.aborted) {
        return {
          ok: false,
          aborted: true,
          errorCode: 'REQUEST_CANCELLED',
          message: 'Batch stopped because the request was cancelled.',
          candidates: [],
        };
      }
      const read = await handleCallTool('get_window_state', {
        pid,
        window_id: windowId,
        include_screenshot: false,
        ...(topSession !== undefined ? { session: topSession } : {}),
      }, signal, { retainReadElements: true });
      if (signal?.aborted) {
        return {
          ok: false,
          aborted: true,
          errorCode: 'REQUEST_CANCELLED',
          message: 'Batch stopped because the request was cancelled.',
          candidates: [],
        };
      }
      const payload = read.value as {
        ok?: boolean;
        errorCode?: string;
        message?: string;
        snapshot_id?: unknown;
        data?: unknown;
      };
      const data = isObjectRecord(payload?.data) ? payload.data : undefined;
      if (read.isError === true || payload?.ok === false) {
        const errorCode = (typeof payload?.errorCode === 'string' ? payload.errorCode : 'CUA_UNAVAILABLE') as ComputerToolErrorCode;
        const message = typeof data?.message === 'string'
          ? data.message
          : typeof payload?.message === 'string'
            ? payload.message
            : '';
        return {
          ok: false,
          errorCode,
          message: message || 'Could not read the target window to locate the element; nothing was dispatched.',
          candidates: [],
        };
      }
      const elements = Array.isArray(data?.elements)
        ? data.elements.filter((element): element is Record<string, unknown> => isObjectRecord(element))
        : [];
      const matches = elements.filter((element) => {
        if (role !== undefined && element.role !== role) return false;
        if (name !== undefined) {
          const names = [element.label, element.name, element.title]
            .filter((value): value is string => typeof value === 'string');
          if (!names.includes(name)) return false;
        }
        return typeof element.element_token === 'string' || typeof element.element_index === 'number';
      });
      if (matches.length > 0) {
        const candidates = matches.map(runStepsElementCandidate);
        if (nth === undefined && matches.length > 1) {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            message: `Multiple elements (${matches.length}) matched ${locator}. Nothing was dispatched for this step; pass nth from 0 to choose one.`,
            hint: 'Add nth (zero-based) or use the fresh element_token/element_index from the latest get_window_state.',
            candidates,
          };
        }
        if (nth !== undefined && nth >= matches.length) {
          return {
            ok: false,
            errorCode: 'INVALID_ARGS',
            message: `nth ${nth} is out of range: only ${matches.length} element(s) matched ${locator}. Nothing was dispatched for this step.`,
            hint: 'Choose nth between 0 and the candidate count minus one, or use a fresh element_token/element_index.',
            candidates,
          };
        }
        const hit = nth === undefined ? matches[0]! : matches[nth]!;
        const snapshotId = typeof payload?.snapshot_id === 'string' ? payload.snapshot_id : undefined;
        if (!snapshotId) {
          return {
            ok: false,
            errorCode: 'STALE_SNAPSHOT',
            message: 'The window read did not produce a fresh snapshot, so nothing was dispatched for this step.',
            hint: 'Call get_window_state to read the window again before acting.',
            candidates,
          };
        }
        const resolved: Record<string, unknown> = { ...args };
        delete resolved.role;
        delete resolved.name;
        delete resolved.nth;
        if (typeof hit.element_token === 'string' && hit.element_token.length > 0) {
          resolved.element_token = hit.element_token;
        } else {
          resolved.element_index = hit.element_index;
        }
        resolved.snapshot_id = snapshotId;
        return { ok: true, args: resolved };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          ok: false,
          errorCode: 'ELEMENT_NOT_FOUND',
          message: `No element matched ${locator} within 3 seconds. Nothing was dispatched for this step.`,
          hint: 'Call get_window_state to inspect the current elements, then retry with a fresh element_token/element_index or role/name.',
          candidates: [],
        };
      }
      const waited = await waitForReplayDelay(Math.min(RUN_STEPS_ELEMENT_WAIT_INTERVAL_MS, remaining), signal);
      if (!waited) {
        return {
          ok: false,
          aborted: true,
          errorCode: 'REQUEST_CANCELLED',
          message: 'Batch stopped because the request was cancelled.',
          candidates: [],
        };
      }
    }
  }

  async function runStepsWithGuards(
    parsedData: Record<string, unknown>,
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    dispatchOptions: ComputerDispatchOptions | undefined,
  ): Promise<ComputerMcpTextResult> {
    const rawSteps = parsedData.steps as unknown[];
    const delayMs = typeof parsedData.delay_ms === 'number' ? parsedData.delay_ms : 0;
    const observe = parsedData.observe as Record<string, unknown> | undefined;
    const topSession = typeof parsedData.session === 'string' ? parsedData.session : undefined;
    const topSessionGoal = typeof parsedData.session_goal === 'string' ? parsedData.session_goal : undefined;

    const hasApp = parsedData.app !== undefined;
    const hasPid = parsedData.pid !== undefined;
    const hasWindowId = parsedData.window_id !== undefined;
    let pid: number;
    let windowId: number;
    if (hasApp) {
      if (typeof parsedData.app !== 'string' || parsedData.app.trim().length === 0) {
        return textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: { tool: 'run_steps', message: 'app must be a non-empty process_name or app_name.' },
        }, true);
      }
      if (hasPid || hasWindowId) {
        return textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: { tool: 'run_steps', message: 'Use either pid and window_id, or app with an optional window title substring, not both.' },
        }, true);
      }
      if (parsedData.window !== undefined && (typeof parsedData.window !== 'string' || parsedData.window.trim().length === 0)) {
        return textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: { tool: 'run_steps', message: 'window must be a non-empty title substring.' },
        }, true);
      }
      const resolvedTarget = await resolveRunStepsWindow(
        parsedData.app,
        typeof parsedData.window === 'string' ? parsedData.window : undefined,
        topSession,
        signal,
      );
      if (!resolvedTarget.ok) return resolvedTarget.result;
      pid = resolvedTarget.pid;
      windowId = resolvedTarget.window_id;
    } else {
      if (parsedData.window !== undefined) {
        return textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: { tool: 'run_steps', message: 'window can only be used with app.' },
        }, true);
      }
      if (typeof parsedData.pid !== 'number' || typeof parsedData.window_id !== 'number') {
        return textResult({
          ok: false,
          tool: 'run_steps',
          errorCode: 'INVALID_ARGS',
          data: { tool: 'run_steps', message: 'Provide pid and window_id, or app with an optional window title substring.' },
        }, true);
      }
      pid = parsedData.pid;
      windowId = parsedData.window_id;
    }

    const preparedSteps: Array<{ tool: ComputerMcpToolName; args: Record<string, unknown>; nameLocated: boolean }> = [];
    for (const [index, rawStep] of rawSteps.entries()) {
      const normalizedStep = normalizeRunStep(rawStep);
      if (!normalizedStep.ok) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: { tool: 'run_steps', step: index, message: normalizedStep.message },
          },
          true,
        );
      }
      const step = normalizedStep.step;
      const stepDef = RUN_STEPS_ALLOWED_TOOLS.includes(step.tool as (typeof RUN_STEPS_ALLOWED_TOOLS)[number])
        ? getComputerTool(step.tool)
        : undefined;
      if (!stepDef) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: { tool: 'run_steps', step: index, message: `Unsupported step tool ${step.tool}.` },
          },
          true,
        );
      }
      const stepTool = step.tool as ComputerMcpToolName;
      const stepRawArgs = step.args;
      if ('target' in stepRawArgs && stepRawArgs.target !== undefined) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              message: 'run_steps only executes window-scoped actions and cannot specify target.',
            },
          },
          true,
        );
      }
      if ('observe' in stepRawArgs && stepRawArgs.observe !== undefined) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              message: 'Specify observe on run_steps itself rather than on individual steps.',
            },
          },
          true,
        );
      }
      if ('postcondition' in stepRawArgs && stepRawArgs.postcondition !== undefined) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              message: 'Per-step postcondition is not supported inside run_steps; use top-level observe or verify_state.',
            },
          },
          true,
        );
      }
      if (stepRawArgs.pid !== undefined && stepRawArgs.pid !== pid) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              message: 'Step pid must match run_steps top-level pid.',
            },
          },
          true,
        );
      }
      if (stepRawArgs.window_id !== undefined && stepRawArgs.window_id !== windowId) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              message: 'Step window_id must match run_steps top-level window_id.',
            },
          },
          true,
        );
      }
      const mergedArgs: Record<string, unknown> = {
        ...stepRawArgs,
        pid,
        window_id: windowId,
        ...(topSession !== undefined && stepRawArgs.session === undefined ? { session: topSession } : {}),
        ...(index === 0 && topSessionGoal !== undefined && stepRawArgs.session_goal === undefined
          ? { session_goal: topSessionGoal }
          : {}),
      };
      const normalized = normalizeCompatibilityArgs(stepTool, mergedArgs);
      const stepSchema = z.object({
        ...stepDef.inputShape,
        ...(RUN_STEPS_ELEMENT_LOCATOR_TOOLS.has(stepTool) ? RUN_STEPS_LOCATOR_INPUT_SHAPE : {}),
      }).strict();
      if (normalized.conflict) {
        return compatibilityAliasConflictError(stepTool, stepSchema, normalized.conflict);
      }
      const parsedStep = stepSchema.safeParse(normalized.args);
      if (!parsedStep.success) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              step_tool: stepTool,
              validation_errors: parsedStep.error.issues,
              schema: serializeJsonSchema(stepSchema),
            },
          },
          true,
        );
      }
      const validatedStepArgs = parsedStep.data as Record<string, unknown>;
      dropLatestWindowCaptureId(stepTool, validatedStepArgs, sessionId);
      const hasRole = validatedStepArgs.role !== undefined;
      const hasName = validatedStepArgs.name !== undefined;
      const hasNth = validatedStepArgs.nth !== undefined;
      const usesLocator = hasRole || hasName || hasNth;
      if (usesLocator) {
        if (validatedStepArgs.element_index !== undefined || validatedStepArgs.element_token !== undefined) {
          return textResult(
            {
              ok: false,
              errorCode: 'INVALID_ARGS',
              data: {
                tool: 'run_steps',
                step: index,
                step_tool: stepTool,
                message: 'Use either role/name/nth or element_index/element_token for a step, not both.',
              },
            },
            true,
          );
        }
        if (!hasRole && !hasName) {
          return textResult(
            {
              ok: false,
              errorCode: 'INVALID_ARGS',
              data: {
                tool: 'run_steps',
                step: index,
                step_tool: stepTool,
                message: 'role or name is required to locate an element; nth alone is not enough.',
              },
            },
            true,
          );
        }
      }
      const targetError = normalizeWindowCapture(stepTool, validatedStepArgs) ?? computerPointerTargetError(stepTool, validatedStepArgs);
      if (targetError) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: { tool: 'run_steps', step: index, step_tool: stepTool, message: targetError },
          },
          true,
        );
      }
      if (stepTool === 'scroll' && (validatedStepArgs.x !== undefined || validatedStepArgs.y !== undefined)) {
        if (
          validatedStepArgs.x === undefined
          || validatedStepArgs.y === undefined
          || validatedStepArgs.element_index !== undefined
          || validatedStepArgs.element_token !== undefined
          || usesLocator
        ) {
          return textResult(
            {
              ok: false,
              errorCode: 'INVALID_ARGS',
              data: {
                tool: 'run_steps',
                step: index,
                step_tool: stepTool,
                message: 'Scroll coordinates require both x and y and an exact window_id, without element_index, element_token, role, name or nth. Use a point from the latest window screenshot.',
              },
            },
            true,
          );
        }
      }
      if (
        stepTool === 'set_value'
        && validatedStepArgs.element_index === undefined
        && validatedStepArgs.element_token === undefined
        && !hasRole
        && !hasName
      ) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              step_tool: stepTool,
              message: 'set_value requires element_token, element_index, role or name.',
            },
          },
          true,
        );
      }
      if (
        (stepTool === 'click' || stepTool === 'double_click' || stepTool === 'right_click')
        && validatedStepArgs.element_index === undefined
        && validatedStepArgs.element_token === undefined
        && !hasRole
        && !hasName
        && !(typeof validatedStepArgs.x === 'number' && typeof validatedStepArgs.y === 'number')
      ) {
        return textResult(
          {
            ok: false,
            errorCode: 'INVALID_ARGS',
            data: {
              tool: 'run_steps',
              step: index,
              step_tool: stepTool,
              message: `${stepTool} requires element_token/element_index, role/name, or x and y coordinates.`,
            },
          },
          true,
        );
      }
      const blockedChord = blockedSessionHotkey(stepTool, validatedStepArgs);
      if (blockedChord) {
        return textResult(
          {
            ok: false,
            errorCode: 'HOTKEY_BLOCKED',
            data: {
              tool: 'run_steps',
              step: index,
              step_tool: stepTool,
              message: `The shortcut ${blockedChord} locks, logs out or sleeps this computer. Cindy does not send session-level shortcuts; nothing was dispatched.`,
              hint: 'Act on the target window instead (close it, quit the app via its menu, or report that the step needs the person).',
            },
          },
          true,
        );
      }
      preparedSteps.push({
        tool: stepTool,
        args: validatedStepArgs,
        nameLocated: isNameLocatedRunStep(validatedStepArgs),
      });
    }

    const observationScope = snapshotTracker.observationScope(sessionId, pid, windowId);
    const stepResults: Array<{
      step: number;
      tool: ComputerMcpToolName;
      ok: boolean;
      errorCode?: string;
      outcome?: unknown;
      unverified?: true;
      data?: unknown;
    }> = [];
    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let firstErrorCode: ComputerToolErrorCode | undefined;
    let outcomeUnknownError = false;
    let windowUnresolved = false;
    let windowStepDelivered = false;
    let locatorFailure: { step: number; message: string; hint?: string; candidates: unknown[] } | undefined;
    const unverifiedSteps: number[] = [];

    for (const [index, step] of preparedSteps.entries()) {
      if (signal?.aborted) {
        return textResult(
          {
            ok: false,
            tool: 'run_steps',
            errorCode: 'REQUEST_CANCELLED',
            outcome: { status: attempted > 0 ? 'unknown' : 'failed', next_step: 'fresh_state' },
            data: {
              pid,
              window_id: windowId,
              attempted,
              succeeded,
              failed,
              ...(attempted > 0 ? { outcome_unknown: true, next_step: 'fresh_state' } : {}),
              message: 'Batch stopped because the request was cancelled.',
              steps: stepResults,
            },
          },
          true,
        );
      }
      let dispatchArgs = step.args;
      const nextStep = preparedSteps[index + 1];
      if (
        nextStep?.nameLocated
        && RUN_STEPS_POST_ACTION_WAIT_TOOLS.has(step.tool)
        && dispatchArgs.post_action_wait === undefined
      ) {
        dispatchArgs = { ...dispatchArgs, post_action_wait: 'none' };
      }
      if (step.nameLocated) {
        const located = await resolveRunStepsElement(dispatchArgs, pid, windowId, topSession, signal);
        if (!located.ok) {
          if (located.aborted) {
            return textResult(
              {
                ok: false,
                tool: 'run_steps',
                errorCode: 'REQUEST_CANCELLED',
                outcome: { status: attempted > 0 ? 'unknown' : 'failed', next_step: 'fresh_state' },
                data: {
                  pid,
                  window_id: windowId,
                  attempted,
                  succeeded,
                  failed,
                  ...(attempted > 0 ? { outcome_unknown: true, next_step: 'fresh_state' } : {}),
                  message: 'Batch stopped because the request was cancelled.',
                  steps: stepResults,
                },
              },
              true,
            );
          }
          attempted += 1;
          failed += 1;
          firstErrorCode = located.errorCode;
          locatorFailure = {
            step: index,
            message: located.message,
            ...(located.hint ? { hint: located.hint } : {}),
            candidates: located.candidates,
          };
          stepResults.push({
            step: index,
            tool: step.tool,
            ok: false,
            errorCode: located.errorCode,
            data: {
              tool: 'run_steps',
              step: index,
              step_tool: step.tool,
              message: located.message,
              ...(located.hint ? { hint: located.hint } : {}),
              candidates: located.candidates,
            },
          });
          break;
        }
        dispatchArgs = located.args;
      }
      attempted += 1;
      const result = await handleCallTool(step.tool, dispatchArgs, signal, {
        ...dispatchOptions,
        batchStep: windowStepDelivered ? 'after_window_step' : 'text_only_so_far',
      });
      const payload = result.value as {
        ok?: boolean;
        errorCode?: ComputerToolErrorCode;
        outcome?: { status?: string };
        recovery?: unknown;
        data?: Record<string, unknown>;
      };
      const thrownUnknown = payload.data?.outcome_unknown === true;
      const stepOutcomeUnknown = payload.outcome?.status === 'unknown' || thrownUnknown;
      const remainingChars = typeof payload.data?.remaining_chars === 'number' && payload.data.remaining_chars > 0;
      const deliveredUnverified = result.isError !== true && payload.ok === true
        && payload.outcome?.status === 'unknown' && !thrownUnknown && !remainingChars
        && (payload.data?.effect === 'unverifiable' || payload.data?.effect === 'confirmed');
      const stepFailed = result.isError === true || payload.ok === false
        || (stepOutcomeUnknown && !deliveredUnverified) || remainingChars;
      stepResults.push({
        step: index,
        tool: step.tool,
        ok: !stepFailed,
        ...(typeof payload.errorCode === 'string' ? { errorCode: payload.errorCode } : {}),
        ...(payload.outcome ? { outcome: payload.outcome } : {}),
        ...(deliveredUnverified ? { unverified: true as const } : {}),
        ...(payload.data !== undefined ? { data: deliveredUnverified ? withoutStepAdvice(payload.data) : payload.data } : {}),
      });
      if (deliveredUnverified) unverifiedSteps.push(index);
      if (stepFailed) {
        failed += 1;
        if (typeof payload.errorCode === 'string') firstErrorCode = payload.errorCode;
        else if (remainingChars) firstErrorCode = 'type_text_incomplete';
        else firstErrorCode = stepOutcomeUnknown ? 'ACTION_OUTCOME_UNKNOWN' : 'COMPUTER_DRIVER_ERROR';
        outcomeUnknownError = stepOutcomeUnknown || remainingChars || unverifiedSteps.length > 0;
        windowUnresolved = Boolean(payload.recovery);
        break;
      }
      succeeded += 1;
      if (!isTextEntryStep(step.tool, step.args)) windowStepDelivered = true;
      if (index < preparedSteps.length - 1 && delayMs > 0) {
        const completedDelay = await waitForReplayDelay(delayMs, signal);
        if (!completedDelay) {
          return textResult(
            {
              ok: false,
              tool: 'run_steps',
              errorCode: 'REQUEST_CANCELLED',
              outcome: { status: 'unknown', next_step: 'fresh_state' },
              data: {
                pid,
                window_id: windowId,
                attempted,
                succeeded,
                failed,
                outcome_unknown: true,
                next_step: 'fresh_state',
                message: 'Batch stopped because the request was cancelled.',
                steps: stepResults,
              },
            },
            true,
          );
        }
      }
    }

    const canReadBack = !signal?.aborted
      && !windowUnresolved
      && firstErrorCode !== 'REQUEST_CANCELLED'
      && (succeeded > 0 || outcomeUnknownError);
    let observation: Record<string, unknown> | undefined;
    let png: string | undefined;
    if (observe && canReadBack) {
      const read = await handleCallTool(
        'get_window_state',
        {
          ...observationScope,
          ...observe,
          pid,
          window_id: windowId,
          include_screenshot: observe.include_screenshot ?? false,
          ...(topSession !== undefined ? { session: topSession } : {}),
        },
        signal,
        dispatchOptions,
      );
      png = read.png;
      observation = read.value as Record<string, unknown>;
    }

    const postcheck = !observe && canReadBack && unverifiedSteps.length > 0
      ? await checkActionState({ pid, window_id: windowId }, undefined, { ...readCallContext(options), signal })
      : undefined;
    if (failed === 0) {
      return textResult({
        ok: true,
        tool: 'run_steps',
        outcome: unverifiedSteps.length > 0
          ? { status: 'unknown', next_step: 'verify_state' }
          : { status: 'confirmed', next_step: 'done' },
        data: {
          pid,
          window_id: windowId,
          attempted,
          succeeded,
          failed: 0,
          ...(unverifiedSteps.length > 0
            ? {
                unverified_steps: unverifiedSteps,
                hint: 'Every step was delivered; the listed steps have no confirmed effect. Check the observation or postcheck for the expected result before continuing (a field that took text shows it as = "…"; checkbox, radio and selection states do not appear in text rows, so confirm those with observe:{include_screenshot:true}), and do not resend a step blindly.',
              }
            : {}),
          steps: stepResults,
        },
        ...(observation ? { observation } : {}),
        ...(postcheck ? { postcheck } : {}),
      }, false, png);
    }

    return textResult(
      {
        ok: false,
        tool: 'run_steps',
        errorCode: firstErrorCode ?? 'COMPUTER_DRIVER_ERROR',
        outcome: { status: outcomeUnknownError ? 'unknown' : 'failed', next_step: 'fresh_state' },
        data: {
          pid,
          window_id: windowId,
          attempted,
          succeeded,
          failed,
          stopped_at_step: stepResults.length - 1,
          ...(locatorFailure ? {
            message: locatorFailure.message,
            ...(locatorFailure.hint ? { hint: locatorFailure.hint } : {}),
            candidates: locatorFailure.candidates,
          } : {}),
          ...(unverifiedSteps.length > 0 ? { unverified_steps: unverifiedSteps } : {}),
          ...(outcomeUnknownError ? { outcome_unknown: true, next_step: 'fresh_state' } : {}),
          steps: stepResults,
        },
        ...(observation ? { observation } : {}),
        ...(postcheck ? { postcheck } : {}),
      },
      true,
      png,
    );
  }

  async function replayTrajectoryWithGuards(
    parsedData: Record<string, unknown>,
    signal: AbortSignal | undefined,
    authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>,
  ) {
    const prepared = await prepareReplayTrajectory(parsedData, signal, authorizedOutsidePaths);
    if ('error' in prepared) return prepared.error;

    const startedAt = Date.now();
    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let resultSummaryChars = 0;
    const turns: Array<{
      turn: string;
      tool: ComputerMcpToolName;
      ok: boolean;
      result_summary: string;
    }> = [];
    let firstFailure: { turn: string; tool: ComputerMcpToolName; error: string } | undefined;

    for (const [index, action] of prepared.actions.entries()) {
      if (signal?.aborted) return replayCancelledResult();
      const rebound = await replayDirGrantStillBound(
        options.getSessionContext?.().workingDir ?? '',
        authorizedOutsidePaths,
      );
      if (rebound) return rebound;
      if (Date.now() - startedAt >= MAX_REPLAY_WALL_CLOCK_MS) {
        return replayBudgetExceededResult();
      }
      attempted += 1;
      const result = await handleCallTool(action.tool, action.args, signal, {
        pathWorkingDirOverride: prepared.workingRoot,
        preAuthorizedOutsidePaths: action.authorizedOutsidePaths,
      });
      if (signal?.aborted) return replayCancelledResult();
      const payload = result.value as { outcome?: { status?: string }; data?: { outcome_unknown?: boolean } };
      const outcomeUnknown = payload.outcome?.status === 'unknown' || payload.data?.outcome_unknown === true;
      const isError = result.isError === true || outcomeUnknown;
      const summaryBudget = Math.max(
        0,
        Math.min(
          MAX_REPLAY_RESULT_SUMMARY_CHARS,
          MAX_REPLAY_TOTAL_RESULT_CHARS - resultSummaryChars,
        ),
      );
      const summary = replayResultSummary(result, summaryBudget);
      resultSummaryChars += summary.length;
      turns.push({
        turn: action.turn,
        tool: action.tool,
        ok: !isError,
        result_summary: summary,
      });
      if (isError) {
        failed += 1;
        firstFailure ??= {
          turn: action.turn,
          tool: action.tool,
          error: summary,
        };
        if (prepared.stopOnError || outcomeUnknown) break;
      } else {
        succeeded += 1;
      }
      if (index < prepared.actions.length - 1) {
        const completedDelay = await waitForReplayDelay(prepared.delayMs, signal);
        if (!completedDelay) return replayCancelledResult();
      }
    }

    return textResult({
      ok: true,
      tool: 'replay_trajectory',
      data: {
        directory: prepared.directory,
        attempted,
        succeeded,
        failed,
        stop_on_error: prepared.stopOnError,
        turns,
        ...(firstFailure ? { first_failure: firstFailure } : {}),
      },
    });
  }

  async function guardPathArgs(
    name: ComputerMcpToolName,
    parsedData: Record<string, unknown>,
    workingDirOverride: string | undefined,
    authorizedOutsidePaths: Map<string, AuthorizedOutsidePath>,
  ) {
    const argNames = COMPUTER_PATH_ARGS[name];
    if (!argNames) return null;
    const workingDir = workingDirOverride ?? options.getSessionContext?.().workingDir ?? '';
    for (const key of argNames) {
      const value = parsedData[key];
      if (typeof value !== 'string' || value.length === 0) continue;
      if (!workingDir || workingDir.trim().length === 0) {
        return textResult(
          {
            ok: false,
            errorCode: 'PATH_NOT_ALLOWED',
            data: {
              tool: name,
              arg: key,
              message: key === 'screenshot_out_file'
                ? '当前会话无 workingDir，出于安全禁止写入该本地路径。请省略 screenshot_out_file 由 driver 使用默认路径；如需显式路径，请在具有 workingDir 的会话中使用其内部路径。'
                : '当前会话无 workingDir，出于安全禁止写入/读取该本地路径。',
            },
          },
          true,
        );
      }
      try {
        parsedData[key] = await resolvePathInsideRoot(workingDir, value);
      } catch (e) {
        if (e instanceof PathBoundaryError) {
          const sessionContext = options.getSessionContext?.();
          const abs = await resolveCanonicalSessionPath(workingDir, value);
          const existing = authorizedOutsidePaths.get(key);
          if (
            existing
            && existing.path === abs
            && existing.isCurrent?.() !== false
            && await authorizedPathStillBound(workingDir, existing)
          ) {
            parsedData[key] = abs;
            continue;
          }
          const auth = await authorizeSessionPathOutsideWorkdir({
            sessionId: sessionContext?.sessionId,
            sessionInstanceId: sessionContext?.sessionInstanceId,
            workingDir,
            remoteHostId: sessionContext?.remoteHostId,
            path: abs,
            toolName: `cindy-computer:${name}`,
            operation: name === 'replay_trajectory' ? 'read' : 'write',
          });
          if (auth.allowed) {
            parsedData[key] = abs;
            authorizedOutsidePaths.set(key, {
              path: abs,
              ...(auth.isCurrent ? { isCurrent: auth.isCurrent } : {}),
            });
            continue;
          }
          return textResult(
            {
              ok: false,
              errorCode: 'PATH_NOT_ALLOWED',
              data: {
                tool: name,
                arg: key,
                message: key === 'screenshot_out_file'
                  ? `${auth.reason} 也可省略 screenshot_out_file 由 driver 使用默认路径。`
                  : auth.reason,
              },
            },
            true,
          );
        }
        throw e;
      }
    }
    return null;
  }

  function checkSnapshotFreshness(
    name: ComputerMcpToolName,
    parsedData: Record<string, unknown>,
    sessionId: string | undefined,
  ) {
    if (!ELEMENT_INDEX_ACTION_TOOLS.has(name)) return null;
    if (typeof parsedData.element_index !== 'number' && typeof parsedData.element_token !== 'string') return null;
    const pid = parsedData.pid as number;
    const windowId = typeof parsedData.window_id === 'number' ? parsedData.window_id : undefined;

    let snapshotId = typeof parsedData.snapshot_id === 'string' ? parsedData.snapshot_id : undefined;
    if (typeof parsedData.element_token === 'string') {
      const ref = snapshotTracker.elementReference(sessionId, parsedData.element_token, snapshotId);
      if (!ref || (typeof parsedData.element_index === 'number' && ref.index !== parsedData.element_index)
        || (snapshotId && !snapshotTracker.sameSnapshot(sessionId, snapshotId, ref.snapshotId))) {
        return textResult({ ok: false, errorCode: 'STALE_SNAPSHOT', data: { message: 'Unknown or conflicting element token. Call get_window_state again.' } }, true);
      }
      snapshotId = ref.snapshotId;
      if (windowId === undefined) parsedData.window_id = ref.windowId;
    }
    if (!snapshotId) {
      if (cachedSnapshotTracker?.requiresFreshIndex(sessionId, pid, windowId, parsedData.element_index as number)) {
        return textResult(
          {
            ok: false,
            errorCode: 'STALE_SNAPSHOT',
            data: {
              tool: name,
              message: 'This element_index action does not identify a fresh element tree for its window. Call get_window_state for the target window and pass its top-level snapshot_id with window_id and element_index, or use the element_token from that read.',
              hint: 'Calling again with only pid and element_index is rejected again even after re-reading; include window_id and the top-level snapshot_id (or element_token) from the latest get_window_state.',
            },
          },
          true,
        );
      }
      deps.logger?.warn('element_index action without snapshot_id', {
        server: 'cindy_computer',
        tool: name,
        ...(sessionId ? { sessionId } : {}),
      });
      return null;
    }

    const verdict = snapshotTracker.validate(sessionId, snapshotId, pid, windowId);
    if (verdict.ok) {
      parsedData.window_id ??= snapshotTracker.windowId(sessionId, snapshotId);
      return null;
    }
    return textResult(
      {
        ok: false,
        errorCode: 'STALE_SNAPSHOT',
        data: {
          tool: name,
          snapshot_id: snapshotId,
          reason: verdict.reason,
          hint:
            'The element reference does not identify the latest observation of this window. Call get_window_state again, then use its top-level snapshot_id with element_index or element_token. Supplying that snapshot_id is required when the driver reuses tokens between observations.',
        },
      },
      true,
    );
  }

  async function checkSecureField(
    name: ComputerMcpToolName,
    parsedData: Record<string, unknown>,
    sessionId: string | undefined,
    batchStep: ComputerDispatchOptions['batchStep'],
  ) {
    if (!isTextEntryStep(name, parsedData)) return null;
    const pid = parsedData.pid as number;
    let snapshotId = typeof parsedData.snapshot_id === 'string' ? parsedData.snapshot_id : undefined;
    let index = typeof parsedData.element_index === 'number' ? parsedData.element_index : undefined;
    if (typeof parsedData.element_token === 'string') {
      const ref = snapshotTracker.elementReference(sessionId, parsedData.element_token, snapshotId);
      if (ref) {
        snapshotId = ref.snapshotId;
        index = ref.index;
      }
    }
    const windowId = typeof parsedData.window_id === 'number' ? parsedData.window_id : undefined;
    const secureRefusal = (unknownFocus = false) => textResult(
      {
        ok: false,
        errorCode: 'SECURE_FIELD',
        data: {
          tool: name,
          message: unknownFocus ? 'This window contains a password field and the focused control is unknown. No text was sent.'
            : SECURE_FIELD_MESSAGES.SECURE_FIELD,
          hint: deps.isSecureTarget
            ? 'If request_input_handoff is available, use it for this window and wait for the user to finish. Otherwise ask the user to enter the text manually.'
            : 'Leave this window as it is and ask the user to enter the text manually.',
        },
      },
      true,
    );
    if (snapshotTracker.isSecureElement(sessionId, pid, windowId, index, snapshotId)) return secureRefusal();
    if (!deps.isSecureTarget && !deps.checksSecureFocusOnDispatch && index === undefined
      && snapshotTracker.isSecureFocusUnknown(sessionId, pid, windowId, snapshotId)) {
      return secureRefusal(true);
    }
    if (index !== undefined && (batchStep === 'after_window_step' || (windowId === undefined && snapshotId === undefined)
      || cachedSnapshotTracker?.requiresFreshIndex(sessionId, pid, windowId, index)
      || snapshotTracker.isCarried(sessionId, pid, windowId, snapshotId))) {
      return textResult({
        ok: false,
        errorCode: 'STALE_SNAPSHOT',
        data: { tool: name, message: 'Call get_window_state and use a fresh element token before sending text to this element.' },
      }, true);
    }
    if (!deps.isSecureTarget) return null;
    const frame = index === undefined ? undefined : snapshotTracker.elementFrame(sessionId, pid, windowId, index, snapshotId);
    if (index !== undefined && !frame) return null;
    const point = frame ? { x: frame.x + frame.w / 2, y: frame.y + frame.h / 2 } : undefined;
    let secure: boolean;
    try {
      secure = await deps.isSecureTarget({ pid, ...(point ? { point } : {}) });
      if (typeof secure !== 'boolean') throw new Error('INPUT_HANDOFF_SECURE_PROBE_INVALID_RESPONSE');
    } catch (err) {
      deps.logger?.warn('secure-field probe failed; refusing text input fail-closed', {
        tool: name,
        pid,
        ...(sessionId ? { sessionId } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
      return textResult(
        {
          ok: false,
          errorCode: 'SECURE_FIELD_CHECK_UNAVAILABLE',
          data: {
            tool: name,
            message: SECURE_FIELD_MESSAGES.SECURE_FIELD_CHECK_UNAVAILABLE,
            detail: err instanceof Error ? err.message : String(err),
            hint: 'Check Computer Use host status and permissions before retrying text input.',
          },
        },
        true,
      );
    }
    if (!secure) return null;
    return secureRefusal();
  }

  function recordWindowSnapshot(
    name: ComputerMcpToolName,
    parsedData: Record<string, unknown>,
    data: unknown,
    sessionId: string | undefined,
  ): string | null {
    if (name !== 'get_window_state') return null;
    if (parsedData.include_accessibility_tree === false) return null;
    if (typeof parsedData.pid !== 'number' || typeof parsedData.window_id !== 'number') return null;
    if (!data || typeof data !== 'object' || Array.isArray(data) || !computerResultOutcome(name, data).ok) {
      return null;
    }
    const snapshotId = snapshotTracker.record(sessionId, parsedData.pid, parsedData.window_id, {
      ...(typeof parsedData.query === 'string' ? { query: parsedData.query } : {}),
      ...(typeof parsedData.max_elements === 'number' ? { max_elements: parsedData.max_elements } : {}),
      ...(typeof parsedData.max_depth === 'number' ? { max_depth: parsedData.max_depth } : {}),
    });
    const driverSnapshotId = readDriverSnapshotId(data);
    if (driverSnapshotId) {
      snapshotTracker.registerAlias(snapshotId, driverSnapshotId);
    }
    snapshotTracker.recordElements(snapshotId, (data as { elements?: unknown })?.elements);
    return snapshotId;
  }

  return Object.assign(server, { hostTools: {
    list: () => COMPUTER_TOOLS.map(({ name }) => ({ name, category: 'computer' })),
    describe: (name: string) => getComputerTool(name) ? { name, category: 'computer' } : undefined,
    call: runTool,
    close: async () => { await deps.closeContext?.(readCallContext(options)); await server.close(); },
  } });
}


function screenshotOnlyResult(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const {
    elements, snapshot_id, tree_markdown, tree_diff, accessibility_tree, ui_tree_revision,
    links, since, since_status, diff_counts, ...frame
  } = data as Record<string, unknown>;
  return frame;
}

function withoutDuplicateElements(name: string, data: unknown): unknown {
  if (name !== 'get_window_state' || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const markdown = (data as { tree_markdown?: unknown }).tree_markdown;
  if (typeof markdown !== 'string' || markdown.trim().length === 0) return data;
  if (!('elements' in data)) return data;
  const { elements, ...rest } = data as Record<string, unknown>;
  if (!Array.isArray(elements)) return rest;
  const links: Array<{ element_index: number; url: string }> = [];
  for (const element of elements) {
    if (Number.isInteger(element?.element_index) && typeof element.url === 'string' && element.url.length > 0) {
      links.push({ element_index: element.element_index, url: element.url });
    }
  }
  return links.length ? { ...rest, links } : rest;
}

function withAttachedReadAdvice(data: unknown, attached: 'observation' | 'postcheck' | 'screenshot' | undefined): unknown {
  if (!attached || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const result = data as Record<string, unknown>;
  const nextCall = result.next_call as { tool?: unknown } | undefined;
  if (nextCall?.tool !== 'get_window_state' && attached !== 'screenshot') return data;
  const rest = { ...result };
  if (nextCall?.tool === 'get_window_state') delete rest.next_call;
  const note = attached === 'screenshot'
    ? 'Use observation.data.screenshot_file_path for the next visual decision. If it is stale, unreadable or inconclusive, read the window again before acting. Never reuse old coordinates.'
    : `The ${attached} in this result is that read: act on it and its snapshot_id instead of calling get_window_state again.`;
  return { ...rest, hint: typeof rest.hint === 'string' && rest.hint.trim() ? `${rest.hint.trim()} ${note}` : note };
}

function withRefusalHint(
  name: string,
  args: Record<string, unknown>,
  code: string | undefined,
  message: string,
): { hint?: string } {
  const hint = refusalAdvice(name, args, code, message);
  return hint ? { hint } : {};
}

function withReturnedRefusalHint(
  name: string,
  args: Record<string, unknown>,
  code: string | undefined,
  data: unknown,
): unknown {
  if (code === undefined || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const result = data as Record<string, unknown>;
  const message = [result.message, result.error, result.summary].find((value) => typeof value === 'string') as string | undefined;
  const hint = refusalAdvice(name, args, typeof result.code === 'string' ? result.code : code, message ?? '');
  if (!hint) return data;
  return { ...result, hint: typeof result.hint === 'string' && result.hint.trim() ? `${result.hint.trim()} ${hint}` : hint };
}

function withoutStepAdvice(data: Record<string, unknown>): Record<string, unknown> {
  const { hint: _hint, next_call: _nextCall, ...rest } = data;
  return rest;
}

function readDriverSnapshotId(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const direct = (data as { snapshot_id?: unknown }).snapshot_id;
  if (typeof direct === 'string' && direct.trim().length > 0) return direct;

  const elements = (data as { elements?: unknown }).elements;
  if (!Array.isArray(elements)) return null;
  for (const element of elements) {
    if (!element || typeof element !== 'object') continue;
    const token = (element as { element_token?: unknown }).element_token;
    if (typeof token !== 'string') continue;
    const colonIndex = token.indexOf(':');
    if (colonIndex > 0) return token.slice(0, colonIndex);
  }
  return null;
}
