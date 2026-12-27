import './expoRuntimeShim';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

export type NativeFileSaveOutcome = 'saved' | 'cancelled';

export type NativeFileSave = (
  sourceUri: string,
  fileName: string,
  mimeType?: string,
) => Promise<NativeFileSaveOutcome>;

type FileSaveModule = {
  saveFileAs?: NativeFileSave;
};

export function nativeFileSave(): NativeFileSave | undefined {
  if (Platform.OS !== 'android') return undefined;
  try {
    const module = requireOptionalNativeModule<FileSaveModule>('CindyIncomingShare');
    const method = module?.saveFileAs;
    if (typeof method !== 'function') return undefined;
    return (sourceUri, fileName, mimeType) => method.call(module, sourceUri, fileName, mimeType);
  } catch {
    return undefined;
  }
}

export function safeSaveFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
}
