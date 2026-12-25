import type { ComputerDriverToolSchema } from './computer-contract.js';

type DriverSchemas = ReadonlyMap<string, ComputerDriverToolSchema>;

export interface ComputerDriverRequest {
  name: string;
  args: Record<string, unknown>;
}

export const VERIFIED_COMPUTER_DRIVER_SERIES = '0.86';

export function isVerifiedComputerDriverVersion(version: string): boolean {
  const [major, minor] = version.split('.').map(Number);
  const [verifiedMajor, verifiedMinor] = VERIFIED_COMPUTER_DRIVER_SERIES.split('.').map(Number);
  return major < verifiedMajor || (major === verifiedMajor && minor <= verifiedMinor);
}

const MODIFIER_KEYS = new Set([
  'cmd', 'command', 'super', 'meta', 'win', 'windows',
  'shift', 'option', 'alt', 'ctrl', 'control', 'fn',
]);

function advertises(schemas: DriverSchemas, tool: string, property: string, value?: string): boolean {
  const definition = schemas.get(tool)?.properties?.[property] as { enum?: unknown } | undefined;
  if (!definition) return false;
  return value === undefined || (Array.isArray(definition.enum) && definition.enum.includes(value));
}

function invalidHotkey(message: string): Error {
  return Object.assign(new Error(`${message} No input was sent.`), { code: 'INVALID_ARGS', outcomeUnknown: false });
}

function splitHotkey(keys: unknown): { key: string; modifiers: string[] } {
  const parts = Array.isArray(keys)
    ? keys.filter((part): part is string => typeof part === 'string')
      .flatMap((part) => part.length > 1 && part.includes('+') ? part.split('+') : [part])
      .map((part) => part.length > 1 ? part.trim() : part)
      .filter(Boolean)
    : [];
  const modifiers = parts.filter((part) => MODIFIER_KEYS.has(part.toLowerCase())).map((part) => part.toLowerCase());
  const pressed = parts.filter((part) => !MODIFIER_KEYS.has(part.toLowerCase()));
  if (pressed.length === 0) throw invalidHotkey('A shortcut needs one key besides its modifiers.');
  if (pressed.length > 1) throw invalidHotkey(`A shortcut presses one key, but this one names ${pressed.length}. Send them as separate shortcuts.`);
  return { key: pressed[0], modifiers };
}

export function resolveComputerDriverRequest(
  name: string,
  args: Record<string, unknown>,
  schemas: DriverSchemas,
): ComputerDriverRequest {
  if (schemas.has(name)) return { name, args };
  if (name === 'double_click' && advertises(schemas, 'click', 'count')) {
    return { name: 'click', args: { ...args, count: 2 } };
  }
  if (name === 'right_click' && advertises(schemas, 'click', 'button', 'right')) {
    return { name: 'click', args: { ...args, button: 'right' } };
  }
  if (name === 'hotkey' && advertises(schemas, 'press_key', 'modifiers')) {
    const { keys, ...rest } = args;
    return { name: 'press_key', args: { ...rest, ...splitHotkey(keys) } };
  }
  if (name === 'move_cursor' && advertises(schemas, 'click', 'button', 'none')) {
    const { x, y, session } = args;
    return { name: 'click', args: { x, y, ...(session === undefined ? {} : { session }), button: 'none' } };
  }
  if (name === 'get_screen_size' && advertises(schemas, 'get_desktop_state', 'metadata_only', 'display')) {
    return { name: 'get_desktop_state', args: { metadata_only: 'display' } };
  }
  if (name === 'get_cursor_position' && advertises(schemas, 'get_desktop_state', 'metadata_only', 'pointer')) {
    return { name: 'get_desktop_state', args: { metadata_only: 'pointer' } };
  }
  return { name, args };
}

function records(value: unknown, key: string): Record<string, unknown>[] | undefined {
  const list = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return Array.isArray(list)
    ? list.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : undefined;
}

export function buildDesktopOverview(appList: unknown, windowList: unknown): Record<string, unknown> | undefined {
  const apps = records(appList, 'apps');
  const windows = records(windowList, 'windows');
  if (!apps || !windows) return undefined;
  return {
    apps: apps.filter((app) => app.running === true)
      .map(({ pid, name, bundle_id }) => ({ pid, name, bundle_id: bundle_id ?? null })),
    windows: windows.filter((window) => window.is_on_screen !== false)
      .map(({ window_id, pid, app_name, title }) => ({ window_id, pid, app_name, title })),
  };
}
