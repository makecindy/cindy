import type { DeviceTerminalTarget } from '../../shared/deviceTerminal.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isSafeSshAlias } from './sshCommand.js';

const MAX_DIMENSION = 1000;
const MAX_WRITE_CHARS = 1024 * 1024;

function parseTarget(raw: unknown): DeviceTerminalTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const { deviceId, name } = raw as Record<string, unknown>;
  if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 256) return null;
  if (typeof name !== 'string' || name.length > 256) return null;
  return { deviceId, name };
}

export const isTerminalDimension = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_DIMENSION;

export async function resolveTerminalTarget(
  raw: unknown, self: string | null | undefined, readyAlias: (id: string) => Promise<string | null | undefined>,
  check: () => void,
) {
  check();
  const target = parseTarget(raw);
  if (!target || target.deviceId === self) throwIpcError('INVALID_PARAMS', 'Invalid device terminal target');
  const alias = await readyAlias(target.deviceId);
  check();
  if (!alias || !isSafeSshAlias(alias)) throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_READY');
  return { ...target, alias };
}

export async function startDeviceTerminal<T>(
  cols: unknown, rows: unknown, check: () => void, loadAlias: () => Promise<string | null | undefined>,
  resolveProgram: (alias: string) => T | null, end: () => void, spawn: (program: T, cols: number, rows: number) => void,
) {
  if (!isTerminalDimension(cols) || !isTerminalDimension(rows)) throwIpcError('INVALID_PARAMS', 'Invalid terminal size');
  check();
  const alias = await loadAlias();
  check();
  if (!alias || !isSafeSshAlias(alias)) throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_READY');
  const program = resolveProgram(alias);
  if (!program) throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_FOUND');
  check();
  end();
  check();
  spawn(program, cols, rows);
}

type PtyTarget = { ptyId: string | null; generation: number } | null;

export function writeDeviceTerminal(target: PtyTarget, generation: unknown, data: unknown,
  write: (id: string, data: string) => void) {
  if (!target?.ptyId || target.generation !== generation) return;
  if (typeof data !== 'string' || !data.length || data.length > MAX_WRITE_CHARS) return;
  write(target.ptyId, data);
}

export function resizeDeviceTerminal(target: PtyTarget, generation: unknown, cols: unknown, rows: unknown,
  resize: (id: string, cols: number, rows: number) => void) {
  if (!target?.ptyId || target.generation !== generation || !isTerminalDimension(cols) || !isTerminalDimension(rows)) return;
  resize(target.ptyId, cols, rows);
}
