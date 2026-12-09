import { randomUUID } from 'node:crypto';
import path from 'node:path';

export function isSafeSessionPathSegment(value: string): boolean {
  return value !== '.' && value !== '..' && !/[\\/\0]/.test(value) && path.basename(value) === value;
}

export function createBusinessSessionId(): string {
  return randomUUID();
}

export function resolveBusinessSessionId(explicitId: unknown): string {
  if (typeof explicitId === 'string' && explicitId && !isSafeSessionPathSegment(explicitId)) {
    throw new Error('[INVALID_PARAMS] session id must be a safe path segment');
  }
  return typeof explicitId === 'string' && explicitId.length > 0
    ? explicitId
    : createBusinessSessionId();
}
