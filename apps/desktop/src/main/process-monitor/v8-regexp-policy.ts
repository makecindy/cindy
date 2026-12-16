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

/**
 * arm64 上 V8 机器码使用进程级 256 MiB 保留区，独立于堆上限；正则编译出的原生码
 * 曾把它占满，导致主进程在堆仅用 ~14% 时 FatalProcessOutOfMemory 崩溃。
 * `--regexp-interpret-all` 让所有正则走字节码解释器，字节码位于普通堆内。
 * 代价是正则执行变慢。设置 XDT_REGEXP_NATIVE=1 可关闭此策略。
 * 该 flag 在正则编译时检查，需尽早调用。
 */
export function applyRegExpPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
  arch: string = process.arch,
  setFlags: (flags: string) => void = setFlagsFromString,
): RegExpPolicyDecision {
  const decision = decideRegExpPolicy(env, arch);
  if (decision.interpretAll) setFlags('--regexp-interpret-all');
  return decision;
}
