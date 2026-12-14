export const CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1 = 'phone-diagnostics-v1';

export interface PhoneDiagnosticSnapshot {
  kind: 'phone_diagnostics';
  requestId: string;
  revision: number;
  purpose: string;
  computerName: string;
}
