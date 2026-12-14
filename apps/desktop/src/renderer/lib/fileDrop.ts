export interface PastedAttachmentItems {
  files: File[];
  images: File[];
  folders: Array<{ file: File; path: string }>;
}

export interface DroppedFileItems {
  files: File[];
  directories: File[];
  unclassified: File[];
}

interface DroppedPathClassifier {
  getFilePath: (file: File) => string;
  classifyPath: (path: string) => Promise<{ kind: 'share' | 'directory' | 'other' }>;
}

export function getDroppedFileItems(dataTransfer: DataTransfer): DroppedFileItems {
  const files: File[] = [];
  const directories: File[] = [];
  const unclassified: File[] = [];

  let fileIndex = 0;
  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = dataTransfer.files[fileIndex] ?? item.getAsFile();
    fileIndex += 1;
    if (!file) continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) directories.push(file);
    else files.push(file);
  }

  if (files.length === 0 && directories.length === 0) {
    unclassified.push(...Array.from(dataTransfer.files ?? []));
  }

  return { files, directories, unclassified };
}

export function splitPastedAttachments(
  dataTransfer: DataTransfer | null | undefined,
  getFilePath: (file: File) => string,
): PastedAttachmentItems {
  const files: File[] = [];
  const images: File[] = [];
  const folders: Array<{ file: File; path: string }> = [];

  for (const item of Array.from(dataTransfer?.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (!file) continue;
    let path = '';
    try {
      path = getFilePath(file);
    } catch {
      path = '';
    }
    if (item.webkitGetAsEntry?.()?.isDirectory) {
      if (path) folders.push({ file, path });
      continue;
    }
    if (path) files.push(file);
    else if (item.type.startsWith('image/')) images.push(file);
  }

  return { files, images, folders };
}

export async function classifyUnclassifiedDroppedItems(
  unclassified: readonly File[],
  classifier: DroppedPathClassifier,
): Promise<Pick<DroppedFileItems, 'files' | 'directories'>> {
  const files: File[] = [];
  const directories: File[] = [];

  const kinds = await Promise.all(
    unclassified.map(async (file) => {
      let path = '';
      try {
        path = classifier.getFilePath(file);
      } catch {
        return 'file' as const;
      }
      if (!path) return 'file' as const;
      try {
        const result = await classifier.classifyPath(path);
        return result.kind === 'directory' ? ('directory' as const) : ('file' as const);
      } catch {
        return 'file' as const;
      }
    }),
  );

  unclassified.forEach((file, index) => {
    if (kinds[index] === 'directory') directories.push(file);
    else files.push(file);
  });

  return { files, directories };
}
