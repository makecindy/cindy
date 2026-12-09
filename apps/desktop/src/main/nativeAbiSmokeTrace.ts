import { appendFileSync } from 'node:fs';
import path from 'node:path';

export function appendNativeAbiSmokeTrace(file: string, stage: string): void {
  appendFileSync(file, `${new Date().toISOString()} ${stage}\n`);
}

export function traceNativeAbiSmoke(stage: string): boolean {
  const file = process.env.CINDY_NATIVE_ABI_SMOKE_TRACE;
  if (file && path.isAbsolute(file) && process.argv.includes('--smoke-test') && process.argv.includes('--smoke-native-abi')) {
    appendNativeAbiSmokeTrace(file, stage);
    return true;
  }
  return false;
}
