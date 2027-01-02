import * as FileSystem from 'expo-file-system/legacy';
import type { AnnotationStroke } from './imageAnnotationModel';

export interface ComposerAnnotationEditMeta {
  strokes: AnnotationStroke[];
  sourceUri: string;
  sourceMimeType: string;
  baseAnnotated?: boolean;
}

export interface ComposerAnnotationAttachmentSnapshot {
  meta: Record<string, ComposerAnnotationEditMeta>;
  generatedFiles: Record<string, string[]>;
}

export function discardComposerAnnotationSnapshot(
  snapshot: ComposerAnnotationAttachmentSnapshot | undefined,
): void {
  if (!snapshot) return;
  const files = new Set(Object.values(snapshot.generatedFiles).flat());
  for (const file of files) {
    void FileSystem.deleteAsync(file, { idempotent: true }).catch(() => undefined);
  }
}
