import { DOMParser, XMLSerializer, type Element } from '@xmldom/xmldom';
import postcss from 'postcss';

const keyframesRule = /^(?:-(?:webkit|moz|o)-)?keyframes$/i;
const keyframesText = /@(?:-(?:webkit|moz|o)-)?keyframes\b/i;
const staticStyle = '*{animation:none!important;-webkit-animation:none!important;-moz-animation:none!important;-o-animation:none!important}';
const number = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?';
const timeValue = new RegExp(`^(${number})(ms|s)$`, 'i');
const countValue = new RegExp(`^${number}$`, 'i');
const nameValue = /^[-_\p{L}][\p{L}\p{N}_-]*$/u;
const easingValue = /^(?:cubic-bezier|steps|linear)\([^()]*\)$/i;
const cssWide = /^(?:inherit|initial|unset|revert|revert-layer)$/i;
const allAnimationProperties = /^(?:-(?:webkit|moz|o)-)?(animation(?:-[\w-]+)?)$/i;
const supportedLonghands = new Set(['animation-name', 'animation-duration', 'animation-delay', 'animation-iteration-count', 'animation-timing-function', 'animation-direction', 'animation-fill-mode', 'animation-play-state', 'animation-composition', 'animation-timeline']);

function milliseconds(value: string): number | undefined {
  const match = timeValue.exec(value);
  if (!match) return;
  const result = Number(match[1]) * (match[2].toLowerCase() === 's' ? 1000 : 1);
  if (Number.isFinite(result)) return result;
}

function isCount(value: string) {
  return countValue.test(value) || value.toLowerCase() === 'infinite';
}

function limitedCount(value: string) {
  return value.toLowerCase() === 'infinite' || Number(value) > 1 ? '1' : value;
}

interface Timing {
  durationMs: number;
  delayMs: number;
}

function rewritePlayback(decl: postcss.Declaration, prop: string, timing: Timing): boolean {
  const layers = postcss.list.comma(decl.value);
  if (!layers.length || decl.raws.value?.raw.includes('/*')) return false;
  if (prop === 'animation') {
    const rewritten: string[] = [];
    for (const layer of layers) {
      const tokens = postcss.list.space(layer);
      let timeCount = 0;
      let iterationSeen = false;
      for (const [index, token] of tokens.entries()) {
        const ms = milliseconds(token);
        if (ms !== undefined) {
          if (timeCount === 0 && ms >= 0) timing.durationMs = Math.max(timing.durationMs, ms);
          else if (timeCount === 1) timing.delayMs = Math.max(timing.delayMs, ms);
          else return false;
          timeCount++;
        } else if (isCount(token)) {
          if (iterationSeen || Number(token) < 0) return false;
          iterationSeen = true;
          tokens[index] = limitedCount(token);
        } else if ((!nameValue.test(token) && !easingValue.test(token)) || cssWide.test(token)) {
          return false;
        }
      }
      rewritten.push(tokens.join(' '));
    }
    decl.value = rewritten.join(', ');
  } else if (prop === 'animation-iteration-count') {
    if (!layers.every(value => isCount(value) && !(Number(value) < 0))) return false;
    decl.value = layers.map(limitedCount).join(', ');
  } else if (prop === 'animation-duration' || prop === 'animation-delay') {
    const times = layers.map(milliseconds);
    if (times.some(ms => ms === undefined || (prop === 'animation-duration' && ms < 0))) return false;
    const field = prop === 'animation-duration' ? 'durationMs' : 'delayMs';
    for (const ms of times) timing[field] = Math.max(timing[field], ms ?? 0);
  } else if (prop === 'animation-timeline') {
    return layers.every(value => /^(?:auto|none)$/i.test(value));
  } else if (prop === 'animation-name') {
    return layers.every(value => nameValue.test(value) && !cssWide.test(value));
  }
  return true;
}

function parseCss(text: string): postcss.Root | undefined {
  try { return postcss.parse(text); } catch { return undefined; }
}

export function navIconMotion(svg: string): { staticSvg: string; playback?: { svg: string; durationMs: number } } | undefined {
  if (!keyframesText.test(svg)) return;
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement!;
  const sheets = Array.from(root.getElementsByTagName('style'), element => ({ element, css: parseCss(element.textContent ?? '') }));
  const inline = [root, ...Array.from(root.getElementsByTagName('*'))].flatMap(element => {
    const value = element.getAttribute('style');
    return value ? [{ element, value, css: parseCss(value) }] : [];
  });
  let hasKeyframes = false;
  let hasAnimation = false;
  let supported = true;
  for (const { element, css } of sheets) {
    if (css) css.walkAtRules(keyframesRule, () => { hasKeyframes = true; });
    else if (keyframesText.test(element.textContent ?? '')) hasKeyframes = hasAnimation = true;
  }
  if (!hasKeyframes) return;
  for (const { css } of [...sheets, ...inline]) {
    if (!css) { supported = false; continue; }
    css.walkDecls(allAnimationProperties, decl => {
      const prop = allAnimationProperties.exec(decl.prop)![1].toLowerCase();
      if ((prop === 'animation' || prop === 'animation-name') && !/^none$/i.test(decl.value.trim())) hasAnimation = true;
    });
  }
  if (!hasAnimation && supported) return;

  const staticRoot = root.cloneNode(true) as Element;
  for (const [index, element] of Array.from(staticRoot.getElementsByTagName('style')).entries()) {
    const css = sheets[index].css?.clone();
    if (css) {
      css.walkAtRules(keyframesRule, rule => { rule.remove(); });
      element.textContent = css.toString();
    } else if (keyframesText.test(element.textContent ?? '')) {
      element.parentNode?.removeChild(element);
    }
  }
  const style = doc.createElementNS(staticRoot.namespaceURI, 'style');
  style.textContent = staticStyle;
  staticRoot.appendChild(style);
  const serializer = new XMLSerializer();
  const staticSvg = serializer.serializeToString(staticRoot);
  if (!supported) return { staticSvg };

  const timing: Timing = { durationMs: 0, delayMs: 0 };
  for (const { css } of [...sheets, ...inline]) {
    css!.walkDecls(allAnimationProperties, decl => {
      const prop = allAnimationProperties.exec(decl.prop)![1].toLowerCase();
      if ((prop !== 'animation' && !supportedLonghands.has(prop)) || !rewritePlayback(decl, prop, timing)) supported = false;
    });
    if (!supported) return { staticSvg };
  }
  const durationMs = Math.ceil(timing.durationMs + timing.delayMs);
  if (timing.durationMs === 0 || durationMs > 2_147_483_647) return { staticSvg };
  for (const { element, css } of sheets) element.textContent = css!.toString();
  for (const { element, value, css } of inline) {
    const rewritten = css!.toString();
    if (rewritten !== value) element.setAttribute('style', rewritten);
  }
  return { staticSvg, playback: { svg: serializer.serializeToString(root), durationMs } };
}
