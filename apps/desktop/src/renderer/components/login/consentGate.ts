export type ConsentStamp = {
  step: string;
  busy: boolean;
  authenticated: boolean;
};

export function makeConsentStamp(
  step: string | undefined,
  busy: boolean,
  authenticated: boolean,
): ConsentStamp {
  return { step: step ?? 'unknown', busy, authenticated };
}

export function canResumePendingConsent(
  saved: ConsentStamp,
  current: ConsentStamp,
): boolean {
  if (current.authenticated || current.busy) return false;
  return current.step === saved.step;
}
