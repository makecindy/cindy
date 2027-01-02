import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';

const HANDOFF_ID_PATTERN = /^[a-f0-9-]{36}$/;

export interface SelfHostedRelayConfigState { state: 'none' | 'active' | 'unreadable'; relayId?: string; baseUrl?: string }

export function isValidTaskCopyHandoffId(value: unknown): value is string {
  return typeof value === 'string' && HANDOFF_ID_PATTERN.test(value);
}

export function inspectSelfHostedRelayPolicy(profileDir: string, ownerId: string): SelfHostedRelayConfigState {
  if (!profileDir || !ownerId) return { state: 'unreadable' };
  const configPath = ownerScopedPath(profileDir, ownerId, 'device-link-relay', 'config.json');
  let fd: number | undefined;
  try {
    fd = openSync(configPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > 1024 * 1024) return { state: 'unreadable' };
    const raw = JSON.parse(readFileSync(fd, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'unreadable' };
    const active = (raw as Record<string, unknown>).active;
    if (active === null || active === undefined) return { state: 'none' };
    if (typeof active !== 'object' || Array.isArray(active)) return { state: 'unreadable' };
    const rec = active as Record<string, unknown>;
    return {
      state: 'active',
      ...(typeof rec.relayId === 'string' ? { relayId: rec.relayId } : {}),
      ...(typeof rec.baseUrl === 'string' ? { baseUrl: rec.baseUrl } : {}),
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { state: 'none' } : { state: 'unreadable' };
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { } }
  }
}
