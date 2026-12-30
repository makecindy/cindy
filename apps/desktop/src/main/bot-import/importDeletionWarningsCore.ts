import { promises as fs } from 'node:fs';
import path from 'node:path';
import { formatImportedAutomationRestoreSkippedWarning } from '../../shared/botLifecycle.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';
import type { ImportReceipt } from './transfer.js';

export async function readSkippedImportAutomationRestoreWarnings(
  ownerRoot: string,
  botId: string,
): Promise<string[]> {
  let files: string[];
  try {
    files = await fs.readdir(path.join(ownerRoot, 'companion-imports'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const name of files.filter(file => /^[A-Za-z0-9_-]{16,100}\.json$/.test(file))) {
    const raw = readAtomicFileSync(path.join(ownerRoot, 'companion-imports', name));
    if (!raw) continue;
    let receipt: Partial<ImportReceipt>;
    try {
      receipt = JSON.parse(raw) as Partial<ImportReceipt>;
    } catch {
      continue;
    }
    if (receipt.result?.botId !== botId || !receipt.routines || typeof receipt.routines !== 'object') continue;
    for (const [entryId, record] of Object.entries(receipt.routines)) {
      const skipped = record?.sourceRestoreSkipped;
      if (!skipped) continue;
      const label = (typeof skipped.name === 'string' && skipped.name.trim()) || entryId;
      if (!label || seen.has(label)) continue;
      seen.add(label);
      warnings.push(formatImportedAutomationRestoreSkippedWarning(label));
    }
  }
  return warnings;
}
