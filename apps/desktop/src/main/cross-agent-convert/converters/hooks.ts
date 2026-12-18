import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { planCodexHooks } from '../codexHookPlan.js';
import { replacePinnedSibling } from '../../utils/pinnedDirectory.js';
import { replaceFile } from '../../utils/replaceFile.js';
import { readBoundedFileNoFollow } from '../../utils/readBoundedFile.js';

import type { MigrationItem, MigrationStepStatus } from '../types.js';
import {
  appendHookEvents, extractCodexEvents, isPlainObject, missingHookEvents,
  readCodexTomlHooks, readHookJson, unwrapNestedClaudeHooks,
} from '../hookConfig.js';

export interface ConvertOutcome {
  status: MigrationStepStatus;
  detail?: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function copyHookScripts(srcDir: string, dstDir: string, assertBeforeWrite?: () => void): Promise<{ copied: number; skipped: number }> {
  let copied = 0;
  let skipped = 0;
  if (!(await exists(srcDir))) return { copied, skipped };
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  if (!entries.some((entry) => entry.isFile())) return { copied, skipped };
  assertBeforeWrite?.();
  await fs.mkdir(dstDir, { recursive: true });
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (await exists(dstPath)) {
      skipped += 1;
      continue;
    }
    assertBeforeWrite?.();
    try {
      await fs.copyFile(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
      copied += 1;
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e && e.code === 'EEXIST') {
        skipped += 1;
        continue;
      }
      throw err;
    }
  }
  return { copied, skipped };
}

async function publishNewFile(staged: string, file: string, assertBeforeWrite?: () => void): Promise<boolean> {
  assertBeforeWrite?.();
  try {
    await fs.link(staged, file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (!['ENOTSUP', 'EPERM', 'ENOSYS'].includes(code ?? '')) throw error;
  }
  assertBeforeWrite?.();
  try {
    await fs.copyFile(staged, file, fs.constants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function convertToCodex(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  const wd = path.dirname(path.dirname(path.resolve(item.source)));
  const target = path.join(wd, '.codex', 'hooks.json');
  if (target !== path.resolve(item.target) || path.join(wd, '.claude', 'hooks') !== path.resolve(item.source)) {
    return { status: 'failed', detail: '项目脚本路径不匹配' };
  }
  const plan = await planCodexHooks(wd);
  if (!plan || (item.id !== 'hooks:0' && item.id !== plan.id)) return { status: 'skipped' };

  for (const script of plan.scripts.values()) {
    if (!script.missing) continue;
    const dir = path.join(wd, '.codex', 'hooks');
    assertBeforeWrite?.();
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, script.name);
    const staged = path.join(dir, randomUUID() + '.tmp');
    assertBeforeWrite?.();
    try {
      await fs.writeFile(staged, script.bytes, { flag: 'wx', mode: script.mode });
      if (!await publishNewFile(staged, file, assertBeforeWrite)) {
        const copy = await readBoundedFileNoFollow(file, script.bytes.length, { nonBlocking: true });
        if (!copy?.equals(script.bytes)) return { status: 'skipped' };
      }
    } finally {
      await fs.rm(staged, { force: true });
    }
  }
  if (!isDeepStrictEqual(plan.previous, plan.next)) {
    assertBeforeWrite?.();
    await fs.mkdir(path.dirname(target), { recursive: true });
    const staged = target + '.' + randomUUID() + '.tmp';
    assertBeforeWrite?.();
    try {
      await fs.writeFile(staged, JSON.stringify(plan.next, null, 2) + '\n', {
        flag: 'wx', mode: plan.targetMode === undefined ? 0o600 : plan.targetMode & 0o777,
      });
      if (plan.targetMode === undefined) {
        if (!await publishNewFile(staged, target, assertBeforeWrite)) return { status: 'skipped' };
      } else {
        if (!(await fs.lstat(target)).isFile() || !isDeepStrictEqual(plan.previous, await readHookJson(target))) {
          return { status: 'skipped' };
        }
        if (assertBeforeWrite && process.platform === 'win32') {
          const { ino } = await fs.lstat(staged, { bigint: true });
          assertBeforeWrite();
          await replacePinnedSibling(staged, target, ino, true);
        } else {
          assertBeforeWrite?.();
          await replaceFile(staged, target);
        }
      }
    } finally {
      await fs.rm(staged, { force: true });
    }
  }
  return { status: 'success' };
}

async function convertToClaude(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  const codexHooksJson = item.source;
  const codexHooksDir = path.join(path.dirname(codexHooksJson), 'hooks');
  const claudeSettingsPath = item.target;
  const claudeHooksDir = path.join(path.dirname(claudeSettingsPath), 'hooks');

  let codexHooks: Record<string, unknown> = {};
  try {
    const parsed = await readHookJson(codexHooksJson);
    if (isPlainObject(parsed)) codexHooks = extractCodexEvents(parsed);
  } catch (err) {
    return { status: 'failed', detail: `hooks.json 解析失败: ${err instanceof Error ? err.message : String(err)}` };
  }

  const tomlEvents = await readCodexTomlHooks(path.dirname(codexHooksJson));
  codexHooks = appendHookEvents(codexHooks, missingHookEvents(tomlEvents, [codexHooks]));

  let settings: Record<string, unknown> = {};
  const hadSettings = await exists(claudeSettingsPath);
  if (hadSettings) {
    const parsed = await readHookJson(claudeSettingsPath);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      settings = parsed as Record<string, unknown>;
    }
  }
  const rawHooks = isPlainObject(settings.hooks) ? settings.hooks : {};
  const existingHooks = unwrapNestedClaudeHooks(rawHooks);
  const repaired = existingHooks !== rawHooks;

  let scriptResult = { copied: 0, skipped: 0 };
  try {
    scriptResult = await copyHookScripts(codexHooksDir, claudeHooksDir, assertBeforeWrite);
  } catch (err) {
    if (err instanceof WriteDenied) throw err;
    return { status: 'failed', detail: `脚本复制失败: ${err instanceof Error ? err.message : String(err)}` };
  }

  const additions = missingHookEvents(codexHooks, [existingHooks], 'to-claude');
  const added = Object.keys(additions).length;
  const skipped = Object.keys(codexHooks).length - added;
  if (added === 0 && scriptResult.copied === 0 && !repaired) {
    return { status: 'skipped', detail: '所有 hook 已存在' };
  }

  if (added > 0 || repaired) {
    settings.hooks = appendHookEvents(existingHooks, additions);
    assertBeforeWrite?.();
    await fs.mkdir(path.dirname(claudeSettingsPath), { recursive: true });
    assertBeforeWrite?.();
    await fs.writeFile(claudeSettingsPath, JSON.stringify(settings, null, 2), 'utf8');
  }

  const parts: string[] = [];
  if (scriptResult.copied > 0) parts.push(`脚本 ${scriptResult.copied}`);
  if (added > 0) parts.push(`索引 ${added}`);
  if (skipped > 0) parts.push(`跳过 ${skipped}`);
  if (repaired) parts.push('修复嵌套 hooks.hooks');
  return { status: 'success', detail: parts.join(', ') };
}

class WriteDenied {
  constructor(readonly cause: unknown) {}
}

export async function convertHooks(item: MigrationItem, assertBeforeWrite?: () => void): Promise<ConvertOutcome> {
  let denial: WriteDenied | undefined;
  const check = assertBeforeWrite && (() => {
    try { assertBeforeWrite(); }
    catch (error) { denial = new WriteDenied(error); throw denial; }
  });
  try {
    return await (item.direction === 'to-codex' ? convertToCodex(item, check) : convertToClaude(item, check));
  } catch (err) {
    if (denial) throw denial.cause;
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}
