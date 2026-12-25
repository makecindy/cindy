export type CrashDiagnosisCause = 'window-process-killed';

export interface CrashDiagnosisSummary {
  count: number;
  details: string;
  cause?: CrashDiagnosisCause;
}
export interface CrashDiagnosisEvidence extends CrashDiagnosisSummary {
  logs: string;
  logsUnavailable: boolean;
}
