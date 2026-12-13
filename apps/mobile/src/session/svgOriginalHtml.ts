import { svgDataUrl } from '@cindy/maker-shared/svg-to-rich-vector';

export type SvgOriginalBackdrop = 'light' | 'dark' | 'checker';
export type SvgOriginalSize = 'fit' | 'actual';

export function svgOriginalHtml({
  source,
  backdrop,
  size,
  width,
  height,
  colors,
}: {
  source: string;
  backdrop: SvgOriginalBackdrop;
  size: SvgOriginalSize;
  width?: number;
  height?: number;
  colors: { light: string; dark: string; checker: string };
}): string {
  const src = svgDataUrl(source).replace(/"/g, '%22');
  const background =
    backdrop === 'checker'
      ? `background-color:${colors.light};background-image:linear-gradient(45deg,${colors.checker} 25%,transparent 25%,transparent 75%,${colors.checker} 75%),linear-gradient(45deg,${colors.checker} 25%,transparent 25%,transparent 75%,${colors.checker} 75%);background-size:16px 16px;background-position:0 0,8px 8px`
      : `background:${backdrop === 'dark' ? colors.dark : colors.light}`;
  const fit = 'width:100vw;height:100vh;object-fit:contain';
  const actual =
    width && height ? `width:${width}px;height:${height}px;flex:none` : 'flex:none';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,minimum-scale=0.5,maximum-scale=8,user-scalable=yes"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>html,body{margin:0;min-height:100%;${background}}body{display:flex;align-items:center;justify-content:center;min-width:100vw;min-height:100vh}img{display:block;${size === 'fit' ? fit : actual}}</style></head><body><img alt="" src="${src}"></body></html>`;
}
