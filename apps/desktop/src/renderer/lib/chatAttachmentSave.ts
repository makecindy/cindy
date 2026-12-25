import { i18n } from '@/i18n';
import {
  attachmentExtension,
  isDangerousAttachmentName,
} from '../../shared/attachmentSafety';
import { toast } from './toast';
import { fetchChatFileWithToasts } from './remoteFileOpen';
import { isRemoteFileOrigin, type SessionFileOrigin } from './sessionFileOrigin';

export interface ChatAttachmentFile {
  name: string;
  path: string;
}

type SaveResult = Awaited<ReturnType<typeof window.electronAPI.saveChatAttachmentAs>>;

export interface ChatAttachmentSaveDeps {
  platform: string;
  stageDangerous(params: {
    sourcePath: string;
    suggestedName: string;
  }): ReturnType<typeof window.electronAPI.stageChatAttachment>;
  cleanupStaged?: (filePaths: readonly string[]) => Promise<void>;
  fetchRemoteFile(
    origin: Exclude<SessionFileOrigin, { kind: 'local' }>,
    workingDir: string,
    sourcePath: string,
  ): Promise<string | null>;
  saveAs(params: { sourcePath: string; suggestedName: string }): Promise<SaveResult>;
  success(message: string): void;
  warning(message: string): void;
  error(message: string): void;
}

const MANAGED_CACHE_DIR_SEGMENTS = new Set(['chat-attachment-cache', 'remote-file-cache']);

export function isDowngradedBinCacheAttachment(file: ChatAttachmentFile): boolean {
  return attachmentExtension(file.path) === '.bin' && attachmentExtension(file.name) !== '.bin';
}

export function isManagedAttachmentCachePath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  if (segments.length < 2) return false;
  return segments
    .slice(0, -1)
    .some((segment) => MANAGED_CACHE_DIR_SEGMENTS.has(segment.toLowerCase()));
}

export function canRevealChatFileInFolder(
  origin: SessionFileOrigin,
  file: ChatAttachmentFile,
): boolean {
  if (isRemoteFileOrigin(origin) || !file.path) return false;
  return !isDowngradedBinCacheAttachment(file) && !isManagedAttachmentCachePath(file.path);
}

export function isSafetyDowngradedAttachment(file: ChatAttachmentFile): boolean {
  return (
    isDangerousAttachmentName(file.name) ||
    isDangerousAttachmentName(file.path) ||
    isDowngradedBinCacheAttachment(file)
  );
}

export function isAttachmentUnsupportedOnPlatform(fileName: string, platform: string): boolean {
  const ext = attachmentExtension(fileName);
  if (platform === 'darwin') return ext === '.exe' || ext === '.msi';
  if (platform === 'win32') return ext === '.dmg' || ext === '.pkg' || ext === '.app';
  if (platform === 'linux') {
    return ext === '.exe' || ext === '.msi' || ext === '.dmg' || ext === '.pkg' || ext === '.app';
  }
  return false;
}

function defaultDeps(): ChatAttachmentSaveDeps {
  return {
    platform: window.electronAPI.platform,
    stageDangerous: (params) => window.electronAPI.stageChatAttachment(params),
    cleanupStaged: (filePaths) => window.electronAPI.cleanupStagedChatAttachments(filePaths),
    fetchRemoteFile: fetchChatFileWithToasts,
    saveAs: (params) => window.electronAPI.saveChatAttachmentAs(params),
    success: (message) => {
      toast.success(message);
    },
    warning: (message) => {
      toast.warning(message);
    },
    error: (message) => {
      toast.error(message);
    },
  };
}

export async function saveChatAttachmentWithToasts(
  ctx: { origin: SessionFileOrigin; workingDir: string },
  file: ChatAttachmentFile,
  deps: ChatAttachmentSaveDeps = defaultDeps(),
): Promise<'saved' | 'canceled' | 'failed'> {
  let sourcePath = isRemoteFileOrigin(ctx.origin)
    ? await deps.fetchRemoteFile(ctx.origin, ctx.workingDir, file.path)
    : file.path;
  if (!sourcePath) return 'failed';
  let stagedForSave: string | null = null;

  if (
    !isRemoteFileOrigin(ctx.origin) &&
    (isDangerousAttachmentName(file.name) || isDangerousAttachmentName(sourcePath)) &&
    attachmentExtension(sourcePath) !== '.bin'
  ) {
    try {
      const staged = await deps.stageDangerous({
        sourcePath,
        suggestedName: file.name,
      });
      if (!staged.success) {
        deps.error(i18n.t('chat.userMessage.attachmentSaveForbidden'));
        return 'failed';
      }
      sourcePath = staged.path;
      stagedForSave = staged.path;
    } catch {
      deps.error(i18n.t('chat.userMessage.attachmentSaveFailed'));
      return 'failed';
    }
  }

  const cleanupStagedForSave = () => {
    if (!stagedForSave || !deps.cleanupStaged) return;
    void deps.cleanupStaged([stagedForSave]).catch(() => undefined);
  };

  let result: SaveResult;
  try {
    result = await deps.saveAs({ sourcePath, suggestedName: file.name });
  } catch {
    cleanupStagedForSave();
    deps.error(i18n.t('chat.userMessage.attachmentSaveFailed'));
    return 'failed';
  }

  cleanupStagedForSave();

  if (result.status === 'canceled') return 'canceled';
  if (result.status === 'saved') {
    if (isAttachmentUnsupportedOnPlatform(file.name, deps.platform)) {
      deps.warning(i18n.t('chat.userMessage.attachmentSavedUnsupported', { name: file.name }));
    } else {
      deps.success(i18n.t('chat.userMessage.attachmentSaved', { name: file.name }));
    }
    return 'saved';
  }

  if (result.code === 'not_found' || result.code === 'not_file') {
    deps.error(i18n.t('chat.userMessage.attachmentSourceMissing'));
  } else if (result.code === 'invalid_source' || result.code === 'forbidden') {
    deps.error(i18n.t('chat.userMessage.attachmentSaveForbidden'));
  } else {
    deps.error(i18n.t('chat.userMessage.attachmentSaveFailed'));
  }
  return 'failed';
}
