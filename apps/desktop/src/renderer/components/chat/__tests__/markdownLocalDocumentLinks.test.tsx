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
  TextLightbox: ({ filePath, initialFragment }: { filePath: string; initialFragment?: string }) =>
    <output data-fragment={initialFragment}>{filePath}</output>,
}));

let workingDir: string;

beforeEach(() => {
  workingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-doc-links-'));
});

function renderLink(href: string, files: readonly string[], streaming = false, attached?: string | { name: string; path: string }[], bare = false) {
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
        <MarkdownRenderer content={bare ? href : `[guide.md](${href})`} workingDir={workingDir} isStreaming={streaming}
          localFileRefs={typeof attached === 'string' ? [{ name: path.basename(attached), path: path.join(workingDir, attached) }] : attached} />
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

  describe.each([false, true])('chapter links with streaming=%s', (streaming) => {
    it.each([
      { href: 'docs/C#/notes.md#中文标题', files: ['docs/C#/notes.md'], expected: 'docs/C#/notes.md', fragment: '中文标题' },
      { href: 'docs/C%23/notes.md#中文标题', files: ['docs/C#/notes.md'], expected: 'docs/C#/notes.md', fragment: '中文标题' },
      { href: 'guide.md#draft.md#中文标题', files: ['guide.md', 'guide.md#draft.md'], expected: 'guide.md#draft.md', fragment: '中文标题' },
      { href: 'guide.md#draft.md#中文标题', files: ['guide.md', 'a/guide.md#draft.md', 'b/guide.md#draft.md'], expected: 'guide.md', fragment: 'draft.md#中文标题' },
      { href: 'docs/guide.md#archived.md#不存在', files: ['docs/guide.md'], expected: 'docs/guide.md', fragment: 'archived.md#不存在' },
      { href: 'guide.md#中文标题', files: ['imported/guide.md', 'archive/guide.md'], attached: 'imported/guide.md', expected: 'imported/guide.md', fragment: '中文标题' },
      { href: 'docs/guide.md#中文标题', files: ['docs/guide.md'], attached: 'docs/guide.md', expected: 'docs/guide.md', fragment: '中文标题' },
      { href: 'docs/guide.md#archived.md', files: ['docs/guide.md', 'docs/guide.md#archived.md'], attached: 'docs/guide.md', expected: 'docs/guide.md#archived.md', fragment: null },
    ])('opens $expected for $href with fragment $fragment', async ({ href, files, attached, expected, fragment }) => {
      renderLink(href, files, streaming, attached);
      fireEvent.click(await screen.findByRole(streaming ? 'link' : 'button', { name: 'guide.md' }));
      const preview = await screen.findByText(path.join(workingDir, expected));
      expect(preview.getAttribute('data-fragment')).toBe(fragment);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it.each(['docs/guide.md', 'docs/guide.md#L1'])(
    'opens the workspace file before a same-name attachment for %s', async (href) => {
      renderLink(href, ['docs/guide.md'], true, [{ name: 'guide.md', path: '/uploads/guide.md' }]);
      fireEvent.click(screen.getByRole('link', { name: 'guide.md' }));
      expect(await screen.findByText(path.join(workingDir, 'docs/guide.md'))).toBeTruthy();
      expect(screen.queryByText('/uploads/guide.md')).toBeNull();
    },
  );

  it.each([
    ['docs/guide.md#中文标题', 'docs/guide.md'],
    ['docs/guide.md#draft', 'docs/guide.md#draft'],
    ['docs/guide.md%23draft', 'docs/guide.md#draft'],
  ])('opens the workspace document for %s with a same-name attachment', async (href, expected) => {
    renderLink(href, ['docs/guide.md', 'docs/guide.md#draft'], true, [
      { name: 'guide.md', path: '/uploads/guide.md' },
    ]);
    fireEvent.click(screen.getByRole('link', { name: 'guide.md' }));
    expect(await screen.findByText(path.join(workingDir, expected))).toBeTruthy();
  });

  it.each(['guide.md#api/cli', 'guide.md#api%2Fcli', 'guide.md#api%5Ccli'])(
    'opens a unique attachment for a bare filename with fragment %s', async (href) => {
      renderLink(href, [], true, [{ name: 'guide.md', path: '/uploads/guide.md' }]);
      fireEvent.click(screen.getByRole('link', { name: 'guide.md' }));
      expect(await screen.findByText('/uploads/guide.md')).toBeTruthy();
    },
  );

  it('still opens a unique attachment by bare filename', async () => {
    renderLink('guide.md', ['docs/guide.md'], true, [{ name: 'guide.md', path: '/uploads/guide.md' }]);
    fireEvent.click(screen.getByRole('button', { name: 'guide.md' }));
    expect(await screen.findByText('/uploads/guide.md')).toBeTruthy();
  });

  it('falls back to the unique attachment when a relative path is absent', async () => {
    renderLink('docs/guide.md', [], true, [{ name: 'guide.md', path: '/uploads/guide.md' }]);
    fireEvent.click(screen.getByRole('link', { name: 'guide.md' }));
    expect(await screen.findByText('/uploads/guide.md')).toBeTruthy();

  });

  it('opens a unique attachment for an auto-linked path after the workspace precheck misses', async () => {
    renderLink('docs/guide.md', [], false, [{ name: 'guide.md', path: '/uploads/guide.md' }], true);
    fireEvent.click(await screen.findByRole('link', { name: 'docs/guide.md' }));
    expect(await screen.findByText('/uploads/guide.md')).toBeTruthy();
  });

  it('prefers the workspace file for an auto-linked path with a matching attachment', async () => {
    renderLink('docs/guide.md', ['docs/guide.md'], false, [{ name: 'guide.md', path: '/uploads/guide.md' }], true);
    fireEvent.click(await screen.findByRole('link', { name: 'docs/guide.md' }));
    expect(await screen.findByText(path.join(workingDir, 'docs/guide.md'))).toBeTruthy();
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
