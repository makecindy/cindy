import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { planCodexHooks } from '../codexHookPlan.js';
import { publishPinnedSibling, replacePinnedSibling } from '../../utils/pinnedDirectory.js';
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
        if (!(await fs.lstat(target, { bigint: true })).isFile() || !isDeepStrictEqual(plan.previous, await readHookJson(target))) {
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

async function readClaudeSettings(file: string) {
  const stat = await fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Claude 配置不是普通文件');
  const raw = await fs.readFile(file);
  const after = await fs.lstat(file, { bigint: true });
  if (!after.isFile() || stat.mode !== after.mode || stat.uid !== after.uid || stat.gid !== after.gid ||
      stat.dev !== after.dev || stat.ino !== after.ino ||
      stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs) {
    throw new Error('Claude 配置已变更，请重试导入');
  }
  return {
    raw,
    mode: stat.mode,
    uid: stat.uid,
    gid: stat.gid,
    dev: stat.dev,
    ino: stat.ino,
    modified: stat.mtimeNs,
    changed: stat.ctimeNs,
  };
}

async function verifyWritableFile(
  file: string,
  expected: NonNullable<Awaited<ReturnType<typeof readClaudeSettings>>>,
): Promise<void> {
  const handle = await fs.open(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.mode !== expected.mode ||
      opened.uid !== expected.uid ||
      opened.gid !== expected.gid ||
      opened.dev !== expected.dev ||
      opened.ino !== expected.ino ||
      opened.size !== BigInt(expected.raw.length) ||
      opened.mtimeNs !== expected.modified ||
      opened.ctimeNs !== expected.changed
    ) {
      throw new Error('Claude 配置已变更，请重试导入');
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function writeClaudeSettings(
  file: string,
  settings: Record<string, unknown>,
  previous: Awaited<ReturnType<typeof readClaudeSettings>>,
  assertBeforeWrite?: () => void,
): Promise<void> {
  const staged = file + '.' + randomUUID() + '.tmp';
  assertBeforeWrite?.();
  await fs.mkdir(path.dirname(file), { recursive: true });
  assertBeforeWrite?.();
  let createdStaged = false;
  let movedStaged = false;
  try {
    const mode = previous ? Number(previous.mode & 0o777n) : 0o600;
    const preservePosixMetadata = Boolean(previous) && process.platform !== 'win32';
    const handle = await fs.open(
      staged,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      preservePosixMetadata ? 0o600 : mode,
    );
    createdStaged = true;
    let writeFailed = false;
    let stagedIdentity: { dev: bigint; ino: bigint } | null = null;
    try {
      if (previous && preservePosixMetadata) {
        const initial = await handle.stat({ bigint: true });
        if (initial.uid !== previous.uid || initial.gid !== previous.gid) {
          await handle.chown(Number(previous.uid), Number(previous.gid));
          const owned = await handle.stat({ bigint: true });
          if (owned.uid !== previous.uid || owned.gid !== previous.gid) {
            throw new Error('无法保留 Claude 配置的属主或属组');
          }
        }
      }
      await handle.writeFile(JSON.stringify(settings, null, 2), 'utf8');
      if (previous && preservePosixMetadata) {
        await handle.chmod(mode);
        const verified = await handle.stat({ bigint: true });
        if (
          !verified.isFile() ||
          verified.uid !== previous.uid ||
          verified.gid !== previous.gid ||
          (verified.mode & 0o777n) !== (previous.mode & 0o777n)
        ) {
          throw new Error('无法保留 Claude 配置的属主、属组或权限');
        }
        stagedIdentity = { dev: verified.dev, ino: verified.ino };
      }
    } catch (error) {
      writeFailed = true;
      throw error;
    } finally {
      if (writeFailed) await handle.close().catch(() => undefined);
      else await handle.close();
    }
    const pinned = assertBeforeWrite && process.platform === 'win32'
      ? await fs.lstat(staged, { bigint: true }) : null;
    if (!isDeepStrictEqual(await readClaudeSettings(file), previous)) {
      throw new Error('Claude 配置已变更，请重试导入');
    }
    if (previous) await verifyWritableFile(file, previous);
    if (previous && stagedIdentity) {
      const stagedBeforePublish = await fs.lstat(staged, { bigint: true });
      if (
        !stagedBeforePublish.isFile() ||
        stagedBeforePublish.dev !== stagedIdentity.dev ||
        stagedBeforePublish.ino !== stagedIdentity.ino ||
        stagedBeforePublish.uid !== previous.uid ||
        stagedBeforePublish.gid !== previous.gid ||
        (stagedBeforePublish.mode & 0o777n) !== (previous.mode & 0o777n)
      ) {
        throw new Error('无法保留 Claude 配置的属主、属组或权限');
      }
    }
    assertBeforeWrite?.();
    if (!previous) {
      if (pinned) await publishPinnedSibling(staged, file, pinned.ino);
      else await fs.link(staged, file);
    } else if (pinned) {
      await replacePinnedSibling(staged, file, pinned.ino, true);
      movedStaged = true;
    } else {
      await replaceFile(staged, file);
      movedStaged = true;
    }
  } finally {
    if (createdStaged && !movedStaged) await fs.rm(staged, { force: true });
  }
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

  const previous = await readClaudeSettings(claudeSettingsPath);
  const raw = previous?.raw.toString('utf8').trim();
  const settings: unknown = raw ? JSON.parse(raw) : {};
  if (!isPlainObject(settings)) throw new Error('Claude 配置格式无效');
  const rawHooks = isPlainObject(settings.hooks) ? settings.hooks : {};
  const existingHooks = unwrapNestedClaudeHooks(rawHooks);
  const repaired = existingHooks !== rawHooks;
  const additions = missingHookEvents(codexHooks, [existingHooks], 'to-claude');
  const added = Object.keys(additions).length;
  if (previous && (added > 0 || repaired)) {
    await verifyWritableFile(claudeSettingsPath, previous);
  }

  let scriptResult = { copied: 0, skipped: 0 };
  try {
    scriptResult = await copyHookScripts(codexHooksDir, claudeHooksDir, assertBeforeWrite);
  } catch (err) {
    if (err instanceof WriteDenied) throw err;
    return { status: 'failed', detail: `脚本复制失败: ${err instanceof Error ? err.message : String(err)}` };
  }

  const skipped = Object.keys(codexHooks).length - added;
  if (added === 0 && scriptResult.copied === 0 && !repaired) {
    return { status: 'skipped', detail: '所有 hook 已存在' };
  }

  if (added > 0 || repaired) {
    settings.hooks = appendHookEvents(existingHooks, additions);
    await writeClaudeSettings(claudeSettingsPath, settings, previous, assertBeforeWrite);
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
