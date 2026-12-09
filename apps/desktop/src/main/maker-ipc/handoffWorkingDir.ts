import fs from 'node:fs';
import path from 'node:path';

export type HandoffWorkingDirValidation =
  | { ok: true; dir: string }
  | { ok: false; message: string };

export async function validateHandoffWorkingDir(
  rawDir: string,
): Promise<HandoffWorkingDirValidation> {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  if (trimmed.length === 0) {
    return { ok: false, message: 'working_dir 不能为空' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, message: `working_dir 必须是绝对路径:${trimmed}` };
  }
  let dir: string;
  try {
    dir = await fs.promises.realpath(path.resolve(trimmed));
  } catch {
    return { ok: false, message: `working_dir 不存在或不可访问:${path.resolve(trimmed)}` };
  }
  try {
    const st = await fs.promises.stat(dir);
    if (!st.isDirectory()) return { ok: false, message: `working_dir 不是目录:${dir}` };
  } catch {
    return { ok: false, message: `working_dir 不存在或不可访问:${dir}` };
  }
  return { ok: true, dir };
}
