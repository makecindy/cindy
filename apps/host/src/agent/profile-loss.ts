import { AdmissionError } from '@cindy/maker-core/handover-gate';

export type ProfileLossPlace =
  | 'singleton-disconnect' | 'singleton-exit' | 'singleton-error' | 'singleton-lock' | 'singleton-watch'
  | 'registration-change' | 'registration-stamp' | 'registration-watch';

interface ProfileLoss {
  place: ProfileLossPlace | 'released' | 'other';
  detail?: string;
}

const losses = new WeakMap<AdmissionError, ProfileLoss>();

function describe(detail: unknown): string | undefined {
  if (detail === undefined || detail === null) return undefined;
  return detail instanceof Error ? (detail as NodeJS.ErrnoException).code ?? detail.name : String(detail);
}

export function profileLoss(code: AdmissionError['code'], place: ProfileLoss['place'], detail?: unknown): AdmissionError {
  const lost = new AdmissionError(code);
  const described = describe(detail);
  losses.set(lost, described === undefined ? { place } : { place, detail: described });
  return lost;
}

export function observeProfileLoss(signal: AbortSignal | undefined, log: (loss: ProfileLoss) => void) {
  const seen = new WeakSet<object>();
  const report = (reason: unknown) => {
    if (typeof reason !== 'object' || reason === null || seen.has(reason)) return;
    seen.add(reason);
    const loss = losses.get(reason as AdmissionError) ?? { place: 'other', detail: describe(reason) };
    if (loss.place !== 'released') log(loss);
  };
  if (signal?.aborted) report(signal.reason);
  else signal?.addEventListener('abort', () => report(signal.reason), { once: true });
  return report;
}
