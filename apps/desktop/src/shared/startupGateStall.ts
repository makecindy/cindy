export const STARTUP_GATE_STALL_CHANNEL = 'startup-gate:stalled';

export const STARTUP_GATE_STALL_AFTER_MS = 20_000;

const ENV_STATUSES = [
  'idle',
  'checking_update',
  'updating',
  'update_done',
  'manifest_failed',
  'download_failed',
  'checking',
  'downloading',
  'passed',
  'failed',
] as const;
const LOCAL_DB_GATE_STATUSES = ['pending', 'ready', 'fatal', 'decision'] as const;
const AUTH_MODES = ['signed-out', 'local', 'cloud'] as const;
const HANDOFF_PHASES = [
  'boot',
  'settle',
  'shift',
  'awaiting-splash-exit',
  'awaiting-panel',
  'panel',
  'slogan',
  'brand-exit',
  'done',
] as const;
const HANDOFF_BRANCHES = ['authenticated', 'unauthenticated', 'none'] as const;

export interface StartupGateStallSnapshot {
  elapsedMs: number;
  waitingMs: number;
  documentVisible: boolean;
  authInitializing: boolean;
  authMode: (typeof AUTH_MODES)[number];
  authenticated: boolean;
  canEnterApp: boolean;
  envStatus: (typeof ENV_STATUSES)[number];
  localDbGate: (typeof LOCAL_DB_GATE_STATUSES)[number];
  coverHeld: boolean;
  handoffPhase: (typeof HANDOFF_PHASES)[number];
  handoffBranch: (typeof HANDOFF_BRANCHES)[number];
  brandStageMounted: boolean;
  brandAssetsReady: boolean;
  splashExited: boolean;
  splashExitCompleted: boolean;
  loginPanelMounted: boolean;
}

type FieldRule = { kind: 'boolean' } | { kind: 'enum'; values: readonly string[] } | { kind: 'ms' };

const FIELD_RULES: { readonly [K in keyof StartupGateStallSnapshot]: FieldRule } = {
  elapsedMs: { kind: 'ms' },
  waitingMs: { kind: 'ms' },
  documentVisible: { kind: 'boolean' },
  authInitializing: { kind: 'boolean' },
  authMode: { kind: 'enum', values: AUTH_MODES },
  authenticated: { kind: 'boolean' },
  canEnterApp: { kind: 'boolean' },
  envStatus: { kind: 'enum', values: ENV_STATUSES },
  localDbGate: { kind: 'enum', values: LOCAL_DB_GATE_STATUSES },
  coverHeld: { kind: 'boolean' },
  handoffPhase: { kind: 'enum', values: HANDOFF_PHASES },
  handoffBranch: { kind: 'enum', values: HANDOFF_BRANCHES },
  brandStageMounted: { kind: 'boolean' },
  brandAssetsReady: { kind: 'boolean' },
  splashExited: { kind: 'boolean' },
  splashExitCompleted: { kind: 'boolean' },
  loginPanelMounted: { kind: 'boolean' },
};

const MAX_ELAPSED_MS = 24 * 60 * 60 * 1000;

export function clampStartupGateStallMs(ms: number): number {
  return Math.min(MAX_ELAPSED_MS, Math.max(0, Math.round(ms)));
}

export function parseStartupGateStallSnapshot(input: unknown): StartupGateStallSnapshot | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const fields = Object.keys(FIELD_RULES) as Array<keyof StartupGateStallSnapshot>;
  const keys = Object.keys(record);
  if (keys.length !== fields.length || !keys.every((key) => key in FIELD_RULES)) return null;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const rule = FIELD_RULES[field];
    const value = record[field];
    if (rule.kind === 'boolean') {
      if (typeof value !== 'boolean') return null;
    } else if (rule.kind === 'enum') {
      if (typeof value !== 'string' || !rule.values.includes(value)) return null;
    } else if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > MAX_ELAPSED_MS
    ) {
      return null;
    }
    out[field] = value;
  }
  return out as unknown as StartupGateStallSnapshot;
}

export function formatStartupGateStallSnapshot(snapshot: StartupGateStallSnapshot): string {
  const fields = Object.keys(FIELD_RULES) as Array<keyof StartupGateStallSnapshot>;
  return fields.map((field) => `${field}=${String(snapshot[field])}`).join(' ');
}
