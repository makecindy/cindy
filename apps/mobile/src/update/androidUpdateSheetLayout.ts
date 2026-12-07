export function androidUpdateSheetFrameWidth(nativeSheet: boolean, viewportWidth: number): number | '100%' {
  return nativeSheet ? viewportWidth : '100%';
}
