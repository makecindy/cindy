import type { FileContent } from '../hooks/useFileContent';
import { isDrawioPath } from './drawioExt';
import { isLightboxImagePath } from './imageExt';
import { isPdfPath } from './pdfExt';
import { isCsvPath, isXlsxPath } from './spreadsheetExt';
import { isVideoPath } from './videoExt';

export function hasReaderDisplay(relPath: string | null, content: FileContent): boolean {
  if (!relPath || (content.kind !== 'text' && content.kind !== 'cached')) return false;
  return ![isLightboxImagePath, isPdfPath, isXlsxPath, isCsvPath, isVideoPath, isDrawioPath].some((matches) =>
    matches(relPath),
  );
}
