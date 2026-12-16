import { createIpcError, type IpcErrorCode } from '../../shared/ipc-errors.js';

export function throwIpcError(code: IpcErrorCode, message: string, options?: { cause?: unknown }): never {
  throw createIpcError(code, message, options);
}

export function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throwIpcError('INVALID_PARAMS', `${name} is required`);
  }
  return value;
}

export function requireObject(value: unknown, name = 'payload'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function requireNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-negative integer`);
  }
  return value;
}

export function requireBoundedString(value: unknown, name: string, maxLength: number): string {
  const str = requireString(value, name);
  if (str.length > maxLength) {
    throwIpcError('INVALID_PARAMS', `${name} exceeds maximum length (${maxLength})`);
  }
  return str;
}

export function optionalBoundedString(
  value: unknown,
  name: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throwIpcError('INVALID_PARAMS', `${name} must be a string`);
  }
  if (value.length > maxLength) {
    throwIpcError('INVALID_PARAMS', `${name} exceeds maximum length (${maxLength})`);
  }
  return value.trim() === '' ? undefined : value;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function optionalNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return optionalString(value);
}

export function requireNullableString(value: unknown, name: string): string | null {
  if (value === null) return null;
  return requireString(value, name);
}

export function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throwIpcError('INVALID_PARAMS', `${name} must be a boolean`);
  }
  return value;
}

export function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throwIpcError(
      'INVALID_PARAMS',
      `invalid ${name}: ${String(value)} (expected ${allowed.join(' | ')})`,
    );
  }
  return value as T;
}

export function optionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (value === undefined) return undefined;
  return requireEnum(value, allowed, name);
}
