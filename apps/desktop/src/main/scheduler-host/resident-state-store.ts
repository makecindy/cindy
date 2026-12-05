import * as path from 'node:path';

import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

/**
 * 常驻（脚本型）自动化的运行状态存储。
 * ---------------------------------------------------------------------------
 * 每个自动化一份 JSON 状态文件（`<dir>/<scheduleId>.json`），脚本经
 * `state.get` / `state.set` 两项能力读写（授权与其余脚本能力同路径）。
 * 设计取舍（openspec/changes/resident-automation-protocol/design.md §状态）：
 * - 与用户设置（settings.read/write，含敏感项）分开放，授权边界清晰；
 * - 上限 256 KB：超限写入整体拒绝、原状态不动（先合并算大小，再落盘）；
 * - 原子写复用 `utils/atomicWriteFile.ts`（temp + rename + .bak 自愈）。
 */
export const RESIDENT_STATE_MAX_BYTES = 256 * 1024;

/** 错误码：超限（broker/脚本侧按 code 判定）。 */
export const STATE_CODE_TOO_LARGE = 'STATE_TOO_LARGE';

/** broker runtime 依赖的最小形态（测试可用任意同形实现）。 */
export type ResidentStateStoreShape = Pick<ResidentStateStore, 'read' | 'set'>;

/** scheduleId 直接用作文件名，拒绝路径分隔符等字符，防目录穿越。 */
const SCHEDULE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function storeFail(code: string, message: string): never {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  throw error;
}

/** 递归拒绝值内任何层级的 "__proto__" 键：状态文件不携带原型语义怪键。 */
function hasProtoKey(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasProtoKey);
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || hasProtoKey(v)) return true;
  }
  return false;
}

export class ResidentStateStore {
  constructor(private readonly dir: string) {}

  /** 读取整个状态；文件缺失（自动化从未写过）返回空对象。 */
  read(scheduleId: string): Record<string, unknown> {
    const file = this.fileFor(scheduleId);
    try {
      // 读与写都必须走备份自愈入口（atomicWriteFile 约定）：只修读侧会漏掉
      // "主文件缺失但 .bak 在场"的恢复，写侧随后会用空状态覆盖真数据。
      const raw = readAtomicFileSync(file);
      if (raw === null) return {};
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        storeFail('STATE_CORRUPT', `state file is not a JSON object: ${file}; delete the file to reset state`);
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      // 先判文件缺失（自动化从未写过），再重抛自有 code 错误
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      if (error && typeof error === 'object' && 'code' in error) throw error;
      if (error instanceof SyntaxError) {
        storeFail('STATE_CORRUPT', `state file is not valid JSON: ${file}; delete the file to reset state`);
      }
      throw error;
    }
  }

  /** 合并写入一个键；先算序列化大小，超限整体拒绝且不落盘。 */
  set(scheduleId: string, key: string, value: unknown): void {
    if (typeof key !== 'string' || !key) storeFail('INVALID_ARGS', 'key is required');
    if (value === undefined) storeFail('INVALID_ARGS', 'value is required');
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      storeFail('INVALID_ARGS', `key is not allowed: ${key}`);
    }
    let serializedValue: string;
    try {
      serializedValue = JSON.stringify(value) ?? 'null';
    } catch {
      storeFail('INVALID_ARGS', 'value must be JSON-serializable');
    }
    if (hasProtoKey(JSON.parse(serializedValue))) {
      storeFail('INVALID_ARGS', `key is not allowed: __proto__`);
    }
    const state = this.read(scheduleId);
    state[key] = JSON.parse(serializedValue) as unknown;
    const raw = JSON.stringify(state) ?? '{}';
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > RESIDENT_STATE_MAX_BYTES) {
      storeFail(
        'STATE_TOO_LARGE',
        `state write rejected: ${bytes} bytes would exceed the ${RESIDENT_STATE_MAX_BYTES} byte limit; state unchanged`,
      );
    }
    atomicWriteFileSync(this.fileFor(scheduleId), raw);
  }

  private fileFor(scheduleId: string): string {
    if (!SCHEDULE_ID_PATTERN.test(scheduleId)) {
      storeFail('INVALID_SCHEDULE_ID', `schedule id is not a safe file name: ${JSON.stringify(scheduleId.slice(0, 32))}`);
    }
    return path.join(this.dir, `${scheduleId}.json`);
  }
}
