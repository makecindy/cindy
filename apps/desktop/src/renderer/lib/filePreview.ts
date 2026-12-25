import { openCindyPackageFile } from '@/cindy-brain/importCindyFile';
import { isCindyPackageFilePath } from '../../shared/cindyFile';
import type { SessionFileOrigin } from './sessionFileOrigin';

export async function shouldOpenTextLightbox(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  if (isCindyPackageFilePath(filePath)) {
    await openCindyPackageFile(filePath);
    return false;
  }
  return true;
}

export async function shouldOpenTextLightboxForOrigin(
  ctx: { origin: SessionFileOrigin; workingDir: string },
  filePath: string,
): Promise<boolean> {
  if (!filePath) return false;
  if (isCindyPackageFilePath(filePath)) {
    await openCindyPackageFile(filePath, ctx);
    return false;
  }
  return true;
}
