import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import postcss from 'postcss';

const animationRule = /^(?:-(?:webkit|moz|o)-)?keyframes$/i;
const staticStyle = '*{animation:none!important;-webkit-animation:none!important;-moz-animation:none!important;-o-animation:none!important}';

const animationProperty = /^(?:-(?:webkit|moz|o)-)?animation(?:-name)?$/i;

export function staticNavIconSvg(svg: string): string | undefined {
  if (!/@(?:-(?:webkit|moz|o)-)?keyframes\b/i.test(svg)) return;
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement!;
  let hasKeyframes = false;
  let hasAnimation = false;
  const inspect = (css: postcss.Root) => css.walkDecls(animationProperty, decl => {
    if (decl.value.trim().toLowerCase() !== 'none') hasAnimation = true;
  });
  for (const sheet of Array.from(root.getElementsByTagName('style'))) {
    try {
      const css = postcss.parse(sheet.textContent ?? '');
      css.walkAtRules(animationRule, rule => { hasKeyframes = true; rule.remove(); });
      inspect(css);
      sheet.textContent = css.toString();
    } catch { }
  }
  if (hasKeyframes && !hasAnimation) {
    for (const el of [root, ...Array.from(root.getElementsByTagName('*'))]) {
      const inline = el.getAttribute('style');
      if (!inline) continue;
      try { inspect(postcss.parse(inline)); } catch { }
      if (hasAnimation) break;
    }
  }
  if (!hasKeyframes || !hasAnimation) return;
  const style = doc.createElementNS(root.namespaceURI, 'style');
  style.textContent = staticStyle;
  root.appendChild(style);
  return new XMLSerializer().serializeToString(root);
}
