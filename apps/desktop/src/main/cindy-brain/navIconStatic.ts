import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import postcss from 'postcss';

const animationRule = /^(?:-(?:webkit|moz|o)-)?keyframes$/i;
const staticStyle = '*{animation:none!important;-webkit-animation:none!important;-moz-animation:none!important;-o-animation:none!important}';

export function staticNavIconSvg(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement!;
  for (const sheet of Array.from(root.getElementsByTagName('style'))) {
    try {
      const css = postcss.parse(sheet.textContent ?? '');
      css.walkAtRules(animationRule, rule => { rule.remove(); });
      sheet.textContent = css.toString();
    } catch { }
  }
  const style = doc.createElementNS(root.namespaceURI, 'style');
  style.textContent = staticStyle;
  root.appendChild(style);
  return new XMLSerializer().serializeToString(root);
}
