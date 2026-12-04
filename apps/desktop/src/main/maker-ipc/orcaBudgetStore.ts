import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { OrcaBudgetScope, OrcaBudgetStore } from './orcaBudgetedRequest.js';

type ScopeTable = Record<string, OrcaBudgetScope>;

/**
 * 预算作用域的持久化存储。
 * 每次事务都在返回前落盘（写临时文件 + rename），并且同一文件的更新严格串行——
 * 崩溃或并发都不能让已经花掉的钱重新变回可用额度。
 */
export function createFileOrcaBudgetStore(file: string): OrcaBudgetStore {
  let queue: Promise<unknown> = Promise.resolve();

  const readTable = async (): Promise<ScopeTable> => {
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Budget store is not an object');
      return parsed as ScopeTable;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  };

  const writeTable = async (table: ScopeTable): Promise<void> => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(table)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  };

  return {
    update<T>(scopeId: string, apply: (scope: OrcaBudgetScope) => T): Promise<T> {
      const run = queue.then(async () => {
        const table = await readTable();
        const scope = structuredClone(table[scopeId] ?? { limitMicrousd: 0, receipts: [] });
        const result = apply(scope);
        table[scopeId] = scope;
        await writeTable(table);
        return result;
      });
      // 失败只结束当前事务；后续事务仍要按顺序读到自己应看到的状态。
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}

/** 新建作用域。已存在的作用域不会被覆盖，避免把已花费的额度重置。 */
export function openOrcaBudgetScope(
  store: OrcaBudgetStore,
  scopeId: string,
  limitMicrousd: number,
  allowance?: { windowId: string; limitMicrousd: number },
): Promise<boolean> {
  return store.update(scopeId, (scope) => {
    if (scope.receipts.length) throw new Error('Budget scope already has receipts');
    if (scope.limitMicrousd > 0) return false;
    scope.limitMicrousd = limitMicrousd;
    if (allowance) scope.allowance = { ...allowance };
    return true;
  });
}
