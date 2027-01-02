import type { ReadonlySettingSource, ReadonlySettingUnavailableStatus } from '../host-settings/readTypes.js';
import { inspectSettingsJson } from './inspect-settings-json.js';

export type SettingsFileInspection<T extends object> =
  | { status: 'ready'; value: T; sources: Record<keyof T, ReadonlySettingSource> }
  | { status: ReadonlySettingUnavailableStatus };

export type SettingsValueValidator = (value: unknown) => boolean;

export function validateOptionalSettingsFields(
  raw: Record<string, unknown>,
  validators: Record<string, SettingsValueValidator>,
): void {
  for (const [key, validate] of Object.entries(validators)) {
    if (Object.hasOwn(raw, key) && !validate(raw[key])) throw new Error('Invalid setting');
  }
}

export const isSettingBoolean: SettingsValueValidator = (value) => typeof value === 'boolean';
export const isSettingNumber: SettingsValueValidator = (value) => typeof value === 'number' && Number.isFinite(value);
export const isSettingString: SettingsValueValidator = (value) => typeof value === 'string';
export const isSettingStringList: SettingsValueValidator = (value) => Array.isArray(value) && value.every(isSettingString);
export function isSettingsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function inspectSettingsFile<T extends object>(options: {
  filePath: () => string;
  defaults: T;
  normalize: (raw: unknown) => T;
  validate: (raw: Record<string, unknown>) => void;
  maxBytes?: number;
  savedSource?: 'override' | 'unknown';
  complete?: (raw: Record<string, unknown>) => Record<string, unknown>;
}): SettingsFileInspection<T> {
  try {
    const result = inspectSettingsJson(options.filePath(), (raw) => raw, options.maxBytes ?? 64 * 1024);
    if (result.status !== 'ready') return { status: 'unreadable' };
    if (!result.missing) options.validate(result.raw);
    const saved = options.complete?.(result.raw) ?? result.raw;
    const value = options.normalize({ ...options.defaults, ...saved });
    const sources = {} as Record<keyof T, ReadonlySettingSource>;
    for (const key of Object.keys(options.defaults) as Array<keyof T>) {
      sources[key] = Object.hasOwn(saved, key)
        ? options.savedSource ?? 'override'
        : 'default';
    }
    return { status: 'ready', value, sources };
  } catch {
    return { status: 'unreadable' };
  }
}
