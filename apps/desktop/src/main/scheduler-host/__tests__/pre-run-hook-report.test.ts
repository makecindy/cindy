import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  configurePreRunPosixLauncher,
  configurePreRunWindowsJobAddon,
  executePreRunHook,
  type PreRunHookInput,
  type PreRunHookResult,
} from '../pre-run-hook.js';
import { PRE_RUN_REPORT_FILE_ENV, runPreRunHookWithReport } from '../pre-run-hook-report.js';

configurePreRunWindowsJobAddon(path.resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

const input: PreRunHookInput = {
  command: 'legacy-unchanged',
  stdinPayload: { event: 'schedule-pre-run', scheduleId: 'schedule', scheduleName: 'fixture', runId: 'run', firedAt: 1 },
};
const passed: PreRunHookResult = {
  status: 'passed', decision: 'run', exitCode: 0, durationMs: 1, stdout: '', stderr: '',
  stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false,
};
const report = {
  type: 'pr.closed', summary: 'PR #42 已关闭：Example', url: 'https://github.com/octo/repo/pull/42',
  actor: 'octocat', occurredAt: 1800000000000,
};

it('passes a private file to the hook process and removes it before relaying', async () => {
  const paths: string[] = [];
  const data = Buffer.from(JSON.stringify(report)).toString('base64');
  const command = `node -e "require('fs').writeFileSync(process.env.CINDY_REPORT_FILE, Buffer.from('${data}', 'base64'))"`;
  const onReport = vi.fn(async () => {
    await expect(stat(paths.at(-1)!)).rejects.toHaveProperty('code', 'ENOENT');
  });
  for (let i = 0; i < 2; i++) {
    const result = await runPreRunHookWithReport({ ...input, command, timeoutMs: 4_000 }, async (hook) => {
      const file = hook.env?.[PRE_RUN_REPORT_FILE_ENV];
      expect(file).toBeTruthy();
      paths.push(file!);
      expect(await readFile(file!, 'utf8')).toBe('');
      if (process.platform !== 'win32') expect((await stat(file!)).mode & 0o777).toBe(0o600);
      return executePreRunHook(hook);
    }, {}, onReport);
    expect(result.status).toBe('passed');
  }
  expect(paths[0]).not.toBe(paths[1]);
  expect(onReport.mock.calls).toEqual([[{ ...report, mergeCommit: undefined }], [{ ...report, mergeCommit: undefined }]]);
});

it.each([
  ['invalid JSON', 'not JSON'],
  ['extra fields', JSON.stringify({ ...report, targetSessionId: 'fake-lead' })],
  ['too large', 'x'.repeat(4097)],
  ['too long', JSON.stringify({ ...report, summary: 'x'.repeat(401) })],
  ['unsafe URL', JSON.stringify({ ...report, url: 'file:///private/secret' })],
  ['missing', null],
])('ignores %s without changing the hook result', async (_name, content) => {
  const onReport = vi.fn();
  const log = { debug: vi.fn(), warn: vi.fn() };
  const outcome = await runPreRunHookWithReport(input, async (hook) => {
    if (content !== null) await writeFile(hook.env![PRE_RUN_REPORT_FILE_ENV]!, content);
    return passed;
  }, log, onReport);
  expect(outcome).toEqual(passed);
  expect(onReport).not.toHaveBeenCalled();
  expect(content === null ? log.debug : log.warn).toHaveBeenCalledOnce();
});

it('does not read reports from failed or timed-out hooks', async () => {
  for (const status of ['failed', 'timed_out'] as const) {
    const log = { warn: vi.fn() };
    const relay = vi.fn();
    const failed = { ...passed, status, decision: 'block', exitCode: 1 } as const;
    expect(await runPreRunHookWithReport(input, async (hook) => {
      await writeFile(hook.env![PRE_RUN_REPORT_FILE_ENV]!, 'bad JSON');
      return failed;
    }, log, relay)).toEqual(failed);
    expect(log.warn).not.toHaveBeenCalled();
    expect(relay).not.toHaveBeenCalled();
  }
});

it('does not read a replacement for the host-created file', async () => {
  const relay = vi.fn();
  await runPreRunHookWithReport(input, async (hook) => {
    const file = hook.env![PRE_RUN_REPORT_FILE_ENV]!;
    await unlink(file);
    await writeFile(file, JSON.stringify(report));
    return passed;
  }, {}, relay);
  expect(relay).not.toHaveBeenCalled();
});
