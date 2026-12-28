import path from 'node:path';
import { matchLaunchDeepLinkPrefix } from '../../shared/deepLinkSchemes.js';
import { restoreOpenFolderArgument } from '../openFolderArgument.js';

export function versionEntryArguments(argv: readonly string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < argv.length && result.length < 16; i++) {
    const value = argv[i].startsWith('--open-folder=')
      ? restoreOpenFolderArgument(argv[i])
      : argv[i];
    const next =
      value === '--open-folder'
        ? restoreOpenFolderArgument(argv[i + 1] ?? '')
        : (argv[i + 1] ?? '');
    if (value.length > 16_384) continue;
    if (matchLaunchDeepLinkPrefix(value)) result.push(value);
    else if (['--open-folder', '--open-share-file'].includes(value) && path.isAbsolute(next)) {
      result.push(value, next);
      i++;
    } else if (
      /^--open-(?:folder|share-file)=/.test(value) &&
      path.isAbsolute(value.slice(value.indexOf('=') + 1))
    )
      result.push(value);
    else if (path.isAbsolute(value) && /\.(cindy|cshare)$/i.test(value)) result.push(value);
  }
  return result;
}
