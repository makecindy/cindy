import { timedStallWork } from '@/debug/stallWork';
import { observeDiskWrite } from '../debug/androidCrashWork';
import { Directory, File, Paths } from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { HistoryDiskIO } from './historyDiskStore';

export interface NativeHistoryStorage {
  excludeFromBackup(directoryUri: string): Promise<boolean>;
}

export interface HistoryDiskIOOptions {
  storage?: 'document' | 'cache';
  skipIdenticalWrites?: boolean;
  excludeFromBackup?: ((directoryUri: string) => Promise<boolean>) | null;
}

function defaultNativeExcludeFromBackup(): ((directoryUri: string) => Promise<boolean>) | null {
  try {
    const native = requireOptionalNativeModule<NativeHistoryStorage>('CindyHistoryStorage');
    if (typeof native?.excludeFromBackup === 'function') {
      return (uri) => native.excludeFromBackup(uri);
    }
  } catch {
  }
  return null;
}

const pathUriOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : (value as { uri?: string } | null | undefined)?.uri;

function writeDigest(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul((h3 << 5) - h3 + code, 0x27d4eb2f) >>> 0;
    h4 = Math.imul(h4 ^ ((code << 7) | (code >>> 9)), 0x165667b1) >>> 0;
  }
  return `${text.length}:${h1.toString(16)}:${h2.toString(16)}:${h3.toString(16)}:${h4.toString(16)}`;
}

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
  const writtenDigests = new Map<string, { dirUri: string; digest: string }>();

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

  const fileExists = timedStallWork('history_fs', (file: File) => file.exists);
  const removeFile = timedStallWork('history_fs', (file: File) => { if (file.exists) file.delete(); });
  const ensureDirectory = timedStallWork('history_fs', (dir: Directory) =>
    dir.create({ intermediates: true, idempotent: true }));
  const moveFile = timedStallWork('history_fs', (from: File, to: File) => from.moveSync(to, { overwrite: true }));
  const listDir = timedStallWork('history_fs', (dir: Directory) =>
    dir.exists ? dir.list().filter(item => item instanceof File).map(item => item.name) : []);

  const io: HistoryDiskIO & { exists(name: string): Promise<boolean> } = {
    async exists(name) {
      if (documentDirectory && fileExists(new File(documentDirectory, name))) return true;
      return fileExists(new File(cacheDirectory, name));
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
        if (fileExists(docFile)) return docFile.text();
      }
      const cacheFile = new File(cacheDirectory, name);
      if (fileExists(cacheFile)) return cacheFile.text();
      return null;
    },
    async write(name, text) {
      const useDocument = documentDirectory !== null && await ensureDocumentBackupExcluded();
      const targetDirectory = useDocument ? documentDirectory! : cacheDirectory;
      const trackDigest = options?.skipIdenticalWrites !== false && !name.startsWith('view-');
      const digest = trackDigest ? writeDigest(text) : null;
      const previous = trackDigest ? writtenDigests.get(name) : undefined;
      const targetFile = new File(targetDirectory, name);
      if (digest !== null && previous && previous.dirUri === targetDirectory.uri && previous.digest === digest && fileExists(targetFile)) {
        const shadowDirectory = useDocument ? cacheDirectory : documentDirectory;
        if (shadowDirectory) {
          try {
            const shadowFile = new File(shadowDirectory, name);
            removeFile(shadowFile);
          } catch {
          }
        }
        return;
      }
      ensureDirectory(targetDirectory);
      const temporary = new File(targetDirectory, `${name}.tmp`);
      const temporaryUri = temporary.uri;
      const observed = observeDiskWrite();
      try {
        const fs = await import('expo-file-system/legacy');
        await fs.writeAsStringAsync(temporary.uri, text);
        moveFile(temporary, targetFile);
        observed?.();
        if (digest !== null) {
          writtenDigests.set(name, { dirUri: targetDirectory.uri, digest });
        }
      } catch (error) {
        observed?.(error);
        writtenDigests.delete(name);
        throw error;
      } finally {
        const leftover = new File(temporaryUri);
        removeFile(leftover);
      }
      const shadowDirectory = useDocument ? cacheDirectory : documentDirectory;
      if (shadowDirectory) {
        try {
          const shadowFile = new File(shadowDirectory, name);
          removeFile(shadowFile);
        } catch {
        }
      }
    },
    async remove(name) {
      writtenDigests.delete(name);
      let firstError: unknown;
      if (documentDirectory) {
        try {
          const file = new File(documentDirectory, name);
          removeFile(file);
        } catch (error) {
          firstError = error;
        }
      }
      try {
        const cacheFile = new File(cacheDirectory, name);
        removeFile(cacheFile);
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
      if (firstError !== undefined) throw firstError;
    },
  };
  if (documentDirectory && excludeFromBackupFn) {
    io.promoteLegacy = async (name, text, getIndex) => {
      if (fileExists(new File(documentDirectory, name)) || !fileExists(new File(cacheDirectory, name))) return;
      if (!await ensureDocumentBackupExcluded()) return;
      const index = getIndex();
      if (index === null) return;
      if (!fileExists(new File(documentDirectory, 'index.json'))) await io.write('index.json', index);
      await io.write(name, text);
    };
  }
  return io;
}
