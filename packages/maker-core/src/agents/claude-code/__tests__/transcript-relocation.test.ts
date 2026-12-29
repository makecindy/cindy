import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { normalizeClaudeSessionJsonlToolIds } from '../jsonl-tool-id-normalize.js';
import { sanitizeClaudeProjectKey } from '../claude-projects-fs.js';
import {
  ensureClaudeTranscriptInWorkingDir,
  relocateClaudeSessionTranscripts,
} from '../transcript-relocation.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-transcript-reloc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const SESSION_A = '25aadd4d-7e47-4ae9-8f8d-235a4bc96ff0';
const SESSION_B = '30c3a249-55d7-4051-b02d-cf12dc6d4f82';

async function seedTranscript(projectsRoot: string, cwd: string, sdkSessionId: string, content = '{"type":"user"}\n'): Promise<string> {
  const dir = path.join(projectsRoot, sanitizeClaudeProjectKey(cwd));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sdkSessionId}.jsonl`);
  await fs.writeFile(file, content, 'utf8');
  return file;
}

describe('relocateClaudeSessionTranscripts', () => {
  it('preserves provider call IDs when resuming in a new worktree', async () => {
    const projectsRoot = await makeTempDir();
    const oldWorkingDir = path.join(projectsRoot, 'repo');
    const newWorkingDir = path.join(oldWorkingDir, '.cindy-worktrees', 'feature');
    const transcript = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_42', name: 'Read', input: {} }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_42', content: 'ok' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    const source = await seedTranscript(projectsRoot, oldWorkingDir, SESSION_A, transcript);
    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A], oldWorkingDir, newWorkingDir, projectsRoot,
    });
    expect(result.copied).toEqual([SESSION_A]);
    const target = path.join(projectsRoot, sanitizeClaudeProjectKey(newWorkingDir), SESSION_A + '.jsonl');
    const resumed = await normalizeClaudeSessionJsonlToolIds(target);
    expect(await fs.readFile(target, 'utf8')).toBe(transcript);
    expect(await fs.readFile(source, 'utf8')).toBe(transcript);
    expect(resumed.backupPath).toBeUndefined();
  });

  it('copies transcripts from the old cwd project dir to the new one (space-containing path)', async () => {
    const projectsRoot = await makeTempDir();
    const oldCwd = '/Users/alice/Library/Application Support/xdt-maker/dialogues/2026-07-02/ef3b0a81';
    const newCwd = '/Users/alice/Code/Tools/xdt-maker';
    await seedTranscript(projectsRoot, oldCwd, SESSION_A, '{"payload":"a"}\n');
    await seedTranscript(projectsRoot, oldCwd, SESSION_B, '{"payload":"b"}\n');

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A, SESSION_B, SESSION_A],
      oldWorkingDir: oldCwd,
      newWorkingDir: newCwd,
      projectsRoot,
    });

    expect(result.copied.sort()).toEqual([SESSION_A, SESSION_B].sort());
    expect(result.skipped).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.targetKeyInexact).toBe(false);

    const targetDir = path.join(projectsRoot, '-Users-alice-Code-Tools-xdt-maker');
    const copiedA = await fs.readFile(path.join(targetDir, `${SESSION_A}.jsonl`), 'utf8');
    expect(copiedA).toBe('{"payload":"a"}\n');
    const oldDir = path.join(projectsRoot, sanitizeClaudeProjectKey(oldCwd));
    await expect(fs.stat(path.join(oldDir, `${SESSION_A}.jsonl`))).resolves.toBeTruthy();
  });

  it('falls back to scanning all project dirs when the old cwd dir misses the file', async () => {
    const projectsRoot = await makeTempDir();
    await seedTranscript(projectsRoot, '/some/other/legacy/cwd', SESSION_A);

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A],
      oldWorkingDir: '/Users/alice/stale/dir',
      newWorkingDir: '/Users/alice/target/project',
      projectsRoot,
    });

    expect(result.copied).toEqual([SESSION_A]);
    const target = path.join(
      projectsRoot,
      sanitizeClaudeProjectKey('/Users/alice/target/project'),
      `${SESSION_A}.jsonl`,
    );
    await expect(fs.stat(target)).resolves.toBeTruthy();
  });

  it('scan fallback picks the newest copy when multiple project dirs hold the same transcript', async () => {
    const projectsRoot = await makeTempDir();
    const staleFile = await seedTranscript(projectsRoot, '/aaa/first-home', SESSION_A, '{"payload":"stale"}\n');
    await seedTranscript(projectsRoot, '/zzz/second-home', SESSION_A, '{"payload":"newest"}\n');
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(staleFile, past, past);

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A],
      oldWorkingDir: '/does/not/match/any/dir',
      newWorkingDir: '/Users/alice/target/project',
      projectsRoot,
    });

    expect(result.copied).toEqual([SESSION_A]);
    const copied = await fs.readFile(
      path.join(projectsRoot, sanitizeClaudeProjectKey('/Users/alice/target/project'), `${SESSION_A}.jsonl`),
      'utf8',
    );
    expect(copied).toBe('{"payload":"newest"}\n');
  });

  it('keeps the target untouched when it is not older than the source', async () => {
    const projectsRoot = await makeTempDir();
    const oldCwd = '/old/cwd';
    const newCwd = '/new/cwd';
    const sourceFile = await seedTranscript(projectsRoot, oldCwd, SESSION_A, '{"payload":"source"}\n');
    await seedTranscript(projectsRoot, newCwd, SESSION_A, '{"payload":"existing"}\n');
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(sourceFile, past, past);

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A],
      oldWorkingDir: oldCwd,
      newWorkingDir: newCwd,
      projectsRoot,
    });

    expect(result.copied).toEqual([]);
    expect(result.replaced).toEqual([]);
    expect(result.skipped).toEqual([SESSION_A]);
    const kept = await fs.readFile(
      path.join(projectsRoot, sanitizeClaudeProjectKey(newCwd), `${SESSION_A}.jsonl`),
      'utf8',
    );
    expect(kept).toBe('{"payload":"existing"}\n');
  });

  it('replaces a stale target copy when the source is newer (round-trip move)', async () => {
    const projectsRoot = await makeTempDir();
    const dirA = '/cwd/a';
    const dirB = '/cwd/b';
    const staleInA = await seedTranscript(projectsRoot, dirA, SESSION_A, '{"payload":"stale"}\n');
    await seedTranscript(projectsRoot, dirB, SESSION_A, '{"payload":"fresh-from-b"}\n');
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(staleInA, past, past);

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A],
      oldWorkingDir: dirB,
      newWorkingDir: dirA,
      projectsRoot,
    });

    expect(result.replaced).toEqual([SESSION_A]);
    expect(result.copied).toEqual([]);
    const refreshed = await fs.readFile(
      path.join(projectsRoot, sanitizeClaudeProjectKey(dirA), `${SESSION_A}.jsonl`),
      'utf8',
    );
    expect(refreshed).toBe('{"payload":"fresh-from-b"}\n');
  });

  it('records missing ids without aborting the rest', async () => {
    const projectsRoot = await makeTempDir();
    const oldCwd = '/old/cwd';
    await seedTranscript(projectsRoot, oldCwd, SESSION_B);

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A, SESSION_B],
      oldWorkingDir: oldCwd,
      newWorkingDir: '/new/cwd',
      projectsRoot,
    });

    expect(result.missing).toEqual([SESSION_A]);
    expect(result.copied).toEqual([SESSION_B]);
  });

  it('is a no-op for an empty id set', async () => {
    const projectsRoot = await makeTempDir();
    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: ['', '  '],
      oldWorkingDir: '/old/cwd',
      newWorkingDir: '/new/cwd',
      projectsRoot,
    });
    expect(result).toEqual({ copied: [], replaced: [], skipped: [], missing: [], targetKeyInexact: false });
  });

  it('gives up when the new cwd project key exceeds the exact-key length', async () => {
    const projectsRoot = await makeTempDir();
    const oldCwd = '/old/cwd';
    await seedTranscript(projectsRoot, oldCwd, SESSION_A);
    const longCwd = `/very/long/${'x'.repeat(300)}`;

    const result = await relocateClaudeSessionTranscripts({
      sdkSessionIds: [SESSION_A],
      oldWorkingDir: oldCwd,
      newWorkingDir: longCwd,
      projectsRoot,
    });

    expect(result.targetKeyInexact).toBe(true);
    expect(result.copied).toEqual([]);
    const entries = await fs.readdir(projectsRoot);
    expect(entries).toEqual([sanitizeClaudeProjectKey(oldCwd)]);
  });
});

describe('ensureClaudeTranscriptInWorkingDir', () => {
  const WORKING_DIR = '/Users/alice/Code/Tools/xdt-maker';

  it('returns in-place and leaves the file untouched when the transcript is already in the cwd dir', async () => {
    const projectsRoot = await makeTempDir();
    const file = await seedTranscript(projectsRoot, WORKING_DIR, SESSION_A, '{"payload":"here"}\n');
    const before = await fs.stat(file);

    const outcome = await ensureClaudeTranscriptInWorkingDir({
      sdkSessionId: SESSION_A,
      workingDir: WORKING_DIR,
      projectsRoot,
    });

    expect(outcome).toBe('in-place');
    const after = await fs.stat(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('restores a transcript stranded in another project dir (orphan worktree fork scenario)', async () => {
    const projectsRoot = await makeTempDir();
    await seedTranscript(
      projectsRoot,
      '/Users/alice/Code/Tools/xdt-maker-mobile-message-render-perf',
      SESSION_A,
      '{"payload":"forked"}\n',
    );

    const outcome = await ensureClaudeTranscriptInWorkingDir({
      sdkSessionId: SESSION_A,
      workingDir: WORKING_DIR,
      projectsRoot,
    });

    expect(outcome).toBe('restored');
    const restored = await fs.readFile(
      path.join(projectsRoot, sanitizeClaudeProjectKey(WORKING_DIR), `${SESSION_A}.jsonl`),
      'utf8',
    );
    expect(restored).toBe('{"payload":"forked"}\n');
    await expect(
      fs.stat(
        path.join(
          projectsRoot,
          sanitizeClaudeProjectKey('/Users/alice/Code/Tools/xdt-maker-mobile-message-render-perf'),
          `${SESSION_A}.jsonl`,
        ),
      ),
    ).resolves.toBeTruthy();
  });

  it('refreshes a stale target copy when a newer copy exists in another project dir (cwd drift)', async () => {
    const projectsRoot = await makeTempDir();
    const staleTarget = await seedTranscript(projectsRoot, WORKING_DIR, SESSION_A, '{"payload":"stale"}\n');
    await seedTranscript(projectsRoot, '/some/drifted/cwd', SESSION_A, '{"payload":"newest"}\n');
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(staleTarget, past, past);

    const outcome = await ensureClaudeTranscriptInWorkingDir({
      sdkSessionId: SESSION_A,
      workingDir: WORKING_DIR,
      projectsRoot,
    });

    expect(outcome).toBe('restored');
    const refreshed = await fs.readFile(staleTarget, 'utf8');
    expect(refreshed).toBe('{"payload":"newest"}\n');
  });

  it('keeps the target when it is newer than a stray copy elsewhere', async () => {
    const projectsRoot = await makeTempDir();
    const strayFile = await seedTranscript(projectsRoot, '/some/drifted/cwd', SESSION_A, '{"payload":"old-stray"}\n');
    const target = await seedTranscript(projectsRoot, WORKING_DIR, SESSION_A, '{"payload":"current"}\n');
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(strayFile, past, past);

    const outcome = await ensureClaudeTranscriptInWorkingDir({
      sdkSessionId: SESSION_A,
      workingDir: WORKING_DIR,
      projectsRoot,
    });

    expect(outcome).toBe('in-place');
    const kept = await fs.readFile(target, 'utf8');
    expect(kept).toBe('{"payload":"current"}\n');
  });

  it('returns missing when no project dir holds the transcript', async () => {
    const projectsRoot = await makeTempDir();

    const outcome = await ensureClaudeTranscriptInWorkingDir({
      sdkSessionId: SESSION_A,
      workingDir: WORKING_DIR,
      projectsRoot,
    });

    expect(outcome).toBe('missing');
  });

  it('returns target-key-inexact for an over-long workingDir without touching any files', async () => {
    const projectsRoot = await makeTempDir();
    await seedTranscript(projectsRoot, '/some/dir', SESSION_A);

    const outcome = await ensureClaudeTranscriptInWorkingDir({
      sdkSessionId: SESSION_A,
      workingDir: `/very/long/${'x'.repeat(300)}`,
      projectsRoot,
    });

    expect(outcome).toBe('target-key-inexact');
    const entries = await fs.readdir(projectsRoot);
    expect(entries).toEqual([sanitizeClaudeProjectKey('/some/dir')]);
  });
});
