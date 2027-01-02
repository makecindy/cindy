import { app, ipcMain } from 'electron';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { CrashDiagnosisCause, CrashDiagnosisEvidence, CrashDiagnosisSummary } from '../shared/crashDiagnosis';
import { getPreviousRunReports, type PreviousRunReport } from './startup-diagnostics';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { collectLogsFromDisk } from './log-upload/collectRuntime';
import type { CollectRequest } from './log-upload/collect';
import type { CollectResult } from './log-upload/types';
import { isFatalCrashReason } from './log-upload/crashTriggers';
import { consumeLatchedStartupInterruptedResumeMarkerForRenderer } from './maker-host/startupInterruptedResume.js';

const WINDOW_PROCESS_KILLED_SHUTDOWN_REASON = 'render-process-gone:killed';
const RENDERER_CRASHED_SHUTDOWN_REASON = 'render-process-gone:crashed';
const RENDERER_OOM_SHUTDOWN_REASON = 'render-process-gone:oom';

function latestReport(rows: readonly PreviousRunReport[]): PreviousRunReport | undefined {
  let latest: PreviousRunReport | undefined;
  let latestAt = -Infinity;
  for (const row of rows) {
    const m = row.marker;
    const at = Date.parse(m?.exitedAt ?? m?.shutdownAt ?? m?.heartbeatAt ?? '');
    if (!latest || (Number.isFinite(at) && at >= latestAt)) {
      latest = row;
      latestAt = Number.isFinite(at) ? at : latestAt;
    }
  }
  return latest;
}

function classifyCause(rows: readonly PreviousRunReport[]): CrashDiagnosisCause | undefined {
  const reason = latestReport(rows)?.marker?.shutdownReason;
  if (reason === WINDOW_PROCESS_KILLED_SHUTDOWN_REASON) return 'window-process-killed';
  if (reason === RENDERER_CRASHED_SHUTDOWN_REASON) return 'renderer-crashed';
  if (reason === RENDERER_OOM_SHUTDOWN_REASON) return 'renderer-oom';
  return undefined;
}

export function createCrashDiagnosisService(deps: {
  reports(): readonly PreviousRunReport[];
  currentRunStartedAt: number;
  collect(request: CollectRequest): Promise<CollectResult>;
}) {
  let dismissed = false;
  let preparation: Promise<CrashDiagnosisEvidence | null> | null = null;
  function reports() {
    return deps.reports().filter((r) =>
      r.kind === 'abnormal' || r.kind === 'corrupt' ||
      ((r.kind === 'crash-exit' || r.kind === 'shutdown-incomplete') &&
        isFatalCrashReason(r.marker?.shutdownReason ?? '')),
    );
  }
  function summary(): CrashDiagnosisSummary | null {
    const rows = reports();
    if (dismissed || !rows.length) return null;
    return {
      count: rows.length,
      cause: classifyCause(rows),
      details: rows.slice(-10).map(({ kind, marker: m, aliveAtLeastSec }) => redactSensitiveText(JSON.stringify({
        kind, version: m?.version, startedAt: m?.startedAt,
        lastHeartbeatAt: m?.heartbeatAt, shutdownAt: m?.shutdownAt,
        exitedAt: m?.exitedAt, reason: m?.shutdownReason, exitCode: m?.exitCode,
        aliveAtLeastSec,
        heartbeatIntervalSec: m?.heartbeatIntervalMs ? Math.round(m.heartbeatIntervalMs / 1000) : null,
      }))).join('\n'),
    };
  }
  return {
    summary,
    dismiss() { dismissed = true; },
    prepare(): Promise<CrashDiagnosisEvidence | null> {
      if (preparation) return preparation;
      const info = summary();
      if (!info) return Promise.resolve(null);
      const anchors = reports().flatMap(({ marker: m }) => {
        const at = Date.parse(m?.exitedAt ?? m?.shutdownAt ?? m?.heartbeatAt ?? '');
        return Number.isFinite(at) ? [at] : [];
      });
      preparation = (async () => {
        if (!anchors.length) return { ...info, logs: '', logsUnavailable: true };
        try {
          const result = await deps.collect({ reason: 'manual', anchors });
          const distance = (ts: string) => Math.min(...anchors.map((at) => Math.abs(Date.parse(ts) - at)));
          const nearby = result.records.filter((r) =>
            Date.parse(r.ts) < deps.currentRunStartedAt && distance(r.ts) <= 5 * 60_000,
          ).sort((a, b) => distance(a.ts) - distance(b.ts));
          const selected: { time: number; line: string }[] = [];
          let size = 0;
          for (const record of nearby.slice(0, 100)) {
            const line = JSON.stringify(record);
            if (size + line.length + 1 > 16_000) break;
            selected.push({ time: Date.parse(record.ts), line });
            size += line.length + 1;
          }
          const logs = selected.sort((a, b) => a.time - b.time).map(({ line }) => line).join('\n');
          return { ...info, logs, logsUnavailable: !logs };
        } catch {
          return { ...info, logs: '', logsUnavailable: true };
        }
      })();
      return preparation;
    },
  };
}

export function initCrashDiagnosisService(hostClientMode = false): void {
  const service = createCrashDiagnosisService({
    reports: getPreviousRunReports,
    collect: collectLogsFromDisk,
    currentRunStartedAt: Date.now() - process.uptime() * 1000,
  });
  ipcMain.handle('crash-diagnosis:get', (event) => {
    assertTrustedAppRendererEvent(event);
    return service.summary();
  });
  ipcMain.handle('crash-diagnosis:prepare', (event) => {
    assertTrustedAppRendererEvent(event);
    return service.prepare();
  });
  ipcMain.handle('crash-diagnosis:dismiss', (event) => {
    assertTrustedAppRendererEvent(event);
    service.dismiss();
  });
  ipcMain.handle('startup:consume-resume-interrupted-tasks', (event) => {
    assertTrustedAppRendererEvent(event);
    return !hostClientMode && consumeLatchedStartupInterruptedResumeMarkerForRenderer(app.getPath('userData'));
  });
}
