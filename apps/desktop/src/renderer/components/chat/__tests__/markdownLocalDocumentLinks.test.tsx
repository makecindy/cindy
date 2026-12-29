// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { i18n } from '@/i18n';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { toast } from '@/lib/toast';
import {
  _clearResolveCache,
  resolveWorkspacePathBatchCached,
  resolveWorkspacePathCached,
} from '../../../../main/pathResolver';
import { MarkdownRenderer } from '../MarkdownRenderer';

vi.mock('../lazyPreviewLightboxes', () => ({
  TextLightbox: ({ filePath }: { filePath: string }) => <output>{filePath}</output>,
}));

let workingDir: string;

beforeEach(() => {
  workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-doc-links-'));
});

function renderLink(href: string, files: readonly string[], streaming = false) {
  for (const file of files) {
    const dest = path.join(workingDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, '# 中文标题');
  }
  const resolvePath = vi.fn(({ href, workingDir, refresh }: { href: string; workingDir: string; refresh?: boolean }) =>
    resolveWorkspacePathCached(href, workingDir, { refresh }));
  const resolvePathBatch = ({ hrefs, workingDir }: { hrefs: string[]; workingDir: string }) =>
    resolveWorkspacePathBatchCached(hrefs, workingDir);
  vi.stubGlobal('electronAPI', { resolvePath, resolvePathBatch });
  vi.spyOn(toast, 'error').mockImplementation(() => 'error');
  render(
    <MemoryRouter>
      <Tooltip.Provider>
        <MarkdownRenderer content={`[guide.md](${href})`} workingDir={workingDir} isStreaming={streaming} />
      </Tooltip.Provider>
    </MemoryRouter>,
  );
  return resolvePath;
}

afterEach(() => {
  cleanup();
  _clearSmartResolveCache();
  _clearResolveCache();
  fs.rmSync(workingDir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('local Markdown document links', () => {
  it.each([
    ['docs/guide.md#中文标题', 'docs/guide.md'],
    ['guide.md#overview', 'docs/guide.md'],
    ['guide.md#%E6%A0%87%E9%A2%98', 'docs/guide.md'],
    ['docs/guide.md#draft', 'docs/guide.md#draft'],
    ['docs/guide.md%23draft', 'docs/guide.md#draft'],
  ])('opens the prechecked file for %s', async (href, expected) => {
    const resolvePath = renderLink(href, ['docs/guide.md', 'docs/guide.md#draft']);
    fireEvent.click(await screen.findByRole('button', { name: 'guide.md' }));
    expect(await screen.findByText(path.join(workingDir, expected))).toBeTruthy();
    expect(resolvePath).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('refreshes a missing document when clicked again before precheck', async () => {
    const resolvePath = renderLink('guide.md#标题', [], true);
    const link = screen.getByRole('link', { name: 'guide.md' });
    fireEvent.click(link);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t('chat.markdownRenderer.fileUnavailable')));
    fs.writeFileSync(path.join(workingDir, 'guide.md'), '# 标题');
    fireEvent.click(link);
    expect(await screen.findByText(path.join(workingDir, 'guide.md'))).toBeTruthy();
    expect(resolvePath).toHaveBeenLastCalledWith({ href: 'guide.md', workingDir, refresh: true });
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it.each([
    { files: ['a/guide.md', 'b/guide.md'] },
    { files: ['a/guide.md#intro', 'b/guide.md#intro', 'guide.md'] },
  ])('does not guess between ambiguous paths in $files', async ({ files }) => {
    renderLink('guide.md#intro', files, true);
    fireEvent.click(screen.getByRole('link', { name: 'guide.md' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      i18n.t('chat.markdownRenderer.duplicateFiles', { count: 2 }),
    ));
    expect(screen.queryByRole('status')).toBeNull();
  });
});
