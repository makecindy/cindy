import type { SessionFileOrigin } from './sessionFileOrigin';

export async function shouldOpenTextLightbox(filePath: string): Promise<boolean> {
  return filePath.length > 0;
}

export async function shouldOpenTextLightboxForOrigin(
  _ctx: { origin: SessionFileOrigin; workingDir: string },
  filePath: string,
): Promise<boolean> {
  return shouldOpenTextLightbox(filePath);
}
