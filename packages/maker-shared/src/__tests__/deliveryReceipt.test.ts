import { describe, expect, it } from 'vitest';
import {
  buildDeliveryReceipt,
  judgeCommandOutcome,
  prStatusBatches,
  projectReceiptChangeSets,
  receiptMessagesMayBeTruncated,
  resolveDeliveryReceiptPath,
} from '../deliveryReceipt.js';
import { withToolProcessMedia } from '../toolProcessMedia.js';

describe('buildDeliveryReceipt', () => {
  it('keeps the changed file and the failed command exit code', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Fix the list',
      phase: 'finished',
      workingDir: '/repo',
      branch: 'fix/list',
      changedFiles: [{ path: 'src/list.ts', status: 'modified' }],
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't1',
          content: { toolName: 'Bash', toolUseId: 't1', input: { command: 'pnpm test:unit' } },
        },
        { role: 'tool_result', toolUseId: 't1', content: 'FAIL src/list.test.ts\nexit code 1' },
      ],
    });
    expect(receipt.changes.items.map((file) => file.path)).toEqual(['/repo/src/list.ts']);
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test:unit', outcome: 'exit 1', failed: true },
    ]);
    expect(receipt.conversationOnly).toBe(false);
    expect(judgeCommandOutcome({ text: 'exit code 1' })).toBe('exit 1');
  });

  it('does not render empty tables when the task only talked', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Just a question',
      phase: 'idle',
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: { text: 'hi' } },
      ],
    });
    expect(receipt.conversationOnly).toBe(true);
    expect(receipt.changes.shown).toBe(false);
    expect(receipt.verification.shown).toBe(false);
    expect(receipt.outputs.shown).toBe(false);
    expect(receipt.changes.items).toEqual([]);
    expect(receipt.ci).toBe('none');
    expect(receipt.phase).not.toBe('passed');
  });

  it('does not call an imported write a conversation when no file list was captured', () => {
    const written = buildDeliveryReceipt({
      title: 'Imported',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'write',
          content: {
            toolName: 'Write',
            toolUseId: 'write',
            input: { file_path: '/repo/out/report.md', content: 'hello' },
          },
        },
        { role: 'tool_result', toolUseId: 'write', content: 'Wrote report.md' },
      ],
    });
    expect(written.conversationOnly).toBe(false);
    expect(written.changes.items).toEqual([]);
    expect(written.outputs.items).toEqual([]);
    const failed = buildDeliveryReceipt({
      title: 'Imported',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'edit',
          content: { toolName: 'Edit', toolUseId: 'edit', input: { file_path: '/repo/a.ts' } },
        },
        { role: 'tool_result', toolUseId: 'edit', content: '<tool_use_error>failed</tool_use_error>' },
      ],
    });
    expect(failed.conversationOnly).toBe(true);
    const readOnly = buildDeliveryReceipt({
      title: 'Imported',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'read',
          content: { toolName: 'Read', toolUseId: 'read', input: { file_path: '/repo/a.ts' } },
        },
        { role: 'tool_result', toolUseId: 'read', content: 'contents' },
      ],
    });
    expect(readOnly.conversationOnly).toBe(true);
  });

  it('does not call a delivered image a conversation when no file list was captured', () => {
    const image = (body: Record<string, unknown>) => JSON.stringify(body);
    const delivered = buildDeliveryReceipt({
      title: 'Draw',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'img',
          content: { toolName: 'imagegen', toolUseId: 'img', input: { prompt: 'a cat' } },
        },
        {
          role: 'tool_result',
          toolUseId: 'img',
          content: image({
            ok: true,
            kind: 'generation',
            xdt_image_url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png',
          }),
        },
      ],
    });
    expect(delivered.conversationOnly).toBe(false);
    expect(delivered.changes.items).toEqual([]);
    expect(delivered.outputs.items).toEqual([]);
    const failed = buildDeliveryReceipt({
      title: 'Draw',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'img',
          content: { toolName: 'imagegen', toolUseId: 'img', input: {} },
        },
        {
          role: 'tool_result',
          toolUseId: 'img',
          content: image({ ok: false, kind: 'generation' }),
        },
      ],
    });
    expect(failed.conversationOnly).toBe(true);
    const unmanaged = buildDeliveryReceipt({
      title: 'Draw',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'img',
          content: { toolName: 'imagegen', toolUseId: 'img', input: {} },
        },
        {
          role: 'tool_result',
          toolUseId: 'img',
          content: image({ ok: true, xdt_image_url: 'file:///tmp/cat.png' }),
        },
      ],
    });
    expect(unmanaged.conversationOnly).toBe(true);
    const talk = buildDeliveryReceipt({
      title: 'Draw',
      messages: [
        { role: 'assistant', content: 'here is xdt_image_url but nothing was saved' },
      ],
    });
    expect(talk.conversationOnly).toBe(true);
  });

  it('does not call a completed built-in media result a conversation', () => {
    const blob = (name: string) => 'cindy-media://blobs/' + name.repeat(64).slice(0, 64) + '.png';
    const media = (toolUseId: string, toolName: string, body: Record<string, unknown>) => buildDeliveryReceipt({
      title: 'Draw',
      messages: [
        {
          role: 'tool_use',
          toolUseId,
          content: { toolName, toolUseId, input: { action: 'poll', invocation_id: 'inv' } },
        },
        { role: 'tool_result', toolUseId, content: JSON.stringify(body) },
      ],
    });
    const image = media('img', 'mcp:cindy:media', {
      ok: true,
      status: 'complete',
      invocation_id: 'inv',
      xdt_image_urls: [blob('a')],
    });
    expect(image.conversationOnly).toBe(false);
    expect(image.changes.items).toEqual([]);
    expect(image.outputs.items).toEqual([]);
    const video = media('vid', 'mcp__cindy__media', {
      ok: true,
      status: 'complete',
      invocation_id: 'inv',
      xdt_video_urls: ['xdt-video://session/clip.mp4'],
    });
    expect(video.conversationOnly).toBe(false);
    expect(video.outputs.items).toEqual([]);
    expect(media('bad', 'mcp:cindy:media', {
      ok: false,
      errorCode: 'UPSTREAM_TASK_FAILED',
    }).conversationOnly).toBe(true);
    expect(media('wait', 'mcp:cindy:media', {
      ok: true,
      status: 'pending',
      invocation_id: 'inv',
    }).conversationOnly).toBe(true);
    expect(media('file', 'mcp:cindy:media', {
      ok: true,
      status: 'complete',
      xdt_image_urls: ['file:///tmp/cat.png'],
    }).conversationOnly).toBe(true);
    expect(media('empty', 'mcp:cindy:media', {
      ok: true,
      status: 'complete',
      xdt_image_urls: [],
    }).conversationOnly).toBe(true);
    expect(buildDeliveryReceipt({
      title: 'Draw',
      messages: [
        {
          role: 'tool_result',
          toolUseId: 'orphan',
          content: JSON.stringify({
            ok: true,
            status: 'complete',
            xdt_image_urls: [blob('b')],
          }),
        },
      ],
    }).conversationOnly).toBe(true);
    expect(media('other', 'mcp:other:media', {
      ok: true,
      status: 'complete',
      xdt_image_urls: [blob('c')],
    }).conversationOnly).toBe(true);
  });

  it('says CI is unknown when the pull request status was not read', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Open a PR',
      phase: 'finished',
      pullRequests: [{ url: 'https://github.com/acme/app/pull/12', status: 'unknown', checks: null }],
    });
    expect(receipt.prUrl).toBe('https://github.com/acme/app/pull/12');
    expect(receipt.ci).toBe('unknown');
    expect(receipt.ci).not.toBe('passed');
  });

  it('does not treat preview or temp files as outputs', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Write a report',
      phase: 'finished',
      workingDir: '/repo',
      changedFiles: [
        { path: '/repo/preview/shot.png', status: 'added' },
        { path: '/repo/tmp/notes.pdf', status: 'added' },
        { path: '/repo/.preview/page.html', status: 'added' },
        { path: '/repo/out/report.pdf', status: 'added' },
      ],
    });
    expect(receipt.outputs.items).toEqual([{ path: '/repo/out/report.pdf', name: 'report.pdf' }]);
    expect(receipt.changes.items).toHaveLength(4);
  });

  it('keeps Codex exec and Pi bash commands, including a failed exit code', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Run checks',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'pi',
          content: { toolName: 'bash', toolUseId: 'pi', input: { command: 'pnpm test' } },
        },
        { role: 'tool_result', toolUseId: 'pi', content: 'exit code 1' },
        {
          role: 'tool_use',
          toolUseId: 'codex',
          content: { toolName: 'exec', toolUseId: 'codex', input: { command: 'git status' } },
        },
        { role: 'tool_result', toolUseId: 'codex', content: 'Process exited with code 0' },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'exit 1', failed: true },
      { command: 'git status', outcome: 'exit 0', failed: false },
    ]);
  });

  it('keeps a failed imported Codex command stored in cmd', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Imported history',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'imported',
          content: { toolName: 'exec_command', toolUseId: 'imported', input: { cmd: 'pnpm test' } },
        },
        { role: 'tool_result', toolUseId: 'imported', content: '<tool_use_error>failed</tool_use_error>' },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'failed', failed: true },
    ]);
    expect(receipt.conversationOnly).toBe(false);
  });

  it('keeps the exit code from an imported Codex result line', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Imported history',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'imported',
          content: { toolName: 'exec_command', toolUseId: 'imported', input: { cmd: 'pnpm test' } },
        },
        {
          role: 'tool_result',
          toolUseId: 'imported',
          content: 'Process exited with code 1',
        },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'exit 1', failed: true },
    ]);
    expect(judgeCommandOutcome({ text: 'Process exited with code 0' })).toBe('exit 0');
  });

  it('keeps a failed ACP execute command and ignores a display title', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Plugin task',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'acp',
          content: {
            toolName: 'Run command',
            toolUseId: 'acp',
            acpKind: 'execute',
            input: { CommandLine: 'false' },
          },
        },
        { role: 'tool_result', toolUseId: 'acp', content: 'Process exited with code 1' },
        {
          role: 'tool_use',
          toolUseId: 'title',
          content: { toolName: 'Run npm test', toolUseId: 'title', input: { command: 'pnpm test' } },
        },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'false', outcome: 'exit 1', failed: true },
    ]);
    expect(receipt.conversationOnly).toBe(false);
  });

  it('keeps a failed imported Codex shell_command', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Imported history',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'shell',
          content: { toolName: 'shell_command', toolUseId: 'shell', input: { command: 'pnpm test' } },
        },
        { role: 'tool_result', toolUseId: 'shell', content: 'Process exited with code 1' },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'exit 1', failed: true },
    ]);
    expect(receipt.conversationOnly).toBe(false);
  });

  it('keeps a failed Claude PowerShell command and ignores a zero-failure summary', () => {
    const failed = buildDeliveryReceipt({
      title: 'Windows checks',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'ps',
          content: { toolName: 'PowerShell', toolUseId: 'ps', input: { command: 'pnpm test' } },
        },
        { role: 'tool_result', toolUseId: 'ps', content: '<tool_use_error>failed</tool_use_error>' },
      ],
    });
    expect(failed.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'failed', failed: true },
    ]);
    expect(judgeCommandOutcome({
      text: '100% tests passed, 0 tests failed out of 1',
    })).toBeUndefined();
    expect(judgeCommandOutcome({ text: '2 tests failed' })).toBe('tests failed');
    expect(judgeCommandOutcome({
      text: '0 tests failed out of 1\n1 tests failed out of 1',
    })).toBe('tests failed');
    expect(judgeCommandOutcome({
      text: 'auto-resume exit 1: keeps the running turn',
    })).toBeUndefined();
    expect(judgeCommandOutcome({
      text: 'renders AssertionError as plain text',
    })).toBeUndefined();
    expect(judgeCommandOutcome({
      text: 'ok 1 - renders 2 tests failed as plain text\n# fail 0\n# tests 1\n# pass 1',
    })).toBeUndefined();
    const titled = buildDeliveryReceipt({
      title: 'Checks',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'title',
          content: { toolName: 'bash', toolUseId: 'title', input: { command: 'node --test' } },
        },
        {
          role: 'tool_result',
          toolUseId: 'title',
          content: 'ok 1 - renders 2 tests failed as plain text',
        },
      ],
    });
    expect(titled.verification.items).toEqual([
      { command: 'node --test', outcome: '', failed: false },
    ]);
    expect(judgeCommandOutcome({
      text: 'not ok\nAssertionError: expected 1 to equal 2',
    })).toBe('tests failed');
    expect(judgeCommandOutcome({ text: 'ok\nProcess exited with code 1' })).toBe('exit 1');
  });

  it('keeps a failed Pi PowerShell command', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Windows checks',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 'ps',
          content: { toolName: 'powershell', toolUseId: 'ps', input: { command: 'pnpm test' } },
        },
        { role: 'tool_result', toolUseId: 'ps', content: 'Process exited with code 1' },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'exit 1', failed: true },
    ]);
  });

  it('keeps a created file in outputs after a later edit, and drops it after deletion', () => {
    const kept = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [
        { path: '/repo/out/report.pdf', status: 'added' },
        { path: '/repo/out/report.pdf', status: 'modified' },
      ],
    });
    expect(kept.outputs.items).toEqual([{ path: '/repo/out/report.pdf', name: 'report.pdf' }]);
    const removed = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [
        { path: '/repo/out/report.pdf', status: 'added' },
        { path: '/repo/out/report.pdf', status: 'deleted' },
      ],
    });
    expect(removed.outputs.shown).toBe(false);
    const dotted = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [
        { path: './out/report.csv', cwd: '/repo', status: 'added' },
        { path: 'out/report.csv', cwd: '/repo', status: 'deleted' },
      ],
    });
    expect(dotted.outputs.shown).toBe(false);
    expect(dotted.changes.items).toEqual([{ path: '/repo/out/report.csv', openable: false }]);
  });

  it('drops an undone file and follows a later rename of a created file', () => {
    const undone = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [{ path: '/repo/out/report.csv', status: 'added', applied: false }],
    });
    expect(undone.outputs.shown).toBe(false);
    expect(undone.changes.shown).toBe(false);
    const renamed = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [
        { path: '/repo/out/report.csv', status: 'added' },
        { path: '/repo/out/final.csv', oldPath: '/repo/out/report.csv', status: 'renamed' },
      ],
    });
    expect(renamed.outputs.items).toEqual([{ path: '/repo/out/final.csv', name: 'final.csv' }]);
    expect(renamed.changes.items).toEqual([
      { path: '/repo/out/report.csv', openable: false },
      { path: '/repo/out/final.csv', openable: true },
    ]);
  });

  it('treats a persisted tool-error wrapper as a failed command', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Run checks',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't1',
          content: { toolName: 'exec', toolUseId: 't1', input: { command: 'pnpm test' } },
        },
        {
          role: 'tool_result',
          toolUseId: 't1',
          content: '<tool_use_error>rejected</tool_use_error>',
        },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'failed', failed: true },
    ]);
  });

  it('leaves a Windows absolute path unchanged and does not read JSON stdout as an exit code', () => {
    const root = ['', '', 'server', 'share', 'repo'].join('\\');
    const unc = ['', '', 'server', 'share', 'repo', 'out', 'report.csv'].join('\\');
    const extended = ['\\\\?\\C:', 'repo', 'out', 'report.csv'].join('\\');
    expect(resolveDeliveryReceiptPath(unc, root)).toBe(unc);
    expect(resolveDeliveryReceiptPath('out/report.csv', root)).toBe(unc);
    expect(resolveDeliveryReceiptPath(extended, ['\\\\?\\C:', 'repo'].join('\\'))).toBe(extended);
    const receipt = buildDeliveryReceipt({
      title: 'Report',
      changedFiles: [{ path: 'out/report.csv', status: 'added', cwd: root }],
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't1',
          content: { toolName: 'exec', toolUseId: 't1', input: { command: 'print-report' } },
        },
        { role: 'tool_result', toolUseId: 't1', content: '{"exitCode":7}' },
      ],
    });
    expect(receipt.changes.items.map((file) => file.path)).toEqual([unc]);
    const folded = buildDeliveryReceipt({
      title: 'Report',
      workingDir: 'C:\\repo',
      changedFiles: [
        { path: 'out/report.csv', status: 'added', cwd: 'C:\\repo' },
        { path: 'out/REPORT.csv', status: 'deleted', cwd: 'C:\\repo' },
      ],
    });
    expect(folded.outputs.shown).toBe(false);
    expect(folded.changes.items).toEqual([
      { path: 'C:\\repo\\out\\REPORT.csv', openable: false },
    ]);
    const distinct = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [
        { path: '/repo/out/report.csv', status: 'added' },
        { path: '/repo/out/REPORT.csv', status: 'added' },
      ],
    });
    expect(distinct.outputs.items.map((file) => file.path)).toEqual([
      '/repo/out/report.csv',
      '/repo/out/REPORT.csv',
    ]);
    expect(receipt.verification.items).toEqual([
      { command: 'print-report', outcome: '', failed: false },
    ]);
    const printedError = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't2',
          content: { toolName: 'exec', toolUseId: 't2', input: { command: 'print-json' } },
        },
        { role: 'tool_result', toolUseId: 't2', content: '{"isError":true}' },
      ],
    });
    expect(printedError.verification.items).toEqual([
      { command: 'print-json', outcome: '', failed: false },
    ]);
    const decoded = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't3',
          content: { toolName: 'exec', toolUseId: 't3', input: { command: 'print-json' } },
        },
        { role: 'tool_result', toolUseId: 't3', content: { exitCode: 7, isError: true } },
      ],
    });
    expect(decoded.verification.items).toEqual([
      { command: 'print-json', outcome: '', failed: false },
    ]);
    const printedDiagnostics = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't4',
          content: { toolName: 'exec', toolUseId: 't4', input: { command: 'print-json' } },
        },
        {
          role: 'tool_result',
          toolUseId: 't4',
          content: { diagnostics: { isError: true } },
        },
      ],
    });
    expect(printedDiagnostics.verification.items).toEqual([
      { command: 'print-json', outcome: '', failed: false },
    ]);
    const mediaFailure = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't5',
          content: {
            toolName: 'Run command',
            toolUseId: 't5',
            acpKind: 'execute',
            input: { CommandLine: 'false' },
          },
        },
        {
          role: 'tool_result',
          toolUseId: 't5',
          content: {
            text: '<tool_use_error>failed</tool_use_error>',
            cindy_process_media: [{ kind: 'image', url: 'https://example.com/a.png' }],
          },
        },
      ],
    });
    expect(mediaFailure.verification.items).toEqual([
      { command: 'false', outcome: 'failed', failed: true },
    ]);
    const unvalidatedMedia = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't6',
          content: { toolName: 'exec', toolUseId: 't6', input: { command: 'print-json' } },
        },
        {
          role: 'tool_result',
          toolUseId: 't6',
          content: {
            text: '<tool_use_error>failed</tool_use_error>',
            cindy_process_media: [{ kind: 'image', url: 'not-a-url' }],
          },
        },
      ],
    });
    expect(unvalidatedMedia.verification.items).toEqual([
      { command: 'print-json', outcome: '', failed: false },
    ]);
    const longFailure = `<tool_use_error>${'x'.repeat(9000)}</tool_use_error>`;
    const truncatedMedia = JSON.parse(withToolProcessMedia(longFailure, [
      { kind: 'image', url: 'https://example.com/a.png' },
    ])) as { text: string };
    expect(truncatedMedia.text.startsWith('<tool_use_error>')).toBe(true);
    expect(truncatedMedia.text.endsWith('</tool_use_error>')).toBe(false);
    const truncated = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't7',
          content: { toolName: 'exec', toolUseId: 't7', input: { command: 'false' } },
        },
        { role: 'tool_result', toolUseId: 't7', content: truncatedMedia },
      ],
    });
    expect(truncated.verification.items).toEqual([
      { command: 'false', outcome: 'failed', failed: true },
    ]);
    const plainPrefix = buildDeliveryReceipt({
      title: 'Report',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't8',
          content: { toolName: 'exec', toolUseId: 't8', input: { command: 'print-json' } },
        },
        { role: 'tool_result', toolUseId: 't8', content: '<tool_use_error>printed' },
      ],
    });
    expect(plainPrefix.verification.items).toEqual([
      { command: 'print-json', outcome: '', failed: false },
    ]);
    expect(prStatusBatches(Array.from({ length: 11 }, (_, index) => index)).map((batch) => batch.length))
      .toEqual([10, 1]);
    expect(receiptMessagesMayBeTruncated(100)).toBe(true);
    expect(receiptMessagesMayBeTruncated(99)).toBe(false);
    const unreadHistory = buildDeliveryReceipt({
      title: 'Long chat',
      captureIncomplete: receiptMessagesMayBeTruncated(100),
    });
    expect(unreadHistory.conversationOnly).toBe(false);
  });

  it('keeps a truncated persisted failure marker as failed', () => {
    const text = `<tool_use_error>${'x'.repeat(20)}

[tool result diagnostics: {"isError":true}]

[tool result truncated: stored first 8KB]`;
    const receipt = buildDeliveryReceipt({
      title: 'Run',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't1',
          content: { toolName: 'bash', toolUseId: 't1', input: { command: 'pnpm test' } },
        },
        { role: 'tool_result', toolUseId: 't1', content: text },
      ],
    });
    expect(receipt.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'failed', failed: true },
    ]);
  });

  it('excludes a preview file using the change set directory, not the telemetry subdirectory', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Preview',
      workingDir: '/repo/preview',
      changedFiles: [{ path: '/repo/preview/report.csv', status: 'added', cwd: '/repo' }],
    });
    expect(receipt.outputs.shown).toBe(false);
    expect(receipt.changes.items.map((file) => file.path)).toEqual(['/repo/preview/report.csv']);
  });

  it('keeps a compacted command failure and does not revive a moved file at its old path', () => {
    const renamed = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      changedFiles: [
        { path: '/repo/out/report.csv', status: 'added' },
        { path: '/repo/out/draft.csv', oldPath: '/repo/out/report.csv', status: 'renamed' },
        { path: '/repo/out/report.csv', oldPath: '/repo/out/source.csv', status: 'renamed' },
      ],
    });
    expect(renamed.outputs.items.map((file) => file.path)).toEqual(['/repo/out/draft.csv']);
    const archived = buildDeliveryReceipt({
      title: 'Run',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't1',
          content: { toolName: 'bash', toolUseId: 't1', input: { command: 'pnpm test' } },
        },
        {
          role: 'tool_result',
          toolUseId: 't1',
          content: {
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: 120,
            compactedAt: 1,
            diagnostics: { isError: true },
          },
        },
      ],
    });
    expect(archived.verification.items).toEqual([
      { command: 'pnpm test', outcome: 'failed', failed: true },
    ]);
    const kept = buildDeliveryReceipt({
      title: 'Run',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't2',
          content: { toolName: 'bash', toolUseId: 't2', input: { command: 'pnpm lint' } },
        },
        {
          role: 'tool_result',
          toolUseId: 't2',
          content: {
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: 80,
            compactedAt: 1,
            diagnostics: { ok: true },
          },
        },
      ],
    });
    expect(kept.verification.items).toEqual([
      { command: 'pnpm lint', outcome: 'ok', failed: false },
    ]);
    const disagreed = buildDeliveryReceipt({
      title: 'Run',
      messages: [
        {
          role: 'tool_use',
          toolUseId: 't3',
          content: { toolName: 'bash', toolUseId: 't3', input: { command: 'pnpm check' } },
        },
        {
          role: 'tool_result',
          toolUseId: 't3',
          content: {
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: 80,
            compactedAt: 1,
            diagnostics: { isError: false, ok: false },
          },
        },
      ],
    });
    expect(disagreed.verification.items).toEqual([
      { command: 'pnpm check', outcome: 'failed', failed: true },
    ]);
  });

  it('does not let an undone truncated change set hide a later deliverable', () => {
    const projected = projectReceiptChangeSets([
      {
        createdAt: 1,
        cwd: '/repo',
        workspaceState: 'undone',
        state: 'complete',
        incompleteReasons: [],
        fileCount: 51,
        files: Array.from({ length: 50 }, (_, index) => ({
          path: `old-${index}.txt`,
          status: 'modified',
        })),
      },
      {
        createdAt: 2,
        cwd: '/repo',
        workspaceState: 'applied',
        state: 'complete',
        incompleteReasons: [],
        fileCount: 1,
        files: [{ path: 'out/report.csv', status: 'added' }],
      },
    ]);
    expect(projected.fileHistoryTruncated).toBe(false);
    expect(projected.unlistedChangeCount).toBe(0);
    const receipt = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      ...projected,
    });
    expect(receipt.outputs.items.map((file) => file.name)).toEqual(['report.csv']);
    expect(receipt.changes.omitted).toBe(0);
    expect(receipt.changes.items.map((file) => file.path)).toEqual(['/repo/out/report.csv']);
  });

  it('does not keep an output when the file history was truncated', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      fileHistoryTruncated: true,
      captureIncomplete: true,
      changedFiles: [{ path: '/repo/out/report.pdf', status: 'added' }],
    });
    expect(receipt.outputs.shown).toBe(false);
    expect(receipt.conversationOnly).toBe(false);
    expect(receipt.changes.items.map((file) => file.path)).toEqual(['/repo/out/report.pdf']);
  });

  it('drops outputs when a later applied diff was discarded', () => {
    const projected = projectReceiptChangeSets([
      {
        createdAt: 1,
        cwd: '/repo',
        workspaceState: 'applied',
        state: 'complete',
        incompleteReasons: [],
        fileCount: 1,
        files: [{ path: 'out/report.csv', status: 'added' }],
      },
      {
        createdAt: 2,
        cwd: '/repo',
        workspaceState: 'applied',
        state: 'partial',
        incompleteReasons: ['diff-too-large'],
        fileCount: 0,
        files: [],
      },
    ]);
    expect(projected.fileHistoryTruncated).toBe(true);
    const receipt = buildDeliveryReceipt({
      title: 'Report',
      workingDir: '/repo',
      ...projected,
    });
    expect(receipt.outputs.shown).toBe(false);
    const sensitive = projectReceiptChangeSets([
      {
        createdAt: 1,
        cwd: '/repo',
        workspaceState: 'applied',
        state: 'partial',
        incompleteReasons: ['sensitive-file'],
        fileCount: 1,
        files: [{ path: 'out/report.csv', status: 'added' }],
      },
    ]);
    expect(sensitive.fileHistoryTruncated).toBe(false);
    expect(sensitive.captureIncomplete).toBe(true);
  });

  it('does not call an incomplete capture a conversation with no file changes', () => {
    const receipt = buildDeliveryReceipt({
      title: 'Edit env',
      captureIncomplete: true,
    });
    expect(receipt.conversationOnly).toBe(false);
    expect(receipt.changes.shown).toBe(false);
  });

  it('does not describe an unread pull-request list as none or passed', () => {
    const receipt = buildDeliveryReceipt({
      title: 'PR',
      pullRequestsUnavailable: true,
    });
    expect(receipt.ci).toBe('unknown');
    expect(receipt.prUrl).toBeNull();
  });
});
