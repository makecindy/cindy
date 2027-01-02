export function voiceModelNeedsDownload(status: { modelState: string } | null | undefined): boolean {
  return status?.modelState === 'missing' || status?.modelState === 'failed';
}
