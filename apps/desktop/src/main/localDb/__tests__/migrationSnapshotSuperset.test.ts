import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 类 E 守卫（greptile 7ASo5H 2026-12-07 事故）：
 * 迁移重排/顺延时，快照必须「只增不减」——除非对应迁移脚本显式 DROP。
 * journal/db:validate 只校验链号一致性，抓不住快照内容漂移（0177 曾丢
 * group_delivery 列而全链校验照样通过）。本守卫逐列对比相邻快照。
 */

const META_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../../drizzle/meta');
const SCRIPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../../drizzle/scripts');

type Snapshot = {
  tables: Record<string, { name: string; columns: Record<string, { name: string }> }>;
};

function droppedColumnNames(script: string): Set<string> {
  const names = new Set<string>();
  for (const match of script.matchAll(/DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)["`]?/gi)) {
    names.add(match[1]!);
  }
  return names;
}

function droppedTableNames(script: string): Set<string> {
  const names = new Set<string>();
  for (const match of script.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)["` ]?/gi)) {
    names.add(match[1]!);
  }
  return names;
}

function renamedTables(script: string): Map<string, string> {
  const renames = new Map<string, string>();
  for (const match of script.matchAll(
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)["` ]?[^;]*?\bRENAME\s+TO\s+["` ]?(\w+)["` ]?/gi,
  )) {
    renames.set(match[1]!, match[2]!);
  }
  return renames;
}

// 上游历史快照再生漂移：0092 的快照从无 codex_plan_json 的库再生成，
// 0093 起自愈恢复（列完好至今）。迁移已冻结不可回写，仅豁免该行。
const KNOWN_SNAPSHOT_REGEN_DRIFT = new Set(['0092|sessions|codex_plan_json']);

function renamedColumnNames(script: string): Set<string> {
  const names = new Set<string>();
  for (const match of script.matchAll(
    /RENAME\s+COLUMN\s+(?:IF\s+EXISTS\s+)?["` ]?(\w+)["` ]?\s+TO/gi,
  )) {
    names.add(match[1]!);
  }
  return names;
}

function tableKeyByIdentity(snapshot: Snapshot): Map<string, Set<string>> {
  const byTable = new Map<string, Set<string>>();
  for (const table of Object.values(snapshot.tables ?? {})) {
    const columns = new Set<string>();
    for (const column of Object.values(table.columns ?? {})) {
      columns.add(column.name);
    }
    byTable.set(table.name, columns);
  }
  return byTable;
}

describe('migration snapshots only ever gain columns', () => {
  const journal = JSON.parse(readFileSync(join(META_DIR, '_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; fileName?: string }>;
  };
  const snapshotFiles = readdirSync(META_DIR)
    .filter((name) => /^\d+_snapshot\.json$/.test(name))
    .sort();

  it('keeps every column of the previous snapshot unless the migration drops it', () => {
    expect(snapshotFiles.length).toBeGreaterThan(1);
    for (let i = 1; i < snapshotFiles.length; i += 1) {
      const prevName = snapshotFiles[i - 1]!;
      const nextName = snapshotFiles[i]!;
      const prev = tableKeyByIdentity(
        JSON.parse(readFileSync(join(META_DIR, prevName), 'utf8')) as Snapshot,
      );
      const next = tableKeyByIdentity(
        JSON.parse(readFileSync(join(META_DIR, nextName), 'utf8')) as Snapshot,
      );
      const seq = nextName.slice(0, 4);
      const scriptFile = readdirSync(SCRIPTS_DIR).find((name) => name.startsWith(`${seq}_`));
      // 脚本约定之前的历史转移没有可对照的脚本：丢失原因不可判定，缺席放行；
      // 有脚本文件的转移（含未来全部重排）保持全严格。
      if (!scriptFile) continue;
      const scriptText = readFileSync(join(SCRIPTS_DIR, scriptFile), 'utf8');
      const dropped = scriptText ? droppedColumnNames(scriptText) : new Set<string>();
      const droppedTables = scriptText ? droppedTableNames(scriptText) : new Set<string>();
      const renames = scriptText ? renamedTables(scriptText) : new Map<string, string>();
      const renamedColumns = scriptText ? renamedColumnNames(scriptText) : new Set<string>();

      for (const [tableName, prevColumns] of prev) {
        if (droppedTables.has(tableName)) continue;
        const renamedTo = renames.get(tableName);
        const nextColumns = next.get(renamedTo ?? tableName);
        expect(
          nextColumns,
          `${nextName} lost table ${tableName}${renamedTo ? ` (renamed to ${renamedTo})` : ''}`,
        ).toBeDefined();
        for (const column of prevColumns) {
          if (dropped.has(column) || renamedColumns.has(column)) continue;
          if (KNOWN_SNAPSHOT_REGEN_DRIFT.has(`${nextName.slice(0, 4)}|${tableName}|${column}`)) continue;
          expect(
            nextColumns!.has(column),
            `${nextName} lost column ${tableName}.${column} (present in ${prevName})`,
          ).toBe(true);
        }
      }
    }
  });
});
