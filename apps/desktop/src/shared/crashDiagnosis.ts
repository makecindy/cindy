export type CrashDiagnosisCause = 'window-process-killed' | 'renderer-crashed' | 'renderer-oom';

export interface CrashDiagnosisSummary {
  count: number;
  details: string;
  cause?: CrashDiagnosisCause;
}
export interface CrashDiagnosisEvidence extends CrashDiagnosisSummary {
  logs: string;
  logsUnavailable: boolean;
}
