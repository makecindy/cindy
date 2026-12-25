import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  canRevealChatFileInFolder,
  isAttachmentUnsupportedOnPlatform,
  isDowngradedBinCacheAttachment,
  isManagedAttachmentCachePath,
  isSafetyDowngradedAttachment,
  saveChatAttachmentWithToasts,
  type ChatAttachmentSaveDeps,
} from '../lib/chatAttachmentSave';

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

  it('allows revealing local real files including .dmg while blocking remote and cache copies', () => {
    expect(
      canRevealChatFileInFolder(
        { kind: 'local' },
        { name: '启动台+.dmg', path: '/Users/a/Downloads/启动台+.dmg' },
      ),
    ).toBe(true);
    expect(
      canRevealChatFileInFolder(
        { kind: 'local' },
        { name: 'setup.exe', path: 'C:\\Users\\a\\Downloads\\setup.exe' },
      ),
    ).toBe(true);
    expect(
      canRevealChatFileInFolder(
        { kind: 'local' },
        { name: '启动台+.dmg', path: '/cache/random.bin' },
      ),
    ).toBe(false);
    expect(
      canRevealChatFileInFolder(
        { kind: 'local' },
        {
          name: '启动台+.dmg',
          path: '/Users/a/Library/Application Support/Cindy/chat-attachment-cache/owner/abc.dmg',
        },
      ),
    ).toBe(false);
    expect(
      canRevealChatFileInFolder(
        { kind: 'local' },
        {
          name: '启动台+.dmg',
          path: 'C:\\Users\\a\\AppData\\Roaming\\Cindy\\Remote-File-Cache\\hash-启动台+.dmg',
        },
      ),
    ).toBe(false);
    expect(
      canRevealChatFileInFolder(
        { kind: 'local' },
        {
          name: '启动台+.dmg',
          path: 'C:\\Users\\a\\AppData\\Roaming\\Cindy\\remote-file-cache-old\\启动台+.dmg',
        },
      ),
    ).toBe(true);
    expect(
      canRevealChatFileInFolder(
        { kind: 'device', deviceId: 'device-1' },
        { name: '启动台+.dmg', path: '/remote/workdir/启动台+.dmg' },
      ),
    ).toBe(false);
    expect(
      canRevealChatFileInFolder(
        { kind: 'ssh', remoteHostId: 'host-1' },
        { name: 'report.pdf', path: '/remote/workdir/report.pdf' },
      ),
    ).toBe(false);
    expect(
      isDowngradedBinCacheAttachment({ name: '启动台+.dmg', path: '/cache/random.bin' }),
    ).toBe(true);
    expect(
      isManagedAttachmentCachePath('/Users/a/Library/Application Support/Cindy/remote-file-cache/a.dmg'),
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
});
