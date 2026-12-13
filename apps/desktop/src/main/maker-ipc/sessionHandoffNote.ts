import fs from 'node:fs/promises';
import path from 'node:path';
import { HANDOFF_NOTE_MAX_UTF8_BYTES } from './agentHandoff.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function readSessionHandoffNote(filePath: string, workingDir: string | null | undefined): Promise<string> {
  if (!workingDir) throwIpcError('PRECONDITION_FAILED', 'Task working directory is unavailable');
  if (!path.isAbsolute(filePath)) throwIpcError('INVALID_PARAMS', 'handoff_path must be an absolute path');
  let root: string;
  try {
    root = await fs.realpath(workingDir);
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Task working directory is unavailable');
  }
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileNoFollow(filePath, HANDOFF_NOTE_MAX_UTF8_BYTES, {
      containWithin: root, nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
    });
  } catch {
    bytes = null;
  }
  if (!bytes) {
    throwIpcError('INVALID_PARAMS',
      `handoff_path must be a regular file inside the task working directory and at most ${HANDOFF_NOTE_MAX_UTF8_BYTES} bytes`);
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^﻿/, '');
  if (!text.trim()) throwIpcError('INVALID_PARAMS', 'handoff_path is empty');
  return text;
}
