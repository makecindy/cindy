/** Opt-in only for same-account mobile controllers. */
export const CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1 = 'phone-diagnostics-v1';

/** Carried by the existing interaction request and pending snapshot channels. */
export interface PhoneDiagnosticSnapshot {
  kind: 'phone_diagnostics';
  requestId: string;
  revision: number;
  purpose: string;
  computerName: string;
}
