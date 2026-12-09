import type { AttachedFile } from './fileTypes';
import { createLogger } from './logger';

const log = createLogger('ChatAttachmentStageCleanup');

function stagedPaths(
  files: readonly Pick<AttachedFile, 'path' | 'stagedPathShared'>[],
): string[] {
  return [
    ...new Set(
      files
        .filter((file) => file.stagedPathShared !== true)
        .map((file) => file.path)
        .filter((filePath): filePath is string =>
          typeof filePath === 'string' && filePath.toLowerCase().endsWith('.bin'),
        ),
    ),
  ];
}

export function cleanupStagedChatAttachmentFiles(
  files: readonly Pick<AttachedFile, 'path' | 'stagedPathShared'>[],
): void {
  const paths = stagedPaths(files);
  if (paths.length === 0) return;
  try {
    void window.electronAPI.cleanupStagedChatAttachments(paths).catch((error: unknown) => {
      log.warn('staged attachment cleanup failed', error);
    });
  } catch (error) {
    log.warn('staged attachment cleanup failed', error);
  }
}

