import { Directory, File, Paths } from "expo-file-system";

const MARKDOWN_EXPORT_DIR_NAME = "conversation-share-markdown";
const SHARE_MARKDOWN_RETAIN_COUNT = 3;
const SHARE_MARKDOWN_CLEANUP_BATCH = 8;
const SHARE_MARKDOWN_MIME_TYPE = "text/markdown";

export interface ConversationShareMarkdownTemp {
  uri: string;
  cleanupUri: string;
}

export async function writeConversationShareMarkdownTemp(
  content: string,
  filename: string,
): Promise<ConversationShareMarkdownTemp | null> {
  let cleanupUri: string | null = null;
  try {
    const root = new Directory(Paths.cache, MARKDOWN_EXPORT_DIR_NAME);
    root.create({ intermediates: true, idempotent: true });
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const entryDirectory = new Directory(root, `md-${unique}`);
    entryDirectory.create({ intermediates: true, idempotent: true });
    cleanupUri = entryDirectory.uri;
    const file = new File(entryDirectory, filename);
    const FileSystem = await import("expo-file-system/legacy");
    await FileSystem.writeAsStringAsync(file.uri, content, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    if ((file.size ?? 0) > 0) {
      return { uri: file.uri, cleanupUri: entryDirectory.uri };
    }
    await deleteConversationShareMarkdownTemp(entryDirectory.uri);
    return null;
  } catch {
    if (cleanupUri) await deleteConversationShareMarkdownTemp(cleanupUri);
    return null;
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
    if (!temp) throw new Error("conversation share markdown write failed");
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
