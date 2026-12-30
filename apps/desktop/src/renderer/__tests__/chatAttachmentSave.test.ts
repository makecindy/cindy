import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  isChatFileRevealCandidate,
  isAttachmentUnsupportedOnPlatform,
  isDowngradedBinCacheAttachment,
  isSafetyDowngradedAttachment,
  saveChatAttachmentWithToasts,
  type ChatAttachmentSaveDeps,
} from '../lib/chatAttachmentSave';
import { toLocalFileUrl } from '../lib/localPathResolver';

function makeDeps(overrides: Partial<ChatAttachmentSaveDeps> = {}): ChatAttachmentSaveDeps {
  return {
    platform: 'win32',
    stageDangerous: vi.fn(async () => ({
      success: true as const,
      path: 'C:\\cache\\staged-setup.exe.bin',
    })),
    fetchRemoteFile: vi.fn(async () => 'C:\\cache\\remote.bin'),
    saveAs: vi.fn(async () => ({
      status: 'saved' as const,
      savedPath: 'C:\\Downloads\\setup.exe',
    })),
    saveLocalFile: vi.fn(async () => ({
      canceled: false,
      savedPath: 'C:\\Downloads\\report.html',
    })),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    ...overrides,
  };
}

describe('safe attachment routing', () => {
  it('treats dangerous names and historical mismatched .bin materializations as download-only', () => {
    expect(isSafetyDowngradedAttachment({ name: 'setup.exe', path: 'C:\\Downloads\\setup.exe' })).toBe(
      true,
    );
    expect(isSafetyDowngradedAttachment({ name: 'attachment', path: 'C:\\Downloads\\setup.exe' })).toBe(
      true,
    );
    expect(isSafetyDowngradedAttachment({ name: 'setup.exe', path: 'C:\\cache\\random.bin' })).toBe(
      true,
    );
    expect(isSafetyDowngradedAttachment({ name: 'archive.zip', path: '/cache/random.BIN' })).toBe(
      true,
    );
    expect(isSafetyDowngradedAttachment({ name: 'raw.bin', path: '/cache/random.bin' })).toBe(
      false,
    );
    expect(isSafetyDowngradedAttachment({ name: 'report.pdf', path: '/cache/report.pdf' })).toBe(
      false,
    );
  });

  it('considers local originals including .dmg for reveal but rejects remote and downgraded copies', () => {
    expect(
      isChatFileRevealCandidate(
        { kind: 'local' },
        { name: '启动台+.dmg', path: '/Users/a/Downloads/启动台+.dmg' },
      ),
    ).toBe(true);
    expect(
      isChatFileRevealCandidate(
        { kind: 'local' },
        { name: 'setup.exe', path: 'C:\\Users\\a\\Downloads\\setup.exe' },
      ),
    ).toBe(true);
    expect(
      isChatFileRevealCandidate(
        { kind: 'local' },
        { name: '启动台+.dmg', path: '/cache/random.bin' },
      ),
    ).toBe(false);
    expect(
      isChatFileRevealCandidate({ kind: 'local' }, { name: 'archive.zip', path: '' }),
    ).toBe(false);
    expect(
      isChatFileRevealCandidate({ kind: 'local' }, { name: 'archive.zip', path: '/work/remote-file-cache/archive.zip' }),
    ).toBe(true);
    expect(
      isChatFileRevealCandidate(
        { kind: 'device', deviceId: 'device-1' },
        { name: '启动台+.dmg', path: '/remote/workdir/启动台+.dmg' },
      ),
    ).toBe(false);
    expect(
      isChatFileRevealCandidate(
        { kind: 'ssh', remoteHostId: 'host-1' },
        { name: 'report.pdf', path: '/remote/workdir/report.pdf' },
      ),
    ).toBe(false);
    expect(
      isDowngradedBinCacheAttachment({ name: '启动台+.dmg', path: '/cache/random.bin' }),
    ).toBe(true);
  });

  it('detects known macOS/Windows/Linux incompatibilities deterministically', () => {
    expect(isAttachmentUnsupportedOnPlatform('setup.exe', 'darwin')).toBe(true);
    expect(isAttachmentUnsupportedOnPlatform('setup.exe', 'win32')).toBe(false);
    expect(isAttachmentUnsupportedOnPlatform('installer.dmg', 'win32')).toBe(true);
    expect(isAttachmentUnsupportedOnPlatform('installer.dmg', 'darwin')).toBe(false);
    expect(isAttachmentUnsupportedOnPlatform('installer.pkg', 'linux')).toBe(true);
    expect(isAttachmentUnsupportedOnPlatform('tool.jar', 'darwin')).toBe(false);
  });

  it('gives the downgraded attachment chip a save-as-only context menu', () => {
    const source = readFileSync(
      resolve(__dirname, '..', 'components', 'chat', 'UserAttachmentChip.tsx'),
      'utf8',
    );
    expect(source).toMatch(
      /onContextMenu=\{\(e\) => \{\s*if \(downloadOnly\) \{[^}]+setSaveMenuPos\(linkMenuPosition\(e\)\);\s*return;\s*\}\s*ctxMenu\.onContextMenu\(e\);/,
    );
    expect(source).toContain("t('chat.media.saveAs')");
  });
});

describe('saveChatAttachmentWithToasts', () => {
  it('saves a local cache file under the original name and reports success', async () => {
    const deps = makeDeps();
    const result = await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: 'C:\\work' },
      { name: 'setup.exe', path: 'C:\\cache\\random.bin' },
      deps,
    );
    expect(deps.fetchRemoteFile).not.toHaveBeenCalled();
    expect(deps.stageDangerous).not.toHaveBeenCalled();
    expect(deps.saveAs).toHaveBeenCalledWith({
      sourcePath: 'C:\\cache\\random.bin',
      suggestedName: 'setup.exe',
    });
    expect(deps.success).toHaveBeenCalledOnce();
    expect(deps.warning).not.toHaveBeenCalled();
    expect(result).toBe('saved');
  });

  it('stages a legacy local executable path before Save As', async () => {
    const deps = makeDeps();
    const result = await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: 'C:\\work' },
      { name: 'setup.exe', path: 'C:\\Downloads\\setup.exe' },
      deps,
    );
    expect(deps.stageDangerous).toHaveBeenCalledWith({
      sourcePath: 'C:\\Downloads\\setup.exe',
      suggestedName: 'setup.exe',
    });
    expect(deps.saveAs).toHaveBeenCalledWith({
      sourcePath: 'C:\\cache\\staged-setup.exe.bin',
      suggestedName: 'setup.exe',
    });
    expect(result).toBe('saved');
  });

  it('stages a dangerous legacy source path even when its persisted display name is safe', async () => {
    const deps = makeDeps();
    const result = await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: 'C:\\work' },
      { name: 'attachment', path: 'C:\\Downloads\\setup.exe' },
      deps,
    );
    expect(deps.stageDangerous).toHaveBeenCalledWith({
      sourcePath: 'C:\\Downloads\\setup.exe',
      suggestedName: 'attachment',
    });
    expect(deps.saveAs).toHaveBeenCalledWith({
      sourcePath: 'C:\\cache\\staged-setup.exe.bin',
      suggestedName: 'attachment',
    });
    expect(result).toBe('saved');
  });

  it('cleans the temporary legacy staging copy after Save As completes', async () => {
    const cleanupStaged = vi.fn(async () => {});
    const deps = makeDeps({ cleanupStaged });
    await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: 'C:\\work' },
      { name: 'setup.exe', path: 'C:\\Downloads\\setup.exe' },
      deps,
    );
    expect(cleanupStaged).toHaveBeenCalledWith(['C:\\cache\\staged-setup.exe.bin']);
  });

  it('cleans the temporary legacy staging copy when Save As fails', async () => {
    const cleanupStaged = vi.fn(async () => {});
    const deps = makeDeps({
      cleanupStaged,
      saveAs: vi.fn(async () => ({ status: 'error' as const, code: 'copy_failed' as const })),
    });
    await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: 'C:\\work' },
      { name: 'setup.exe', path: 'C:\\Downloads\\setup.exe' },
      deps,
    );
    expect(cleanupStaged).toHaveBeenCalledWith(['C:\\cache\\staged-setup.exe.bin']);
  });

  it('fetches a remote copy first and warns when the type is unsupported locally', async () => {
    const deps = makeDeps({ platform: 'darwin' });
    const origin = { kind: 'device' as const, deviceId: 'device-1' };
    const result = await saveChatAttachmentWithToasts(
      { origin, workingDir: '/remote/work' },
      { name: 'setup.exe', path: '/remote/cache/random.bin' },
      deps,
    );
    expect(deps.fetchRemoteFile).toHaveBeenCalledWith(
      origin,
      '/remote/work',
      '/remote/cache/random.bin',
    );
    expect(deps.saveAs).toHaveBeenCalledWith({
      sourcePath: 'C:\\cache\\remote.bin',
      suggestedName: 'setup.exe',
    });
    expect(deps.warning).toHaveBeenCalledOnce();
    expect(deps.success).not.toHaveBeenCalled();
    expect(result).toBe('saved');
  });

  it('keeps cancellation silent and maps source/copy failures to user feedback', async () => {
    const canceled = makeDeps({ saveAs: vi.fn(async () => ({ status: 'canceled' as const })) });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'setup.exe', path: '/cache/a.bin' },
        canceled,
      ),
    ).resolves.toBe('canceled');
    expect(canceled.success).not.toHaveBeenCalled();
    expect(canceled.warning).not.toHaveBeenCalled();
    expect(canceled.error).not.toHaveBeenCalled();

    const missing = makeDeps({
      saveAs: vi.fn(async () => ({ status: 'error' as const, code: 'not_found' as const })),
    });
    await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: '/work' },
      { name: 'setup.exe', path: '/cache/a.bin' },
      missing,
    );
    expect(missing.error).toHaveBeenCalledOnce();

    const copyFailed = makeDeps({
      saveAs: vi.fn(async () => ({ status: 'error' as const, code: 'copy_failed' as const })),
    });
    await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: '/work' },
      { name: 'setup.exe', path: '/cache/a.bin' },
      copyFailed,
    );
    expect(copyFailed.error).toHaveBeenCalledOnce();
  });

  it('saves a local non-downgraded delivered file through saveLocalFile without hitting cache-only saveAs', async () => {
    const filePath = '/work/reports/summary-2026.html';
    const deps = makeDeps();
    const result = await saveChatAttachmentWithToasts(
      { origin: { kind: 'local' }, workingDir: '/work' },
      { name: 'summary-2026.html', path: filePath },
      deps,
    );
    expect(deps.saveLocalFile).toHaveBeenCalledWith({
      url: toLocalFileUrl(filePath),
      exactPath: true,
    });
    expect(deps.saveAs).not.toHaveBeenCalled();
    expect(deps.stageDangerous).not.toHaveBeenCalled();
    expect(deps.fetchRemoteFile).not.toHaveBeenCalled();
    expect(deps.success).toHaveBeenCalledWith(
      i18n.t('chat.userMessage.attachmentSaved', { name: 'summary-2026.html' }),
    );
    expect(deps.error).not.toHaveBeenCalled();
    expect(result).toBe('saved');
  });

  it('keeps local non-downgraded save cancellation silent and maps IPC errors to attachment toasts', async () => {
    const canceled = makeDeps({
      saveLocalFile: vi.fn(async () => ({ canceled: true })),
    });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'report.html', path: '/work/report.html' },
        canceled,
      ),
    ).resolves.toBe('canceled');
    expect(canceled.success).not.toHaveBeenCalled();
    expect(canceled.error).not.toHaveBeenCalled();

    const missing = makeDeps({
      saveLocalFile: vi.fn(async () => {
        throw new Error("Error invoking remote method 'media:save-as': Error: [NOT_FOUND] 文件不存在");
      }),
    });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'report.html', path: '/work/report.html' },
        missing,
      ),
    ).resolves.toBe('failed');
    expect(missing.error).toHaveBeenCalledWith(i18n.t('chat.userMessage.attachmentSourceMissing'));

    const forbidden = makeDeps({
      saveLocalFile: vi.fn(async () => {
        throw new Error("Error invoking remote method 'media:save-as': Error: [PERMISSION_DENIED] 不允许访问该路径");
      }),
    });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'report.html', path: '/work/report.html' },
        forbidden,
      ),
    ).resolves.toBe('failed');
    expect(forbidden.error).toHaveBeenCalledWith(i18n.t('chat.userMessage.attachmentSaveForbidden'));

    const invalid = makeDeps({
      saveLocalFile: vi.fn(async () => {
        throw new Error("Error invoking remote method 'media:save-as': Error: [INVALID_PARAMS] unsupported media source");
      }),
    });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'report.html', path: 'relative/report.html' },
        invalid,
      ),
    ).resolves.toBe('failed');
    expect(invalid.error).toHaveBeenCalledWith(i18n.t('chat.userMessage.attachmentSaveForbidden'));

    const failed = makeDeps({
      saveLocalFile: vi.fn(async () => {
        throw new Error("Error invoking remote method 'media:save-as': Error: [INTERNAL] EACCES");
      }),
    });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'report.html', path: '/work/report.html' },
        failed,
      ),
    ).resolves.toBe('failed');
    expect(failed.error).toHaveBeenCalledWith(i18n.t('chat.userMessage.attachmentSaveFailed'));
  });

  it('keeps downgraded .bin cache attachments and remote safe files on saveAs', async () => {
    const binCache = makeDeps();
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'local' }, workingDir: '/work' },
        { name: 'archive.zip', path: '/cache/random.bin' },
        binCache,
      ),
    ).resolves.toBe('saved');
    expect(binCache.saveAs).toHaveBeenCalledWith({
      sourcePath: '/cache/random.bin',
      suggestedName: 'archive.zip',
    });
    expect(binCache.saveLocalFile).not.toHaveBeenCalled();

    const remoteSafe = makeDeps({
      fetchRemoteFile: vi.fn(async () => '/cache/remote/report.html'),
    });
    await expect(
      saveChatAttachmentWithToasts(
        { origin: { kind: 'device', deviceId: 'studio' }, workingDir: '/remote' },
        { name: 'report.html', path: '/remote/report.html' },
        remoteSafe,
      ),
    ).resolves.toBe('saved');
    expect(remoteSafe.saveAs).toHaveBeenCalledWith({
      sourcePath: '/cache/remote/report.html',
      suggestedName: 'report.html',
    });
    expect(remoteSafe.saveLocalFile).not.toHaveBeenCalled();
  });
});
