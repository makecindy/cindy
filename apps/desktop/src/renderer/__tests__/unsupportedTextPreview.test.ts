import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => ({
  openCindyPackageFile: vi.fn(async () => true),
}));

vi.mock('@/cindy-brain/importCindyFile', () => ({
  openCindyPackageFile: mocks.openCindyPackageFile,
}));

import { isTextPreviewSupported } from '../lib/textPreview';
import { shouldOpenTextLightbox, shouldOpenTextLightboxForOrigin } from '../lib/filePreview';

afterEach(() => {
  mocks.openCindyPackageFile.mockClear();
  vi.unstubAllGlobals();
});

const source = (relative: string) =>
  readFileSync(resolve(__dirname, '..', ...relative.split('/')), 'utf8');

describe('unsupported text preview guard', () => {
  it('allows text-like files and rejects non-text formats', () => {
    expect(isTextPreviewSupported('Contract.sol')).toBe(true);
    expect(isTextPreviewSupported('src/App.tsx')).toBe(true);
    expect(isTextPreviewSupported('debug.log')).toBe(true);
    expect(isTextPreviewSupported('data.csv')).toBe(true);
    expect(isTextPreviewSupported('Dockerfile')).toBe(true);
    expect(isTextPreviewSupported('LICENSE')).toBe(true);
    expect(isTextPreviewSupported('.gitignore')).toBe(true);

    expect(isTextPreviewSupported('spec.pdf')).toBe(false);
    expect(isTextPreviewSupported('photo.png')).toBe(false);
    expect(isTextPreviewSupported('archive.zip')).toBe(false);
  });

  it('routes non-text files through the in-app viewer without opening the system app', async () => {
    const openPath = vi.fn();
    vi.stubGlobal('window', { electronAPI: { openPath } });
    for (const filePath of ['spec.pdf', 'photo.png', 'archive.zip', '/repo/.cindy']) {
      expect(await shouldOpenTextLightbox(filePath)).toBe(true);
      expect(await shouldOpenTextLightboxForOrigin({ origin: { kind: 'local' }, workingDir: '/task' }, filePath)).toBe(true);
    }
    expect(await shouldOpenTextLightbox('')).toBe(false);
    expect(openPath).not.toHaveBeenCalled();
    expect(mocks.openCindyPackageFile).not.toHaveBeenCalled();
  });

  it('installs .cindy package files directly instead of opening the preview lightbox', async () => {
    const remoteCtx = { origin: { kind: 'device', deviceId: 'mac-studio' } as const, workingDir: '/repo' };
    expect(await shouldOpenTextLightbox('/repo/eval-lab-1.0.0.cindy')).toBe(false);
    expect(mocks.openCindyPackageFile).toHaveBeenCalledWith('/repo/eval-lab-1.0.0.cindy');

    expect(await shouldOpenTextLightboxForOrigin(remoteCtx, '/repo/eval-lab-1.0.0.cindy')).toBe(false);
    expect(mocks.openCindyPackageFile).toHaveBeenCalledWith('/repo/eval-lab-1.0.0.cindy', remoteCtx);
  });

  it('guards all TextLightbox entry points that can receive file chips', () => {
    const files = [
      'components/chat/UserMessage.tsx',
      'components/chat/UserAttachmentChip.tsx',
      'components/chat/MarkdownRenderer.tsx',
      'components/chat/ToolCallCard.tsx',
      'components/chat/AgentActionRow.tsx',
      'components/new-chat/ComposerAttachments.tsx',
    ];

    for (const file of files) {
      const src = source(file);
      expect(src).toContain('shouldOpenTextLightbox');
    }
  });
});
