import { cancelProviderImport, createLocalProviderImport, createProviderImportDraftsFromFile,
  checkLocalProviderImportSource, editLocalProviderImport, previewProviderImport, type ProviderImportScope } from './providerImport.js';
import { readProviderImportFile } from './providerImportFile.js';
import type { LocalSourceContext, readLocalProviderSource } from './local/sources.js';
import type { LocalProviderImportScan, LocalProviderImportItem, LocalProviderSource } from '../../shared/localProviderImport.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function createProviderImportCommands() {
  let localScanRunning = false;
  let tail: Promise<unknown> = Promise.resolve();
  let destinationPending = false;
  let retryAfter = 0;
  async function scan(owner: ProviderImportScope, context: LocalSourceContext, sourcesToRead: readonly LocalProviderSource[],
    readSource: typeof readLocalProviderSource, equivalentStoredLocalImport: (id: string) => Promise<string | undefined>,
    assertCurrent: () => void): Promise<LocalProviderImportScan> {
    assertCurrent();
    if (localScanRunning) throwIpcError('INVALID_PARAMS', 'local scan is already running or invalid');
    const items: LocalProviderImportItem[] = [];
    const sources: LocalProviderImportScan['sources'] = [];
    localScanRunning = true;
    try {
      const snapshot = { ...context, env: { ...context.env } };
      for (const source of sourcesToRead) {
        const result = await readSource(source, snapshot);
        assertCurrent();
        const added: LocalProviderImportItem[] = [];
        try {
          for (const entry of result.entries) {
            const ref = entry.ref;
            const item = createLocalProviderImport(source, entry, owner, async () => {
              const fresh = await readSource(source, snapshot);
              return fresh.issue ? undefined : fresh.entries.find(e => e.ref === ref);
            });
            added.push(item);
            if (!item.issue && await equivalentStoredLocalImport(item.importId)) item.issue = 'duplicate';
            assertCurrent();
          }
          items.push(...added);
          sources.push({ source, ...(result.issue ? { issue: result.issue } : {}) });
        } catch {
          for (const item of added) cancelProviderImport(item.importId);
          assertCurrent();
          sources.push({ source, issue: 'limit' });
        }
      }
      return { items, sources };
    } catch {
      for (const item of items) cancelProviderImport(item.importId);
      throwIpcError('INVALID_PARAMS', 'local scan was cancelled or the active account changed');
    } finally { localScanRunning = false; }
  }
  async function file(filePath: string, owner: ProviderImportScope, assertCurrent: () => void) {
    assertCurrent();
    const bytes = await readProviderImportFile(filePath);
    assertCurrent();
    try {
      const ids = createProviderImportDraftsFromFile(bytes, owner);
      return ids.length === 1 ? ids[0] : ids;
    } catch { throwIpcError('PROVIDER_IMPORT_FILE_INVALID', 'invalid provider import configuration'); }
  }
  async function edit(id: unknown, input: unknown, owner: ProviderImportScope,
    equivalent: (id: string) => Promise<string | undefined>, assertCurrent: () => void) {
    assertCurrent();
    const item = editLocalProviderImport(id, input, owner);
    if (!item.issue && await equivalent(item.importId)) item.issue = 'duplicate';
    assertCurrent();
    return item;
  }
  async function confirm<T>(local: boolean, prompt: boolean, assertCurrent: () => void, run: () => Promise<T>) {
    assertCurrent();
    if (!local) return run();
    if (prompt && (destinationPending || performance.now() < retryAfter))
      throwIpcError('MUTATION_CANCELLED', 'Saved credential confirmation is busy');
    if (prompt) destinationPending = true;
    const start = () => { assertCurrent(); return run(); };
    const pending = tail.then(start, start);
    tail = pending.catch(() => undefined);
    try { return await pending; } finally { if (prompt) destinationPending = false; }
  }
  async function confirmDestination(id: unknown, owner: ProviderImportScope, approve: () => Promise<boolean>, assertCurrent: () => void) {
    let approved = false;
    try {
      approved = await approve();
    } finally {
      if (!approved) retryAfter = performance.now() + 5000;
    }
    if (!approved) throwIpcError('MUTATION_CANCELLED', 'Saved credential use was not approved');
    assertCurrent();
    try {
      await checkLocalProviderImportSource(id, owner, true);
    } catch {
      assertCurrent();
      throwIpcError('PRECONDITION_FAILED', 'saved API source changed; scan again');
    }
    assertCurrent();
  }
  return { scan, edit, file, preview: previewProviderImport, cancel: cancelProviderImport, confirm, confirmDestination };
}
