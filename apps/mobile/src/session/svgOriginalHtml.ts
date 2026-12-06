import { svgDataUrl } from '@cindy/maker-shared/svg-to-rich-vector';

export type SvgOriginalBackdrop = 'light' | 'dark' | 'checker';
export type SvgOriginalSize = 'fit' | 'actual';

/**
 * 查看原图页:整页只有一张 `<img src="data:image/svg+xml,…">`。WebView 关掉脚本,CSP 只放行
 * data: 图片和本页内联样式——SVG 作为图片解码,不执行脚本、不取外部资源;模型的原文
 * 不会成为页面的一部分。缩放交给 WebView 原生捏合。
 */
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
  /** 原图固有尺寸(width/height 或 viewBox);未知时按图片自身尺寸。 */
  width?: number;
  height?: number;
  /** 背景色取主题 token:浅色 / 深色固定取两套主题的底色,与当前外观无关。 */
  colors: { light: string; dark: string; checker: string };
}): string {
  // encodeURIComponent 不转义单引号;属性值用双引号,数据地址里不会出现双引号。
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
