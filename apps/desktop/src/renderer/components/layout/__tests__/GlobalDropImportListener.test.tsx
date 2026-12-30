// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { importCindyFile } from '@/cindy-brain/importCindyFile';
import { openNewTaskInProject } from '@/features/cc-agent/lib/newTaskEntry';
import { GlobalDropImportListener } from '../GlobalDropImportListener';

vi.mock('@/cindy-brain/importCindyFile', () => ({ importCindyFile: vi.fn() }));
vi.mock('@/features/cc-agent/lib/newTaskEntry', () => ({ openNewTaskInProject: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function dropPath(path: string, kind: 'directory' | 'other') {
  const classifyPath = vi.fn().mockResolvedValue({ kind });
  vi.stubGlobal('electronAPI', {
    getFilePath: () => path,
    localDb: { sessionShare: { classifyPath } },
    ghosts: { onInstallRequested: () => () => {}, peekPendingInstall: async () => null },
  });
  render(<MemoryRouter><GlobalDropImportListener onOpenShareImport={vi.fn()} /></MemoryRouter>);
  const file = new File([], path.split('/').pop()!);
  await act(async () => {
    fireEvent.drop(document.body, { dataTransfer: { types: ['Files'], files: [file] } });
  });
  return classifyPath;
}

it('opens a dropped .cindy directory as a project', async () => {
  const path = '/work/.cindy';
  const classifyPath = await dropPath(path, 'directory');
  expect(importCindyFile).not.toHaveBeenCalled();
  expect(classifyPath).toHaveBeenCalledExactlyOnceWith({ path });
  expect(openNewTaskInProject).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { deviceId: null, workingDir: path });
});

it('leaves a cached .cindy dotfile out of package installation', async () => {
  const path = '/cache/0123456789abcdef0123-v2-0123456789abcdef0123-.cindy';
  await dropPath(path, 'other');
  expect(importCindyFile).not.toHaveBeenCalled();
  expect(openNewTaskInProject).not.toHaveBeenCalled();
});

it('imports a mixed-case package once without opening a project', async () => {
  const path = '/work/Theme.CiNdY';
  const classifyPath = await dropPath(path, 'other');
  expect(importCindyFile).toHaveBeenCalledExactlyOnceWith(path, expect.any(Object));
  expect(classifyPath).not.toHaveBeenCalled();
  expect(openNewTaskInProject).not.toHaveBeenCalled();
});
