import path from 'node:path';

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export type ChatAttachmentSaveErrorCode =
  'invalid_source' | 'forbidden' | 'not_found' | 'not_file' | 'dialog_failed' | 'copy_failed';

export type ChatAttachmentSaveResult =
  | { status: 'saved'; savedPath: string }
  | { status: 'canceled' }
  | { status: 'error'; code: ChatAttachmentSaveErrorCode };

export interface ChatAttachmentSourceStat {
  dev: bigint;
  ino: bigint;
  isFile(): boolean;
}

export interface ChatAttachmentOpenedSource {
  stat(): Promise<ChatAttachmentSourceStat>;
  copyTo(targetPath: string): Promise<void>;
  close(): Promise<void>;
}

export interface ChatAttachmentSaveDeps {
  isPathAllowed(filePath: string): boolean;
  realpath(filePath: string): Promise<string>;
  stat(filePath: string): Promise<ChatAttachmentSourceStat>;
  openSource(filePath: string): Promise<ChatAttachmentOpenedSource>;
  showSaveDialog(opts: { defaultPath: string }): Promise<{ canceled: boolean; filePath?: string }>;
  getDownloadsDir(): string;
  getAllowedSourceRoots(): readonly string[];
}

function isPathInsideRoot(filePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, filePath);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isSameFileObject(
  expected: ChatAttachmentSourceStat,
  actual: ChatAttachmentSourceStat,
): boolean {
  return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
}

export function sanitizeAttachmentSaveName(raw: unknown): string {
  const base = (typeof raw === 'string' ? raw : '').split(/[\\/]/).pop() ?? '';
  let cleaned = base
    // eslint-disable-next-line no-control-regex -- 控制字符是显式清洗目标
    .replace(/[\u0000-\u001f<>:"|?*]/g, '')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  if (!cleaned || cleaned === '..') return 'download.bin';
  if (cleaned.length > 128) cleaned = cleaned.slice(-128);
  if (WINDOWS_RESERVED_BASENAME_RE.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned;
}

export function createChatAttachmentSaveHandler(deps: ChatAttachmentSaveDeps) {
  return async function saveChatAttachment(params: {
    sourcePath?: unknown;
    suggestedName?: unknown;
  }): Promise<ChatAttachmentSaveResult> {
    const sourcePath = typeof params?.sourcePath === 'string' ? params.sourcePath : '';
    if (!sourcePath || !path.isAbsolute(sourcePath)) {
      return { status: 'error', code: 'invalid_source' };
    }
    if (!deps.isPathAllowed(sourcePath)) {
      return { status: 'error', code: 'forbidden' };
    }

    let resolvedSourcePath: string;
    try {
      resolvedSourcePath = await deps.realpath(sourcePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return { status: 'error', code: code === 'ENOENT' ? 'not_found' : 'forbidden' };
    }
    if (!deps.isPathAllowed(resolvedSourcePath)) {
      return { status: 'error', code: 'forbidden' };
    }

    let sourceIsInControlledCache = false;
    try {
      for (const root of deps.getAllowedSourceRoots()) {
        if (!root || !path.isAbsolute(root)) continue;
        try {
          const resolvedRoot = await deps.realpath(root);
          if (isPathInsideRoot(resolvedSourcePath, resolvedRoot)) {
            sourceIsInControlledCache = true;
            break;
          }
        } catch {
        }
      }
    } catch {
      return { status: 'error', code: 'forbidden' };
    }
    if (!sourceIsInControlledCache) {
      return { status: 'error', code: 'forbidden' };
    }

    let validatedSourceStat: ChatAttachmentSourceStat;
    try {
      const stat = await deps.stat(resolvedSourcePath);
      if (!stat.isFile()) return { status: 'error', code: 'not_file' };
      validatedSourceStat = stat;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return { status: 'error', code: code === 'ENOENT' ? 'not_found' : 'not_file' };
    }

    let dialogResult: { canceled: boolean; filePath?: string };
    try {
      dialogResult = await deps.showSaveDialog({
        defaultPath: path.join(
          deps.getDownloadsDir(),
          sanitizeAttachmentSaveName(params?.suggestedName),
        ),
      });
    } catch {
      return { status: 'error', code: 'dialog_failed' };
    }
    if (dialogResult.canceled || !dialogResult.filePath) return { status: 'canceled' };

    let openedSource: ChatAttachmentOpenedSource | null = null;
    try {
      openedSource = await deps.openSource(resolvedSourcePath);
      const openedStat = await openedSource.stat();
      if (!openedStat.isFile()) return { status: 'error', code: 'not_file' };
      if (!isSameFileObject(validatedSourceStat, openedStat)) {
        return { status: 'error', code: 'forbidden' };
      }
      await openedSource.copyTo(dialogResult.filePath);
      return { status: 'saved', savedPath: dialogResult.filePath };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return { status: 'error', code: 'not_found' };
      if (code === 'ELOOP') return { status: 'error', code: 'forbidden' };
      return { status: 'error', code: 'copy_failed' };
    } finally {
      if (openedSource) await openedSource.close().catch(() => undefined);
    }
  };
}
