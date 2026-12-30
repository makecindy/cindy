import { isAbsolute, relative, sep } from 'node:path';
import { AdmissionError, admissionDiagnosticCode, type AdmissionDiagnosticCode } from '@cindy/maker-core/handover-error';

const kinds = ['link', 'socket', 'pipe', 'device', 'hard-link', 'file', 'directory', 'missing', 'unknown'] as const;
export type ProfileEntryKind = typeof kinds[number];
export type ProfileDiagnostic = Readonly<{ operation: string; stage: string; code: AdmissionDiagnosticCode | 'UNKNOWN' }>;
export type ProfileRefusal = ProfileDiagnostic & Readonly<{ ok: false; kind: ProfileEntryKind; path?: string }>;
export type ProfileCheck = Readonly<{ ok: true }> | ProfileRefusal;

const ANSWER = 'cindy-profile-check ';
export const MAX_PROFILE_ANSWER = 64 * 1024;
const STEP = /^[a-z][a-z-]{0,63}$/;
const CODE = /^[A-Z][A-Z_]{0,31}$/;
const diagnostics = new WeakMap<Error, ProfileDiagnostic>();
const paths = new WeakMap<Error, string>();

export function refuseProfile(diagnostic: ProfileDiagnostic): AdmissionError {
  const error = new AdmissionError('HANDOVER_UNVERIFIED');
  diagnostics.set(error, diagnostic);
  return error;
}

export function rememberRefusedPath(error: unknown, path: string | undefined) {
  if (error instanceof Error && path !== undefined) paths.set(error, path);
}

export function profileRefusal(error: unknown): ProfileDiagnostic & { path?: string } {
  const path = error instanceof Error ? paths.get(error) : undefined;
  return {
    ...(error instanceof Error && diagnostics.get(error) || {
      operation: 'scan-profile',
      stage: error instanceof AdmissionError ? 'entry' : 'read',
      code: admissionDiagnosticCode(error) ?? 'UNKNOWN',
    }),
    ...(path !== undefined ? { path } : {}),
  };
}

export function checkNotCompleted(stage: 'start' | 'timeout' | 'answer', error?: unknown): ProfileRefusal {
  return { ok: false, operation: 'check-profile', stage, code: admissionDiagnosticCode(error) ?? 'UNKNOWN', kind: 'unknown' };
}

export function describeProfileCheck({ operation, stage, code, kind }: ProfileRefusal): string {
  return `operation=${operation} stage=${stage} code=${code} kind=${kind}`;
}

export function formatProfileCheck(result: ProfileCheck): string {
  return '\n' + ANSWER + JSON.stringify(result) + '\n';
}

export function parseProfileCheck(output: string): ProfileCheck | undefined {
  const line = output.split('\n').findLast(text => text.startsWith(ANSWER));
  if (!line || line.length > MAX_PROFILE_ANSWER) return;
  let value: Record<string, unknown> | null;
  try { value = JSON.parse(line.slice(ANSWER.length)); } catch { return; }
  if (value?.ok === true) return { ok: true };
  const { operation, stage, code, path } = value ?? {};
  const kind = kinds.find(known => known === value?.kind);
  if (value?.ok !== false || !kind || typeof operation !== 'string' || !STEP.test(operation) ||
      typeof stage !== 'string' || !STEP.test(stage) || typeof code !== 'string' || !CODE.test(code) ||
      (path !== undefined && typeof path !== 'string')) return;
  return { ok: false, operation, stage, code: code as ProfileDiagnostic['code'], kind, ...(path !== undefined ? { path } : {}) };
}

export type ProfileEntryRemedy = 'move' | 'copy';
const MOVABLE: ReadonlySet<ProfileEntryKind> = new Set(['link', 'socket', 'pipe', 'device']);
const KEPT_FILE = /\.(?:json|db|sqlite)(?:-(?:wal|shm|journal))?$/i;

export function entryRemedy(profile: string, path: string, kind: ProfileEntryKind): ProfileEntryRemedy | undefined {
  const inside = relative(profile, path);
  const parts = inside.split(sep);
  if (!inside || isAbsolute(inside) || parts[0] === '..') return;
  if (kind === 'hard-link') return 'copy';
  if (!MOVABLE.has(kind)) return;
  const depth = parts[0] === 'owners' ? parts.length - 2 : parts.length;
  if (depth > 1 || (depth === 1 && kind !== 'link' && !KEPT_FILE.test(inside))) return 'move';
}
