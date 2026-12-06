import { Directory, File, Paths } from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { HistoryDiskIO } from './historyDiskStore';

export interface NativeHistoryStorage {
  /** Ensures the target directory under Documents/files is excluded from iCloud / Android backup. */
  excludeFromBackup(directoryUri: string): Promise<boolean>;
}

export interface HistoryDiskIOOptions {
  /**
   * `document` stores bounded user-viewed history in `Paths.document` ONLY after native backup
   * exclusion (`CindyHistoryStorage.excludeFromBackup`) is confirmed, falling back to `Paths.cache`
   * on older native binaries so un-excluded caches never enter iCloud or Android backup.
   * `cache` keeps unbounded/fallback stores strictly in `Paths.cache`.
   */
  storage?: 'document' | 'cache';
  /** Test seam overriding the native backup-exclusion probe. */
  excludeFromBackup?: ((directoryUri: string) => Promise<boolean>) | null;
}

function defaultNativeExcludeFromBackup(): ((directoryUri: string) => Promise<boolean>) | null {
  try {
    const native = requireOptionalNativeModule<NativeHistoryStorage>('CindyHistoryStorage');
    if (typeof native?.excludeFromBackup === 'function') {
      return (uri) => native.excludeFromBackup(uri);
    }
  } catch {
    // Old native binary or non-native test host: fall back to cache storage.
  }
  return null;
}

/**
 * Private app file storage for conversation caches. When `storage: 'document'` (default for
 * `history-views-v1`), writes land in backup-excluded `Paths.document` on native builds that ship
 * `CindyHistoryStorage` while transparently reading and cleaning legacy files stored under
 * `Paths.cache`; older native binaries receiving a JS OTA stay on `Paths.cache`.
 */
const pathUriOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : (value as { uri?: string } | null | undefined)?.uri;

export function createHistoryDiskIO(
  directoryName = 'history-views-v1',
  options?: HistoryDiskIOOptions,
): HistoryDiskIO & { exists(name: string): Promise<boolean> } {
  const preferDocument = (options?.storage ?? 'document') === 'document';
  const documentUri = pathUriOf(Paths.document);
  const cacheUri = pathUriOf(Paths.cache);
  const hasDistinctDocument = preferDocument && !!documentUri && documentUri !== cacheUri;
  const documentDirectory = hasDistinctDocument ? new Directory(Paths.document, directoryName) : null;
  const cacheDirectory = new Directory(Paths.cache ?? Paths.document, directoryName);
  const excludeFromBackupFn = options && 'excludeFromBackup' in options
    ? (options.excludeFromBackup ?? null)
    : (documentDirectory ? defaultNativeExcludeFromBackup() : null);

  let documentBackupExcluded = false;
  let documentBackupRefused = false;
  let backupExclusionAttempt: Promise<boolean> | null = null;
  let loggedLayer: 'document' | 'cache' | null = null;

  const logStorageLayer = (layer: 'document' | 'cache', reason: string) => {
    if (loggedLayer === layer) return;
    loggedLayer = layer;
    mobileDebugLog('info', 'recovery', 'history disk storage layer', {
      dir: directoryName,
      layer,
      reason,
    });
  };

  const ensureDocumentBackupExcluded = async (): Promise<boolean> => {
    if (!documentDirectory) return false;
    if (documentBackupExcluded) return true;
    if (documentBackupRefused) return false;
    if (!excludeFromBackupFn) {
      logStorageLayer('cache', 'native-module-absent');
      return false;
    }
    if (!backupExclusionAttempt) {
      backupExclusionAttempt = Promise.resolve()
        .then(() => excludeFromBackupFn(documentDirectory.uri))
        .then((excluded) => {
          if (excluded) {
            documentBackupExcluded = true;
            logStorageLayer('document', 'backup-excluded');
            return true;
          }
          documentBackupRefused = true;
          logStorageLayer('cache', 'exclude-refused');
          return false;
        })
        .catch(() => {
          logStorageLayer('cache', 'exclude-error');
          return false;
        })
        .finally(() => { backupExclusionAttempt = null; });
    }
    return backupExclusionAttempt;
  };

  const listDir = (dir: Directory) =>
    dir.exists ? dir.list().filter(item => item instanceof File).map(item => item.name) : [];

  const io: HistoryDiskIO & { exists(name: string): Promise<boolean> } = {
    async exists(name) {
      if (documentDirectory && new File(documentDirectory, name).exists) return true;
      return new File(cacheDirectory, name).exists;
    },
    async files() {
      const names = new Set<string>(listDir(cacheDirectory));
      if (documentDirectory) {
        for (const name of listDir(documentDirectory)) names.add(name);
      }
      return [...names];
    },
    async read(name) {
      if (documentDirectory) {
        const docFile = new File(documentDirectory, name);
        if (docFile.exists) return docFile.text();
      }
      const cacheFile = new File(cacheDirectory, name);
      if (cacheFile.exists) return cacheFile.text();
      return null;
    },
    async write(name, text) {
      const useDocument = documentDirectory !== null && await ensureDocumentBackupExcluded();
      const targetDirectory = useDocument ? documentDirectory! : cacheDirectory;
      targetDirectory.create({ intermediates: true, idempotent: true });
      const temporary = new File(targetDirectory, `${name}.tmp`);
      const temporaryUri = temporary.uri;
      try {
        // Native asynchronous write avoids a synchronous filesystem write on the UI thread.
        const fs = await import('expo-file-system/legacy');
        await fs.writeAsStringAsync(temporary.uri, text);
        temporary.moveSync(new File(targetDirectory, name), { overwrite: true });
      } finally {
        // moveSync changes temporary.uri to the destination. Only clean the original
        // staging path; deleting temporary here would delete the committed snapshot.
        const leftover = new File(temporaryUri);
        if (leftover.exists) leftover.delete();
      }
      // Remove any superseded file in the inactive layer so an older copy (e.g. a stale
      // Documents/index.json after a transient fallback to cache) never shadows this write.
      const shadowDirectory = useDocument ? cacheDirectory : documentDirectory;
      if (shadowDirectory) {
        try {
          const shadowFile = new File(shadowDirectory, name);
          if (shadowFile.exists) shadowFile.delete();
        } catch {
          // Primary commit succeeded; inactive-layer cleanup is best-effort.
        }
      }
    },
    async remove(name) {
      let firstError: unknown;
      if (documentDirectory) {
        try {
          const file = new File(documentDirectory, name);
          if (file.exists) file.delete();
        } catch (error) {
          firstError = error;
        }
      }
      try {
        const cacheFile = new File(cacheDirectory, name);
        if (cacheFile.exists) cacheFile.delete();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
      if (firstError !== undefined) throw firstError;
    },
  };
  if (documentDirectory && excludeFromBackupFn) {
    io.promoteLegacy = async (name, text, getIndex) => {
      if (new File(documentDirectory, name).exists || !new File(cacheDirectory, name).exists) return;
      if (!await ensureDocumentBackupExcluded()) return;
      const index = getIndex();
      if (index === null) return;
      if (!new File(documentDirectory, 'index.json').exists) await io.write('index.json', index);
      await io.write(name, text);
    };
  }
  return io;
}
