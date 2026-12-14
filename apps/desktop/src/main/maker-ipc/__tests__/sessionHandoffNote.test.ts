import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HANDOFF_NOTE_MAX_UTF8_BYTES } from '../agentHandoff';
import { readSessionHandoffNote } from '../sessionHandoffNote';

describe('readSessionHandoffNote', () => {
  let base: string;
  let workDir: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-note-'));
    workDir = path.join(base, 'work');
    await fs.mkdir(path.join(workDir, 'progress'), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it('reads a handoff file inside the task working directory', async () => {
    const file = path.join(workDir, 'progress', 'handoff.md');
    await fs.writeFile(file, '﻿# 交接\n下一步：跑测试\n');
    await expect(readSessionHandoffNote(file, workDir)).resolves.toBe('# 交接\n下一步：跑测试\n');
  });

  it('rejects files outside the working directory, relative paths, empty and oversized files', async () => {
    const outside = path.join(base, 'outside.md');
    await fs.writeFile(outside, 'secret');
    await expect(readSessionHandoffNote(outside, workDir)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(readSessionHandoffNote(path.join(workDir, '..', 'outside.md'), workDir))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(readSessionHandoffNote('progress/handoff.md', workDir)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    const empty = path.join(workDir, 'empty.md');
    await fs.writeFile(empty, ' \n\t');
    await expect(readSessionHandoffNote(empty, workDir)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    const big = path.join(workDir, 'big.md');
    await fs.writeFile(big, 'x'.repeat(HANDOFF_NOTE_MAX_UTF8_BYTES + 1));
    await expect(readSessionHandoffNote(big, workDir)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    await expect(readSessionHandoffNote(path.join(workDir, 'missing.md'), workDir))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('requires an existing working directory', async () => {
    await expect(readSessionHandoffNote(path.join(workDir, 'a.md'), null)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(readSessionHandoffNote(path.join(base, 'gone', 'a.md'), path.join(base, 'gone')))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
});
