import fs from 'node:fs/promises';

import { isMissingOrEmptyTextFile } from '../detector.js';
import type { MigrationItem, MigrationStepStatus } from '../types.js';

import { rewriteTerms } from './term-rewrite.js';

export interface ConvertOutcome {
  status: MigrationStepStatus;
  detail?: string;
}

export async function convertAgentsMd(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  const stillMissing = await isMissingOrEmptyTextFile(item.target);
  if (!stillMissing) {
    return { status: 'skipped', detail: '目标已存在' };
  }

  let raw: string;
  try {
    raw = await fs.readFile(item.source, 'utf8');
  } catch (err) {
    return {
      status: 'failed',
      detail: `读取源失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rewritten = rewriteTerms(raw, item.direction);

  assertBeforeWrite?.();
  try {
    await fs.writeFile(item.target, rewritten, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'EEXIST') {
      return { status: 'skipped', detail: '目标已存在' };
    }
    return {
      status: 'failed',
      detail: `写入失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { status: 'success' };
}
