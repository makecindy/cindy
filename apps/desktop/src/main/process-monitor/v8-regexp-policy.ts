import { setFlagsFromString } from 'node:v8';

export type RegExpPolicyReason = 'arm64-code-range' | 'opt-out' | 'not-applicable';

export interface RegExpPolicyDecision {
  interpretAll: boolean;
  reason: RegExpPolicyReason;
}

export const REGEXP_NATIVE_OPT_OUT_ENV = 'XDT_REGEXP_NATIVE';

export function decideRegExpPolicy(
  env: Readonly<Record<string, string | undefined>>,
  arch: string,
): RegExpPolicyDecision {
  if (env[REGEXP_NATIVE_OPT_OUT_ENV] === '1') return { interpretAll: false, reason: 'opt-out' };
  if (arch === 'arm64') return { interpretAll: true, reason: 'arm64-code-range' };
  return { interpretAll: false, reason: 'not-applicable' };
}

export function applyRegExpPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
  arch: string = process.arch,
  setFlags: (flags: string) => void = setFlagsFromString,
): RegExpPolicyDecision {
  const decision = decideRegExpPolicy(env, arch);
  if (decision.interpretAll) {
    setFlags('--regexp-interpret-all');
    setFlags('--no-regexp-tier-up');
  }
  return decision;
}
