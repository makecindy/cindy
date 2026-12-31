import { Directory, File, Paths } from "expo-file-system";

const MARKDOWN_EXPORT_DIR_NAME = "conversation-share-markdown";
const SHARE_MARKDOWN_RETAIN_COUNT = 3;
const SHARE_MARKDOWN_CLEANUP_BATCH = 8;
const SHARE_MARKDOWN_MIME_TYPE = "text/markdown";

export type ConversationShareMarkdownWriteStage =
  | "create_dir"
  | "write_file"
  | "empty_file";

export type ConversationShareMarkdownErrorCode =
  | "ENOSPC"
  | "EACCES"
  | "EPERM"
  | "EROFS"
  | "ENOENT"
  | "ENAMETOOLONG"
  | "EIO"
  | "EMPTY_FILE"
  | "UNKNOWN";

export class ConversationShareMarkdownWriteError extends Error {
  readonly stage: ConversationShareMarkdownWriteStage;
  readonly code: ConversationShareMarkdownErrorCode;

  constructor(
    stage: ConversationShareMarkdownWriteStage,
    code: ConversationShareMarkdownErrorCode,
  ) {
    super(`conversation share markdown ${stage} failed (${code})`);
    this.name = "ConversationShareMarkdownWriteError";
    this.stage = stage;
    this.code = code;
  }
}

export function classifyConversationShareMarkdownErrorCode(
  error: unknown,
): ConversationShareMarkdownErrorCode {
  const rawCode =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code.trim().toUpperCase()
      : "";
  const rawMessage =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  const combined = `${rawCode} ${rawMessage}`.toLowerCase();

  if (rawCode === "ENOSPC" || /enospc|no space|disk full|storage full/.test(combined)) {
    return "ENOSPC";
  }
  if (rawCode === "EACCES" || /eacces|permission denied/.test(combined)) {
    return "EACCES";
  }
  if (rawCode === "EPERM" || /eperm|operation not permitted/.test(combined)) {
    return "EPERM";
  }
  if (rawCode === "EROFS" || /erofs|read-only/.test(combined)) {
    return "EROFS";
  }
  if (rawCode === "ENOENT" || /enoent|no such file/.test(combined)) {
    return "ENOENT";
  }
  if (rawCode === "ENAMETOOLONG" || /enametoolong|name too long/.test(combined)) {
    return "ENAMETOOLONG";
  }
  if (rawCode === "EIO" || /\beio\b|i\/o error/.test(combined)) {
    return "EIO";
  }
  return "UNKNOWN";
}

export interface ConversationShareMarkdownTemp {
  uri: string;
  cleanupUri: string;
}

export async function writeConversationShareMarkdownTemp(
  content: string,
  filename: string,
): Promise<ConversationShareMarkdownTemp> {
  let cleanupUri: string | null = null;
  let stage: ConversationShareMarkdownWriteStage = "create_dir";
  try {
    const root = new Directory(Paths.cache, MARKDOWN_EXPORT_DIR_NAME);
    root.create({ intermediates: true, idempotent: true });
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const entryDirectory = new Directory(root, `md-${unique}`);
    entryDirectory.create({ intermediates: true, idempotent: true });
    cleanupUri = entryDirectory.uri;
    stage = "write_file";
    const file = new File(entryDirectory, filename);
    const FileSystem = await import("expo-file-system/legacy");
    await FileSystem.writeAsStringAsync(file.uri, content, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    if ((file.size ?? 0) > 0) {
      return { uri: file.uri, cleanupUri: entryDirectory.uri };
    }
    stage = "empty_file";
    await deleteConversationShareMarkdownTemp(entryDirectory.uri);
    cleanupUri = null;
    throw new ConversationShareMarkdownWriteError("empty_file", "EMPTY_FILE");
  } catch (error) {
    if (cleanupUri) await deleteConversationShareMarkdownTemp(cleanupUri);
    if (error instanceof ConversationShareMarkdownWriteError) throw error;
    throw new ConversationShareMarkdownWriteError(
      stage,
      classifyConversationShareMarkdownErrorCode(error),
    );
  }
}

function directoryTimestamp(entry: Directory): number {
  try {
    const info = entry.info();
    return info.modificationTime ?? info.creationTime ?? 0;
  } catch {
    return 0;
  }
}

export async function cleanupConversationShareMarkdownTemps(): Promise<void> {
  try {
    const root = new Directory(Paths.cache, MARKDOWN_EXPORT_DIR_NAME);
    if (!root.exists) return;
    const entries = root
      .list()
      .filter(
        (entry): entry is Directory =>
          entry instanceof Directory
          && entry.name.startsWith("md-")
          && entry.exists,
      )
      .map((entry) => ({ entry, timestamp: directoryTimestamp(entry) }))
      .sort((left, right) => right.timestamp - left.timestamp);
    const stale = entries.slice(
      SHARE_MARKDOWN_RETAIN_COUNT,
      SHARE_MARKDOWN_RETAIN_COUNT + SHARE_MARKDOWN_CLEANUP_BATCH,
    );
    if (stale.length === 0) return;
    const FileSystem = await import("expo-file-system/legacy");
    await Promise.all(
      stale.map(async ({ entry }) => {
        try {
          await FileSystem.deleteAsync(entry.uri, { idempotent: true });
        } catch {
        }
      }),
    );
  } catch {
  }
}

export async function deleteConversationShareMarkdownTemp(uri: string): Promise<void> {
  if (!uri) return;
  try {
    const FileSystem = await import("expo-file-system/legacy");
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
  }
}

export interface RunConversationMarkdownShareParams {
  content: string;
  filename: string;
  isOperationActive(): boolean;
  isContextCurrent(): boolean;
  exitForShare(): () => boolean;
  onBusyChange(busy: boolean): void;
  onError(error: unknown): void;
  cleanupTemps?: () => Promise<void>;
  writeTemp?: (content: string, filename: string) => Promise<ConversationShareMarkdownTemp | null>;
  deleteTemp?: (uri: string) => Promise<void>;
  shareFile?: (uri: string, options: { mimeType: string }) => Promise<void>;
}

export async function runConversationMarkdownShare(
  params: RunConversationMarkdownShareParams,
): Promise<boolean> {
  const cleanupTemps = params.cleanupTemps ?? cleanupConversationShareMarkdownTemps;
  const writeTemp = params.writeTemp ?? writeConversationShareMarkdownTemp;
  const deleteTemp = params.deleteTemp ?? deleteConversationShareMarkdownTemp;
  const shareFile =
    params.shareFile
    ?? (async (uri: string, options: { mimeType: string }) => {
      const sharing = await import("expo-sharing");
      await sharing.shareAsync(uri, options);
    });

  let temp: ConversationShareMarkdownTemp | null = null;
  let shareCompleted = false;
  let restoreShareSelection: (() => boolean) | undefined;
  params.onBusyChange(true);
  try {
    await cleanupTemps();
    if (!params.isOperationActive()) return false;
    temp = await writeTemp(params.content, params.filename);
    if (!params.isOperationActive()) return false;
    if (!temp) {
      throw new ConversationShareMarkdownWriteError("write_file", "UNKNOWN");
    }
    const sharingModule = params.shareFile ? null : await import("expo-sharing");
    if (!params.isOperationActive()) return false;
    restoreShareSelection = params.exitForShare();
    if (sharingModule) {
      await sharingModule.shareAsync(temp.uri, { mimeType: SHARE_MARKDOWN_MIME_TYPE });
    } else {
      await shareFile(temp.uri, { mimeType: SHARE_MARKDOWN_MIME_TYPE });
    }
    shareCompleted = true;
    return true;
  } catch (error) {
    if (!params.isContextCurrent()) return false;
    if (restoreShareSelection ? !restoreShareSelection() : !params.isOperationActive()) {
      return false;
    }
    params.onError(error);
    return false;
  } finally {
    if (!shareCompleted && temp) await deleteTemp(temp.cleanupUri);
    params.onBusyChange(false);
  }
}
