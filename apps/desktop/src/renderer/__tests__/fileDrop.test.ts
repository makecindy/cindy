import { describe, expect, it } from 'vitest';
import {
  classifyUnclassifiedDroppedItems,
  getDroppedFileItems,
  splitPastedAttachments,
} from '@/lib/fileDrop';

function transfer(
  items: Array<{
    kind: 'file';
    file: File;
    directory?: boolean;
  }>,
  files: File[] = items.map((item) => item.file),
): DataTransfer {
  return {
    items: items.map((item) => ({
      kind: item.kind,
      getAsFile: () => item.file,
      webkitGetAsEntry: () => ({ isDirectory: item.directory === true }),
    })),
    files,
  } as unknown as DataTransfer;
}

describe('getDroppedFileItems', () => {
  it('keeps the original File objects so native paths survive Windows drops', () => {
    const file = { name: 'report.txt' } as File;

    expect(getDroppedFileItems(transfer([{ kind: 'file', file }]))).toEqual({
      files: [file],
      directories: [],
      unclassified: [],
    });
  });

  it('separates directories without rebuilding the remaining files', () => {
    const file = { name: 'report.txt' } as File;
    const directory = { name: 'project' } as File;

    expect(
      getDroppedFileItems(
        transfer([
          { kind: 'file', file: directory, directory: true },
          { kind: 'file', file },
        ]),
      ),
    ).toEqual({
      files: [file],
      directories: [directory],
      unclassified: [],
    });
  });

  it('preserves item-less Windows drops for native path classification', () => {
    const file = { name: 'report.txt' } as File;

    expect(getDroppedFileItems(transfer([], [file]))).toEqual({
      files: [],
      directories: [],
      unclassified: [file],
    });
  });

  it('classifies item-less directories without replacing the original File objects', async () => {
    const file = { name: 'report.txt' } as File;
    const directory = { name: 'project' } as File;

    await expect(
      classifyUnclassifiedDroppedItems([file, directory], {
        getFilePath: (item) => `C:\\drop\\${item.name}`,
        classifyPath: async (path) => ({
          kind: path.endsWith('\\project') ? 'directory' : 'other',
        }),
      }),
    ).resolves.toEqual({
      files: [file],
      directories: [directory],
    });
  });

  it('keeps item-less files attachable when native path classification fails', async () => {
    const file = { name: 'report.txt' } as File;

    await expect(
      classifyUnclassifiedDroppedItems([file], {
        getFilePath: () => 'C:\\drop\\report.txt',
        classifyPath: async () => {
          throw new Error('stat failed');
        },
      }),
    ).resolves.toEqual({
      files: [file],
      directories: [],
    });
  });
});

describe('splitPastedAttachments', () => {
  const pathOf = (file: File) => (file as File & { path?: string }).path ?? '';

  function clipboard(
    items: Array<{ kind: 'file' | 'string'; type: string; file?: File; directory?: boolean }>,
  ): DataTransfer {
    return {
      items: items.map((item) => ({
        kind: item.kind,
        type: item.type,
        getAsFile: () => item.file ?? null,
        webkitGetAsEntry: () => ({ isDirectory: item.directory === true }),
      })),
    } as unknown as DataTransfer;
  }

  it('routes files with a disk path to files and pathless images to images', () => {
    const diskFile = Object.assign({ name: 'a.txt' } as File, { path: 'C:\\tmp\\a.txt' });
    const pastedImage = { name: 'image.png' } as File;

    expect(
      splitPastedAttachments(
        clipboard([
          { kind: 'file', type: 'text/plain', file: diskFile },
          { kind: 'file', type: 'image/png', file: pastedImage },
        ]),
        pathOf,
      ),
    ).toEqual({ files: [diskFile], images: [pastedImage], folders: [] });
  });

  it('drops pathless non-image payloads and keeps folders with their path', () => {
    const folder = Object.assign({ name: 'dir' } as File, { path: 'C:\\tmp\\dir' });
    const orphan = { name: 'blob' } as File;

    expect(
      splitPastedAttachments(
        clipboard([
          { kind: 'file', type: 'application/octet-stream', file: orphan },
          { kind: 'file', type: 'application/octet-stream', file: folder, directory: true },
          { kind: 'string', type: 'text/plain' },
        ]),
        pathOf,
      ),
    ).toEqual({ files: [], images: [], folders: [{ file: folder, path: 'C:\\tmp\\dir' }] });
  });

  it('treats a throwing path resolver as a pathless payload', () => {
    const image = { name: 'image.png' } as File;

    expect(
      splitPastedAttachments(clipboard([{ kind: 'file', type: 'image/png', file: image }]), () => {
        throw new Error('no native path');
      }),
    ).toEqual({ files: [], images: [image], folders: [] });
  });
});
