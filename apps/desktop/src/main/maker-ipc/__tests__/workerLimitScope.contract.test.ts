import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const MAIN_DIR = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url));

const REGISTRY: Record<string, string> = {
  'maker-ipc/orcaWorkerCreationService.ts': '创建闸：上限判定与容量快照的唯一落点',
  'maker-ipc/collaborationSettingsCore.ts': '持锁写入协作设置时校验软硬上限的取值与大小关系',
  'maker-ipc/register.ts': '接线中心：把设置值投影给界面（key 白名单与两条大小关系校验，逐行白名单见下）',
  'maker-host/collaboration-settings-store.ts': '桌面设置检查器校验协作字段类型',
  'maker-host/collaborationSettingsCore.ts': '按共同的默认值和上下界读取已保存的协作设置',
  'lizi-mcps/src/xdt-helper/create_worker.ts': '只消费快照里的数字用于满载文案，不做判定',
  'lizi-mcps/src/xdt-helper/create_workers.ts': '只消费快照里的数字用于满载文案，不做判定',
};

const SCAN_DIRS = [
  { prefix: 'maker-ipc', dir: join(MAIN_DIR, 'maker-ipc') },
  { prefix: 'maker-host', dir: join(MAIN_DIR, 'maker-host') },
  { prefix: 'apps/host/src/agent', dir: join(REPO_ROOT, 'apps/host/src/agent') },
  { prefix: 'lizi-mcps/src/xdt-helper', dir: join(REPO_ROOT, 'packages/lizi-mcps/src/xdt-helper') },
];

const HUB_FILE = 'maker-ipc/register.ts';
const HUB_ALLOWED_LINE = [
  /^\s*'worker(?:Soft|Hard)Limit',\s*$/,
  /worker(?:Soft|Hard)Limit(?: must be (?:<=|>=) worker(?:Hard|Soft)Limit|' && next [<>] current\.worker(?:Hard|Soft)Limit)/,
];

const LIMIT_REFERENCE = /\bworker(?:Hard|Soft)Limit\b/;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : sourceFiles(join(dir, entry.name));
    }
    return entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [];
  });
}

function readers(): string[] {
  return SCAN_DIRS.flatMap(({ prefix, dir }) =>
    sourceFiles(dir)
      .filter((file) => LIMIT_REFERENCE.test(stripComments(readFileSync(file, 'utf8'))))
      .map((file) => `${prefix}/${relative(dir, file).replace(/\\/g, '/')}`),
  ).sort();
}

describe('worker limit scope', () => {
  it('reads the worker limits only in registered places', () => {
    const actual = readers();

    const unregistered = actual.filter((file) => !(file in REGISTRY));
    expect(unregistered, `未登记的上限读取：${unregistered.join(', ')}；请说明职责并登记到 REGISTRY，或改为调用 workerCapacitySnapshot()`).toEqual([]);

    const stale = Object.keys(REGISTRY).filter((file) => !actual.includes(file));
    expect(stale, `登记表里的文件已不再读取上限：${stale.join(', ')}；请从 REGISTRY 删除`).toEqual([]);
  });

  it('registers a reason for every reader', () => {
    const missing = Object.entries(REGISTRY)
      .filter(([, reason]) => reason.trim().length === 0)
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });

  it('confines the hub to settings projection and validation lines', () => {
    const offending = readFileSync(join(MAIN_DIR, 'maker-ipc/register.ts'), 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        LIMIT_REFERENCE.test(stripComments(line)) && !HUB_ALLOWED_LINE.some((allowed) => allowed.test(line))
          ? [`${HUB_FILE}:${index + 1}: ${line.trim()}`]
          : [],
      );

    expect(offending).toEqual([]);
  });

  it('offers a way to read capacity without registering a new reader', () => {
    const gate = readFileSync(join(MAIN_DIR, 'maker-ipc/orcaWorkerCreationService.ts'), 'utf8');
    expect(gate).toMatch(/export function workerCapacitySnapshot\b/);
    expect(existsSync(join(MAIN_DIR, 'maker-ipc/orcaWorkerCreationService.ts'))).toBe(true);
  });
});
