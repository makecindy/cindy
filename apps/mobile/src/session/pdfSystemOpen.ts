import { remoteFilePreviewKind } from '@cindy/maker-shared/file-preview';

export function pdfPreviewsInline(platformOs: string): boolean {
  return (
    platformOs === "android" || platformOs === "ios" || platformOs === "web"
  );
}

export function lacksInlinePreview(pathOrName: string, platformOs: string): boolean {
  return (
    !pdfPreviewsInline(platformOs) && remoteFilePreviewKind(pathOrName) === 'pdf'
  );
}
