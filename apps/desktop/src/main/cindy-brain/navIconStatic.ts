import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import postcss from 'postcss';

const animationRule = /^(?:-(?:webkit|moz|o)-)?keyframes$/i;
const staticStyle = '*{animation:none!important;-webkit-animation:none!important;-moz-animation:none!important;-o-animation:none!important}';

const animationProperty = /^(?:-(?:webkit|moz|o)-)?animation(?:-name)?$/i;

function decodeCssIdent(value: string) {
  return value.replace(/\\([0-9a-f]{1,6})(?:[ \t\r\n\f]|$)|\\([^\r\n\f])/gi, (_, hex, character) =>
    String.fromCodePoint(hex ? parseInt(hex, 16) : character.codePointAt(0)!),
  );
}

function normalizeKeyframesAtRules(css: string) {
  return css.replace(/@((?:\\[0-9a-f]{1,6}(?:[ \t\r\n\f]|$)|\\[^\r\n\f]|[-_a-z0-9])+)/gi, (match, rawName) => {
    const decoded = decodeCssIdent(rawName);
    return /^(?:-(?:webkit|moz|o)-)?keyframes$/i.test(decoded) ? '@' + decoded : match;
  });
}

export function staticNavIconSvg(svg: string): string | undefined {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement!;
  let hasKeyframes = false;
  let hasAnimation = false;
  const inspect = (css: postcss.Root) => css.walkDecls(animationProperty, decl => {
    if (decl.value.trim().toLowerCase() !== 'none') hasAnimation = true;
  });
  for (const sheet of Array.from(root.getElementsByTagName('style'))) {
    try {
      const css = postcss.parse(normalizeKeyframesAtRules(sheet.textContent ?? ''));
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
