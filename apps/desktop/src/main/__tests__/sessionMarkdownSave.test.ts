import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { BrowserWindow, IpcMainInvokeEvent, SaveDialogOptions, SaveDialogReturnValue } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { throwIpcError } from '../utils/ipcValidate';
import {
  saveMarkdownFileWithDialog,
  type SaveMarkdownFileDeps,
} from '../sessionMarkdownSave';

function makeEvent(): IpcMainInvokeEvent {
  return {
    sender: {} as IpcMainInvokeEvent['sender'],
    senderFrame: null,
  } as IpcMainInvokeEvent;
}

function makeWindow(destroyed = false): BrowserWindow {
  return {
    isDestroyed: () => destroyed,
  } as unknown as BrowserWindow;
}

describe('saveMarkdownFileWithDialog', () => {
  let tempDir: string;
  let ownerScope: string;
  let boundaryPending: boolean;
  let dbHandle: object;
  let sessionAlive: boolean;
  let showSaveDialog: ReturnType<
    typeof vi.fn<(win: BrowserWindow, options: SaveDialogOptions) => Promise<SaveDialogReturnValue>>
  >;
  let assertTrustedSender: ReturnType<typeof vi.fn<(event: IpcMainInvokeEvent) => void>>;

  function makeDeps(overrides: Partial<SaveMarkdownFileDeps> = {}): SaveMarkdownFileDeps {
    return {
      assertTrustedSender,
      windowForSender: () => makeWindow(false),
      showSaveDialog,
      ownerScopeKey: () => ownerScope,
      isBoundaryPending: () => boundaryPending,
      sessionDbHandle: () => dbHandle,
      isSessionAlive: async () => sessionAlive,
      ...overrides,
    };
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-md-save-test-'));
    ownerScope = 'cloud:user-1:1';
    boundaryPending = false;
    dbHandle = { id: 1 };
    sessionAlive = true;
    showSaveDialog = vi.fn();
    assertTrustedSender = vi.fn();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('rejects untrusted IPC senders before opening save dialog or touching disk', async () => {
    assertTrustedSender.mockImplementation(() => {
      throwIpcError('PERMISSION_DENIED', 'untrusted sender');
    });

    await expect(
      saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'chat.md', content: '# Hi\n' },
        makeDeps(),
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/);

    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('rejects renderer-supplied target path fields', async () => {
    const forbiddenPath = path.join(tempDir, 'injected.md');
    for (const field of ['filePath', 'path', 'targetPath', 'defaultPath'] as const) {
      await expect(
        saveMarkdownFileWithDialog(
          makeEvent(),
          {
            sessionId: 'sess-1',
            defaultFileName: 'chat.md',
            content: '# Hi\n',
            [field]: forbiddenPath,
          },
          makeDeps(),
        ),
      ).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(showSaveDialog).not.toHaveBeenCalled();
    expect(fs.existsSync(forbiddenPath)).toBe(false);
  });

  it('writes UTF-8 markdown atomically to the native dialog path and sanitizes defaultPath', async () => {
    const targetPath = path.join(tempDir, 'exported.md');
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: targetPath });

    const result = await saveMarkdownFileWithDialog(
      makeEvent(),
      {
        sessionId: 'sess-1',
        defaultFileName: '../../bad:name/CON.md',
        content: '# Hello\n\n## User\n\nTest\n',
      },
      makeDeps(),
    );

    expect(result).toEqual({ status: 'ok' });
    expect(showSaveDialog).toHaveBeenCalledWith(expect.anything(), {
      defaultPath: 'bad name CON.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('# Hello\n\n## User\n\nTest\n');
    expect(fs.readdirSync(tempDir)).toEqual(['exported.md']);
  });

  it('returns canceled without writing when user cancels save dialog', async () => {
    const targetPath = path.join(tempDir, 'never.md');
    showSaveDialog.mockResolvedValue({ canceled: true, filePath: '' });

    const result = await saveMarkdownFileWithDialog(
      makeEvent(),
      { sessionId: 'sess-1', defaultFileName: 'chat.md', content: '# Hi\n' },
      makeDeps(),
    );

    expect(result).toEqual({ status: 'canceled' });
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(fs.readdirSync(tempDir)).toEqual([]);
  });

  it('aborts without writing if account switches while save dialog is open', async () => {
    const targetPath = path.join(tempDir, 'switched.md');
    showSaveDialog.mockImplementation(async () => {
      ownerScope = 'cloud:user-2:2';
      return { canceled: false, filePath: targetPath };
    });

    const result = await saveMarkdownFileWithDialog(
      makeEvent(),
      { sessionId: 'sess-1', defaultFileName: 'chat.md', content: '# Secret\n' },
      makeDeps(),
    );

    expect(result).toEqual({ status: 'aborted' });
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  it('rejects without writing if session is deleted while save dialog is open', async () => {
    const targetPath = path.join(tempDir, 'deleted.md');
    showSaveDialog.mockImplementation(async () => {
      sessionAlive = false;
      return { canceled: false, filePath: targetPath };
    });

    await expect(
      saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'chat.md', content: '# Deleted\n' },
        makeDeps(),
      ),
    ).rejects.toThrow(/NOT_FOUND/);

    expect(fs.existsSync(targetPath)).toBe(false);
  });

  it('refuses to overwrite a symlink target', async () => {
    const realFile = path.join(tempDir, 'real.md');
    const symlinkTarget = path.join(tempDir, 'link.md');
    fs.writeFileSync(realFile, 'original', 'utf8');
    fs.symlinkSync(realFile, symlinkTarget);
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: symlinkTarget });

    await expect(
      saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'chat.md', content: '# Overwrite\n' },
        makeDeps(),
      ),
    ).rejects.toThrow(/PRECONDITION_FAILED/);

    expect(fs.readFileSync(realFile, 'utf8')).toBe('original');
  });

  it('cleans up without leaving a partial file when atomic write fails', async () => {
    const targetPath = path.join(tempDir, 'fail.md');
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: targetPath });

    await expect(
      saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'chat.md', content: '# Fail\n' },
        makeDeps({
          writeFileAtomic: async () => {
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          },
        }),
      ),
    ).rejects.toThrow(/SHARE_EXPORT_FAILED/);

    expect(fs.existsSync(targetPath)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'creates new exports with 0600 permissions and preserves existing file permissions on overwrite',
    async () => {
      const freshPath = path.join(tempDir, 'fresh.md');
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: freshPath });
      const freshResult = await saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'fresh.md', content: '# Fresh\n' },
        makeDeps(),
      );
      expect(freshResult).toEqual({ status: 'ok' });
      expect(fs.statSync(freshPath).mode & 0o777).toBe(0o600);

      const privatePath = path.join(tempDir, 'private.md');
      fs.writeFileSync(privatePath, '# Old\n', { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(privatePath, 0o600);
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: privatePath });
      const privateResult = await saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'private.md', content: '# Updated\n' },
        makeDeps(),
      );
      expect(privateResult).toEqual({ status: 'ok' });
      expect(fs.statSync(privatePath).mode & 0o777).toBe(0o600);

      const groupReadablePath = path.join(tempDir, 'shared.md');
      fs.writeFileSync(groupReadablePath, '# Old\n', { encoding: 'utf8', mode: 0o640 });
      fs.chmodSync(groupReadablePath, 0o640);
      showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: groupReadablePath });
      const sharedResult = await saveMarkdownFileWithDialog(
        makeEvent(),
        { sessionId: 'sess-1', defaultFileName: 'shared.md', content: '# Updated\n' },
        makeDeps(),
      );
      expect(sharedResult).toEqual({ status: 'ok' });
      expect(fs.statSync(groupReadablePath).mode & 0o777).toBe(0o640);
    },
  );
});
