import {
  inputHandoffQrContent,
  inputHandoffQrLink,
  type InputHandoffQr,
  type InputHandoffQrLink,
} from '@cindy/device-link/input-handoff';

export type ImageQrPlatform = 'mobile' | 'desktop';

export interface ImageQrResolution {
  qr: InputHandoffQr;
  text: string;
  link: InputHandoffQrLink | null;
  openLink: InputHandoffQrLink | null;
  copyKind: 'link' | 'text';
}

export function resolveImageQrCode(
  rawText: string | null | undefined,
  platform: ImageQrPlatform,
): ImageQrResolution | null {
  if (typeof rawText !== 'string') return null;
  const qr = inputHandoffQrContent(rawText);
  if (!qr) return null;
  const link = inputHandoffQrLink(qr);
  const openLink = link && (platform === 'mobile' || link.web) ? link : null;
  return {
    qr,
    text: qr.text,
    link,
    openLink,
    copyKind: link ? 'link' : 'text',
  };
}

export function selectFirstValidImageQrCode(
  candidates: readonly (string | null | undefined)[],
  platform: ImageQrPlatform,
): ImageQrResolution | null {
  for (const candidate of candidates) {
    const resolved = resolveImageQrCode(candidate, platform);
    if (resolved) return resolved;
  }
  return null;
}
