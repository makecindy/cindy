import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

export type NativeFileSaveOutcome = 'saved' | 'cancelled';

export type NativeFileSave = (
  sourceUri: string,
  fileName: string,
  mimeType?: string,
) => Promise<NativeFileSaveOutcome>;

type FileSaveModule = {
  saveFileAs?: NativeFileSave;
};

const FAILURE_STAGES: Record<string, string> = {
  ERR_FILE_SAVE_BUSY: 'start',
  ERR_FILE_SAVE_OPEN: 'open',
  ERR_FILE_SAVE_FAILED: 'write',
  ERR_FILE_SAVE_CLOSED: 'closed',
};

function logSaveFailure(stage: string, code: string) {
  mobileDebugLog('warn', 'files', 'file save failed', { operation: 'file-save', stage, code });
}

function failureCode(error: unknown): string {
  const raw = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(FAILURE_STAGES, raw)
    ? raw
    : 'ERR_FILE_SAVE_UNKNOWN';
}

export function nativeFileSave(): NativeFileSave | undefined {
  if (Platform.OS !== 'android') return undefined;
  try {
    const module = requireOptionalNativeModule<FileSaveModule>('CindyIncomingShare');
    const method = module?.saveFileAs;
    if (typeof method !== 'function') return undefined;
    return async (sourceUri, fileName, mimeType) => {
      let outcome: NativeFileSaveOutcome;
      try {
        outcome = await method.call(module, sourceUri, fileName, mimeType);
      } catch (error) {
        const code = failureCode(error);
        logSaveFailure(FAILURE_STAGES[code] ?? 'native', code);
        throw error;
      }
      if (outcome !== 'saved' && outcome !== 'cancelled') {
        logSaveFailure('result', 'ERR_FILE_SAVE_UNEXPECTED_OUTCOME');
      }
      return outcome;
    };
  } catch {
    return undefined;
  }
}

export function safeSaveFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
}
