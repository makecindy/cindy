import { join } from 'node:path';

import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

export type PackagedHandover = 'off' | 'on' | 'stop';

export const HANDOVER_SWITCH_REQUIRES_BETA = true;

const ARGUMENT = '--handover-to-host';

export interface HandoverSwitchPendingReport {
  id: string;
  code?: string;
}

interface SavedHandoverSwitch {
  enabled?: boolean;
  failed: boolean;
  pendingReport?: HandoverSwitchPendingReport;
}

const PENDING_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const PENDING_CODE_RE = /^(?:PH_[A-Z_]{2,32}|SWITCH_ROLLBACK_FAILED)$/;
const PH_STAGES = new Set([
  'WRITER', 'REBOOT', 'UPDATE', 'CLIENT', 'OFFLINE', 'BUSY', 'PENDING',
  'VERIFY', 'DIRECTORY', 'LEDGER', 'ENDPOINT', 'INSTANCE', 'PROOF', 'KEYCHAIN',
]);

export function classifyHandoverFailureStage(stage: string | undefined): string {
  if (typeof stage === 'string') {
    if (PH_STAGES.has(stage)) return `PH_${stage}`;
    if (PENDING_CODE_RE.test(stage)) return stage;
  }
  return 'PH_UNKNOWN';
}

function normalizeSwitchFailureCode(stageOrCode: string | undefined, fallback: 'SWITCH_ROLLBACK_FAILED' | 'PH_UNKNOWN'): string {
  if (typeof stageOrCode === 'string') {
    if (PH_STAGES.has(stageOrCode)) return `PH_${stageOrCode}`;
    if (PENDING_CODE_RE.test(stageOrCode)) return stageOrCode;
  }
  return fallback;
}

function parsePendingReport(raw: unknown): HandoverSwitchPendingReport | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !PENDING_ID_RE.test(obj.id)) return undefined;
  const code = typeof obj.code === 'string' && PENDING_CODE_RE.test(obj.code) ? obj.code : undefined;
  return code ? { id: obj.id, code } : { id: obj.id };
}

function readSaved(file: string): SavedHandoverSwitch {
  try {
    const text = readAtomicFileSync(file, { repair: false });
    if (text === null) return { failed: false };
    const saved = JSON.parse(text);
    const pendingReport = parsePendingReport(saved?.pendingReport);
    return {
      enabled: saved?.enabled === true,
      failed: saved?.failed === true,
      ...(pendingReport ? { pendingReport } : {}),
    };
  } catch {
    return { enabled: false, failed: false };
  }
}

function takeArgument(argv: string[]): boolean {
  let taken = false;
  for (let index = argv.length - 1; index >= 0; index -= 1) {
    if (argv[index] !== ARGUMENT) continue;
    argv.splice(index, 1);
    taken = true;
  }
  return taken;
}

export function createHandoverSwitch(input: {
  packaged: PackagedHandover | null;
  appData: string;
  region: string;
  argv: string[];
  started: () => boolean;
  beta?: () => boolean;
}) {
  const { packaged } = input;
  const file = join(input.appData, `.cindy-handover-switch-${input.region}.json`);
  const requested = packaged !== null && takeArgument(input.argv);
  let withdrawn = false;
  const save = (state: { enabled: boolean; failed?: true; pendingReport?: HandoverSwitchPendingReport }) =>
    atomicWriteFileSync(file, `${JSON.stringify(state)}\n`);
  let betaResult: boolean | undefined;
  const beta = (): boolean => {
    if (betaResult === undefined) {
      try { betaResult = input.beta ? input.beta() : true; } catch { betaResult = false; }
    }
    return betaResult;
  };
  const defaultOpen = () => packaged === 'on' && (!HANDOVER_SWITCH_REQUIRES_BETA || beta());
  const open = () => packaged !== null && !withdrawn &&
    (requested || (packaged !== 'stop' && (readSaved(file).enabled ?? defaultOpen())));
  return {
    open,
    offered: packaged === 'off' || packaged === 'on',
    beta,
    chosen: () => readSaved(file).enabled === true,
    started: () => input.started(),
    withdrawn: () => withdrawn,
    failed: () => readSaved(file).failed,
    choose(enabled: boolean, options?: { recordPendingReportId?: string }) {
      if (!enabled && input.started()) throw new Error('this computer has already begun switching');
      const id = enabled && typeof options?.recordPendingReportId === 'string' && PENDING_ID_RE.test(options.recordPendingReportId)
        ? options.recordPendingReportId
        : undefined;
      save(id ? { enabled, pendingReport: { id } } : { enabled });
      withdrawn = !enabled;
    },
    abandon(failureStageOrCode?: string): 'refused' | 'off' | 'unsaved' {
      if (packaged === null || input.started()) return 'refused';
      if (withdrawn) return 'off';
      withdrawn = true;
      try {
        const existing = readSaved(file).pendingReport;
        const code = normalizeSwitchFailureCode(failureStageOrCode, 'SWITCH_ROLLBACK_FAILED');
        save(existing
          ? { enabled: false, failed: true, pendingReport: { id: existing.id, code } }
          : { enabled: false, failed: true });
        return 'off';
      } catch {
        return 'unsaved';
      }
    },
    noteFailure(failureStageOrCode?: string): void {
      try {
        const current = readSaved(file);
        if (!current.pendingReport) return;
        const code = normalizeSwitchFailureCode(failureStageOrCode, 'PH_UNKNOWN');
        save({
          enabled: current.enabled === true,
          ...(current.failed ? { failed: true } : {}),
          pendingReport: { id: current.pendingReport.id, code },
        });
      } catch {
      }
    },
    peekPendingReport(): { id: string; code?: string; enabled: boolean; failed: boolean } | null {
      try {
        const current = readSaved(file);
        if (!current.pendingReport) return null;
        return {
          id: current.pendingReport.id,
          ...(current.pendingReport.code ? { code: current.pendingReport.code } : {}),
          enabled: current.enabled === true,
          failed: current.failed,
        };
      } catch {
        return null;
      }
    },
    consumePendingReport(): { id: string; code?: string; enabled: boolean; failed: boolean } | null {
      try {
        const current = readSaved(file);
        if (!current.pendingReport) return null;
        save({
          enabled: current.enabled === true,
          ...(current.failed ? { failed: true } : {}),
        });
        return {
          id: current.pendingReport.id,
          ...(current.pendingReport.code ? { code: current.pendingReport.code } : {}),
          enabled: current.enabled === true,
          failed: current.failed,
        };
      } catch {
        return null;
      }
    },
    clearPendingReport(): void {
      try {
        const current = readSaved(file);
        if (!current.pendingReport) return;
        save({
          enabled: current.enabled === true,
          ...(current.failed ? { failed: true } : {}),
        });
      } catch {
      }
    },
  };
}

export type HandoverSwitch = ReturnType<typeof createHandoverSwitch>;

let launch: HandoverSwitch | undefined;

export function installHandoverSwitch(input: Parameters<typeof createHandoverSwitch>[0]): HandoverSwitch {
  launch = createHandoverSwitch(input);
  return launch;
}

export function installedHandoverSwitch(): HandoverSwitch | undefined {
  return launch;
}
