export interface ImageQrLink {
  url: string;
  site: string;
  web: boolean;
}

export interface ImageQrResult {
  owner: string;
  text: string;
  openLink: ImageQrLink | null;
  copyKind: string;
}

export function cachedImageQr(source: string, owner: string): ImageQrResult | null | undefined;
export function resolveImageQr(source: string, owner: string, values: string[]): ImageQrResult | null;
export function imageQrOpenLabel(locale: string, qr: ImageQrResult): string;
export function imageQrCopyLabel(locale: string, qr: ImageQrResult): string;
