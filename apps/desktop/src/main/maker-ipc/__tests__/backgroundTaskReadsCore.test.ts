import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  readOutputTailForSession, readWorkflowProgressForTask, type BackgroundTaskReadSources,
} from '../backgroundTaskReadsCore.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function sources(overrides: Partial<BackgroundTaskReadSources> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-task-reads-'));
  roots.push(root);
  const work = path.join(root, 'work');
  const output = path.join(root, 'bash-1.output');
  fs.writeFileSync(output, 'tail\n');
  const writeWorkflow = (sdkSessionId: string, runId: string) => {
    const dir = path.join(root, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'), sdkSessionId, 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wf_1.json'), JSON.stringify({ taskId: 'wf', runId, status: 'running' }));
  };
  writeWorkflow('sdk-live', 'live-run');
  writeWorkflow('sdk-row', 'row-run');
  const rowReads: string[] = [];
  const src: BackgroundTaskReadSources = {
    findActiveSession: id => ({
      live: { workDir: work, sdkSessionId: 'sdk-live' },
      remote: { workDir: work, sdkSessionId: 'sdk-live', remoteHostId: 'ssh' },
      bare: { workDir: null },
    } as Record<string, ReturnType<BackgroundTaskReadSources['findActiveSession']>>)[id],
    getLiveSession: () => ({ listBackgroundTasks: () => [{ taskId: 'bash-1', outputFile: output }] }),
    readSessionRow: async id => {
      rowReads.push(id);
      if (id === 'row-remote') return { workingDir: work, sdkSessionId: 'sdk-row', remoteHostId: 'ssh' };
      return id === 'row' ? { workingDir: work, sdkSessionId: 'sdk-row', remoteHostId: null } : undefined;
    },
    homeDir: () => root,
    ...overrides,
  };
  return { src, rowReads };
}

describe('background task read core shared by Desktop and Host', () => {
  it('tails only local live sessions and maps failures to the renderer reasons', async () => {
    const { src } = sources();
    await expect(readOutputTailForSession(src, 'live', 'bash-1')).resolves.toMatchObject({ ok: true, text: 'tail\n', size: 5 });
    await expect(readOutputTailForSession(src, 'remote', 'bash-1')).resolves.toEqual({ ok: false, reason: 'unavailable' });
    await expect(readOutputTailForSession(src, '', 'bash-1')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(readOutputTailForSession(src, 7, 'bash-1')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    await expect(readOutputTailForSession(src, 'live', '')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    const broken = sources({ findActiveSession: () => { throw new Error('maker gone'); } }).src;
    await expect(readOutputTailForSession(broken, 'live', 'bash-1')).resolves.toEqual({ ok: false, reason: 'read_failed' });
  });

  it('reads workflow progress from live sessions, then the stored row, and answers null otherwise', async () => {
    const { src, rowReads } = sources();
    await expect(readWorkflowProgressForTask(src, 'live', 'wf')).resolves.toMatchObject({ runId: 'live-run' });
    await expect(readWorkflowProgressForTask(src, 'remote', 'wf')).resolves.toBeNull();
    await expect(readWorkflowProgressForTask(src, 'bare', 'wf')).resolves.toBeNull();
    expect(rowReads).toEqual([]);
    await expect(readWorkflowProgressForTask(src, 'row', 'wf')).resolves.toMatchObject({ runId: 'row-run' });
    await expect(readWorkflowProgressForTask(src, 'missing', 'wf')).resolves.toBeNull();
    expect(rowReads).toEqual(['row', 'missing']);
    await expect(readWorkflowProgressForTask(src, 'row', '')).resolves.toBeNull();
    await expect(readWorkflowProgressForTask(src, 3, 'wf')).resolves.toBeNull();
    await expect(readWorkflowProgressForTask(src, 'row-remote', 'wf')).resolves.toBeNull();
    const noDb = sources({ readSessionRow: () => { throw new Error('DbClient not ready'); } }).src;
    await expect(readWorkflowProgressForTask(noDb, 'row', 'wf')).resolves.toBeNull();
  });
});
