import path from 'node:path';

import { findCindyFileInArgv } from './cindy-brain/argv.js';
import {
  findDeepLinkInArgv,
  findOpenFolderInArgv,
  findOpenShareFileInArgv,
} from './deepLink.js';

export type DesktopLaunchAction =
  | { type: 'deep-link'; url: string }
  | { type: 'open-folder'; workingDir: string }
  | { type: 'share-file'; filePath: string }
  | { type: 'cindy-file'; filePath: string };

export function resolveDesktopLaunchAction(
  argv: readonly string[],
  workingDirectory?: string,
): DesktopLaunchAction | null {
  const url = findDeepLinkInArgv(argv);
  if (url) return { type: 'deep-link', url };

  const openFolder = findOpenFolderInArgv(argv);
  if (openFolder) return { type: 'open-folder', workingDir: openFolder };

  const openShareFile = findOpenShareFileInArgv(argv);
  if (openShareFile) return { type: 'share-file', filePath: openShareFile };

  const cindyFile = findCindyFileInArgv(argv);
  if (cindyFile) {
    const filePath =
      workingDirectory && !path.isAbsolute(cindyFile)
        ? path.resolve(workingDirectory, cindyFile)
        : cindyFile;
    return { type: 'cindy-file', filePath };
  }
  return null;
}
