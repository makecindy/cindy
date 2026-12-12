import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskColorComments } from './hardcoded-color-match.mjs';

const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export function readSpacingVariables(root) {
  const readJson = file => JSON.parse(readFileSync(path.join(root, 'packages/design-tokens/src', file), 'utf8'));
  const { foundations } = readJson('desktop-bindings.json');
  if (!foundations?.css || typeof foundations.css !== 'object' || Array.isArray(foundations.css)) {
    throw new Error('Invalid desktop-bindings.json; expected foundations.css as a non-array mapping');
  }
  const bindings = Object.entries(foundations.css)
    .filter(([, id]) => id.startsWith('semantic.foundations.space-'));
  if (!bindings.length) {
    throw new Error('Invalid desktop-bindings.json; foundations.css has no semantic.foundations.space-* entries');
  }
  const dtcg = readJson('semantic/foundations.json')?.semantic?.foundations;
  if (!dtcg || typeof dtcg !== 'object' || Array.isArray(dtcg)) {
    throw new Error('Invalid semantic/foundations.json; expected semantic.foundations DTCG tokens');
  }
  const unbound = bindings.filter(([, id]) => {
    const token = dtcg[id.slice('semantic.foundations.'.length)];
    return !token || typeof token !== 'object' || !('$value' in token) || token.$type !== 'dimension';
  });
  if (unbound.length) {
    throw new Error(`Invalid desktop-bindings.json; spacing bindings without a dimension DTCG token: ${unbound.map(([name]) => `--${name}`).join(', ')}`);
  }
  return new Set(bindings.map(([name]) => `--${name}`));
}
let moduleSpacing;
function getSpacingVariables() {
  moduleSpacing ??= readSpacingVariables(MODULE_ROOT);
  return moduleSpacing;
}

function classifySpacing(value, spacingVariables = getSpacingVariables()) {
  const expression = value.slice(value.indexOf('[') + 1, -1);
  const direct = /^var\(\s*(--[\w-]+)\s*\)$/.exec(expression);
  if (direct && spacingVariables.has(direct[1])) {
    return { classification: 'spacing-source-reference',
      reason: 'References the generated spacing source; component-role suitability still needs review.' };
  }
  const references = [...expression.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1]);
  if (references.some(name => !spacingVariables.has(name))) {
    return { classification: 'unknown-spacing-reference',
      reason: 'Contains a variable outside the generated spacing bindings; verify its source, fallbacks and component role. A variable name alone is not approval.' };
  }
  if (references.length) {
    const residue = expression
      .replace(/var\(\s*--[\w-]+\s*\)/g, '')
      .replace(/calc/g, '')
      .replace(/[-+*/()_,.\s]/g, '');
    return { classification: residue.length > 0 ? 'mixed-spacing-expression' : 'spacing-expression',
      reason: residue.length > 0 ? 'Combines spacing references with literals, fallbacks or other non-token operands (env(), min() …); review each operand and the component role.'
        : 'Derived spacing expression; verify the calculation and component role. References do not approve the whole expression.' };
  }
  const literal = /^-?(?:\d*\.)?\d+[a-z%]*$/i;
  return { classification: expression.split('_').every(part => literal.test(part)) ? 'literal-spacing' : 'unclassified-spacing',
    reason: 'No verified spacing source reference; use the matching standard spacing class or document the component-specific geometry.' };
}

export function classifyDesignLayer({ member, layer, radius, evidence = false }) {
  if (layer === 'hit') return { classification: 'pending-target', reason: 'Hit geometry is independent of the visible mark; usage date targets still await the designer ruling.' };
  if (layer === 'indicator') return { classification: 'interaction-indicator', reason: 'Focus/selection is a separate layer; review the registered component treatment.' };
  const expected = { keycap: '4px', 'usage-heatmap-day': '2px', 'usage-token-bar': '2px',
    'workflow-status-cell': '2px', 'system-category-square': '2px',
    'ordinary-action': 'full', container: 'xl', textarea: 'lg' }[member];
  if (!expected) return { classification: 'unknown', reason: 'Visible layer has no verified registration/classification; DESIGN §5 requires a decision, not a pill guess.' };
  if (!evidence) return { classification: 'missing-evidence', reason: `Claimed ${member} needs evidence identifying this particular visible layer and scope.` };
  const equivalents = { full: ['full', '9999px'], xl: ['xl', '12px'], lg: ['lg', '8px'] };
  return (equivalents[expected] ?? [expected]).includes(radius)
    ? { classification: 'registered-value', reason: `${member}: matches DESIGN §5 on this visible layer; not a whole-component approval.` }
    : { classification: 'registered-value-violation', reason: `${member}: this visible layer requires ${expected} at all four corners (DESIGN §5).` };
}

const GOVERNED_RADIUS_PX = new Set([0, 2, 4, 8, 12, 9999]);
const NAMED_RADIUS_PX = { md: 6, '2xl': 16, '3xl': 24 };
export function offScaleRadius(raw) {
  let px;
  const tailwind = /^rounded(?:-(?:[trblse]|tl|tr|bl|br|ss|se|es|ee))?(?:-(.+))?$/.exec(raw);
  if (tailwind) {
    const value = tailwind[1];
    if (value === undefined) return null;
    const arbitrary = /^\[([^\]]+)\]$/.exec(value);
    if (arbitrary) {
      for (const part of arbitrary[1].split(/[_/\s]+/).filter(Boolean)) {
        const literal = /^\+?(\d*\.?\d+(?:e[+-]?\d+)?)(px|rem)?$/i.exec(part);
        if (!literal) continue;
        const resolved = Number(literal[1]) * (literal[2]?.toLowerCase() === 'rem' ? 16 : 1);
        if (!GOVERNED_RADIUS_PX.has(resolved)) return resolved;
      }
      return null;
    } else px = NAMED_RADIUS_PX[value];
  } else {
    const css = /^(?:setProperty\(\s*['"][\w-]+['"]\s*,|border[\w-]*?[Rr]adius['"]?\s*\]?\s*(?::|=))\s*([\s\S]*)$/.exec(raw);
    if (!css) return null;
    const values = css[1].replace(/!\s*important/i, '').split(/[\s/]+/).filter(Boolean);
    for (const value of values) {
      const literal = /^\+?(\d*\.?\d+(?:e[+-]?\d+)?)(px|rem)?$/i.exec(value.replace(/^['"`]+|['"`]+$/g, ''));
      if (!literal) continue;
      const resolved = Number(literal[1]) * (literal[2]?.toLowerCase() === 'rem' ? 16 : 1);
      if (!GOVERNED_RADIUS_PX.has(resolved)) return resolved;
    }
    return null;
  }
  return px === undefined || GOVERNED_RADIUS_PX.has(px) ? null : px;
}

function classNameValueSpans(source) {
  const spans = [];
  const attribute = /\b[\w$]*[Cc]lassName\s*=\s*(?:"|'|\{)|\bclass\s*=\s*(?:"|')/g;
  for (const match of source.matchAll(attribute)) {
    const open = match[0][match[0].length - 1];
    const start = match.index + match[0].length;
    if (open === '{') {
      let depth = 1, quote = '';
      for (let i = start; i < source.length; i++) {
        const char = source[i];
        if (quote) {
          if (char === '\\') i++;
          else if (char === quote) quote = '';
          continue;
        }
        if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
        if (char === '{') depth++;
        else if (char === '}' && --depth === 0) { spans.push([start, i]); break; }
      }
    } else {
      const close = source.indexOf(open, start);
      if (close >= 0) spans.push([start, close]);
    }
  }
  return spans;
}

function classHelperSpans(source) {
  const spans = [];
  for (const match of source.matchAll(/(?<![\w$.])(?:cn|clsx|cva|twMerge|classNames)\s*\(/g)) {
    const start = match.index + match[0].length;
    let depth = 1, quote = '';
    for (let i = start; i < source.length; i++) {
      const char = source[i];
      if (quote) { if (char === '\\') i++; else if (char === quote) quote = ''; continue; }
      if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
      if (char === '(') depth++;
      else if (char === ')' && --depth === 0) { spans.push([start, i]); break; }
    }
  }
  return spans;
}

const UTILITY_WORDS = new Set(['flex', 'grid', 'block', 'inline', 'hidden', 'relative', 'absolute', 'fixed', 'sticky', 'border',
  'truncate', 'transition', 'shadow', 'underline', 'static', 'contents', 'container', 'rounded', 'italic', 'uppercase']);
function enclosingStringStart(source, index) {
  let mode = 'code', start = -1;
  const exprDepth = [];
  for (let i = 0; i < index; i++) {
    const char = source[i], next = source[i + 1];
    if (mode === 'code') {
      if (char === '/' && next === '/') mode = 'line';
      else if (char === '/' && next === '*') { mode = 'block'; i++; }
      else if (char === "'") { mode = 'sq'; start = i; }
      else if (char === '"') { mode = 'dq'; start = i; }
      else if (char === '`') { mode = 'tpl'; start = i; }
      else if (char === '{' && exprDepth.length) exprDepth[exprDepth.length - 1]++;
      else if (char === '}' && exprDepth.length) { if (exprDepth[exprDepth.length - 1] === 0) { exprDepth.pop(); mode = 'tpl'; } else exprDepth[exprDepth.length - 1]--; }
    } else if (mode === 'sq' || mode === 'dq') {
      if (char === '\\') i++;
      else if (char === '\n' || char === (mode === 'sq' ? "'" : '"')) mode = 'code';
    } else if (mode === 'tpl') {
      if (char === '\\') i++;
      else if (char === '`') mode = 'code';
      else if (char === '$' && next === '{') { exprDepth.push(0); mode = 'code'; i++; }
    } else if (mode === 'line') { if (char === '\n') mode = 'code'; }
    else if (mode === 'block' && char === '*' && next === '/') { mode = 'code'; i++; }
  }
  return mode === 'sq' || mode === 'dq' || mode === 'tpl' ? start : -1;
}

function insideClassListLiteral(source, index) {
  const start = enclosingStringStart(source, index);
  if (start < 0) return false;
  const quote = source[start];
  let text = '';
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (char === '\\') { text += ' '; i++; continue; }
    if (char === quote || (quote !== '`' && char === '\n')) break;
    if (quote === '`' && char === '$' && source[i + 1] === '{') {
      let depth = 0;
      for (; i < source.length; i++) { if (source[i] === '{') depth++; else if (source[i] === '}' && --depth === 0) break; }
      text += ' ';
      continue;
    }
    text += char;
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every(t => /^[\w!:[\]/.%()#&>*~@=,+-]+$/.test(t) && (/[-:[]/.test(t) || UTILITY_WORDS.has(t)));
}
function insideStringLiteral(source, index) {
  let mode = 'code';
  const exprDepth = [];
  for (let i = 0; i < index; i++) {
    const char = source[i], next = source[i + 1];
    if (mode === 'code') {
      if (char === '/' && next === '/') mode = 'line';
      else if (char === '/' && next === '*') { mode = 'block'; i++; }
      else if (char === "'") mode = 'sq';
      else if (char === '"') mode = 'dq';
      else if (char === '`') mode = 'tpl';
      else if (char === '{' && exprDepth.length) exprDepth[exprDepth.length - 1]++;
      else if (char === '}' && exprDepth.length) { if (exprDepth[exprDepth.length - 1] === 0) { exprDepth.pop(); mode = 'tpl'; } else exprDepth[exprDepth.length - 1]--; }
    } else if (mode === 'sq' || mode === 'dq') {
      if (char === '\\') i++;
      else if (char === '\n' || char === (mode === 'sq' ? "'" : '"')) mode = 'code';
    } else if (mode === 'tpl') {
      if (char === '\\') i++;
      else if (char === '`') mode = 'code';
      else if (char === '$' && next === '{') { exprDepth.push(0); mode = 'code'; i++; }
    } else if (mode === 'line') { if (char === '\n') mode = 'code'; }
    else if (mode === 'block' && char === '*' && next === '/') { mode = 'code'; i++; }
  }
  return mode === 'sq' || mode === 'dq' || mode === 'tpl';
}

/** DESIGN §5 keeps intrinsic content geometry (icon masks, illustration
 * shapes) outside the radius inventory. Authors declare it in a comment on the
 * same line or one of the two lines above: `design: intrinsic-geometry — <why>` (the reason is required). */
const INTRINSIC_GEOMETRY = /design:\s*intrinsic-geometry\s*(?:[—–:-]+)\s*[^\s*/>-]/;
function declaresIntrinsicGeometry(rawSource, line) {
  if (!rawSource) return false;
  const masked = maskColorComments(rawSource);
  let commentsOnly = '';
  for (let i = 0; i < rawSource.length; i++) commentsOnly += rawSource[i] !== masked[i] ? rawSource[i] : (rawSource[i] === '\n' ? '\n' : ' ');
  const lines = commentsOnly.split('\n');
  return lines.slice(Math.max(0, line - 3), line).some(text => INTRINSIC_GEOMETRY.test(text));
}

export function reportDesignLayers(file, source, changed, locate, spacingVariables, rawSource) {
  const findings = [];
  const paletteUtility = /(?<![\w-])(?:bg|text|border|ring|fill|stroke|outline|decoration|shadow)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)(?:\/(?:\d+|\[[^\]\n]+\]))?(?![\w-])/g;
  const classSpans = classNameValueSpans(source);
  const helperSpans = classHelperSpans(source);
  for (const match of source.matchAll(paletteUtility)) {
    if (!classSpans.some(([start, end]) => match.index >= start && match.index < end)) continue;
    const pos = locate(match.index);
    if (!changed.has(pos.line)) continue;
    findings.push({ file, ...pos, rule: 'named-palette-candidate', value: match[0], disposition: 'report',
      classification: 'palette-utility',
      reason: 'Literal Tailwind palette utility; candidate only, verify rendered role and registered exceptions.',
      suggestion: 'Use the matching semantic theme role on a production surface; preserve sanctioned content and legacy overrides. This report does not add blocking scope.',
    });
  }
  const patterns = /\brounded(?:-(?:[trblse]|tl|tr|bl|br|ss|se|es|ee)(?=-))?(?:-(?:\[[^\]\n]+\]|[\w-]+))?|\b(?:border(?:-(?:top|bottom)-(?:left|right)|-(?:start|end)-(?:start|end))?-radius|border(?:(?:Top|Bottom)(?:Left|Right)|(?:Start|End)(?:Start|End))?Radius)['"]?\s*\]?\s*(?::|=(?!=))\s*[^;,}\]]+|\bsetProperty\(\s*['\"]border(?:-(?:top|bottom)-(?:left|right)|-(?:start|end)-(?:start|end))?-radius['\"]\s*,\s*[^;)]+|\b(?:[pm][xytrblse]?|gap(?:-[xy])?|space-[xy])-\[[^\]\n]+\]/g;
  for (const match of source.matchAll(patterns)) {
    const start = locate(match.index);
    const endLine = locate(Math.max(match.index, match.index + match[0].trimEnd().length - 1)).line;
    const changedLine = [...changed].filter(line => line >= start.line && line <= endLine).sort((a, b) => a - b)[0];
    if (changedLine === undefined) continue;
    const pos = changedLine === start.line ? start : { line: changedLine, column: 1 };
    const tagStart = source.lastIndexOf('<', match.index);
    const tagEnd = source.indexOf('>', match.index);
    const tag = tagStart >= 0 && tagEnd >= 0 ? source.slice(tagStart, tagEnd + 1) : '';
    const isRadius = /^(rounded|border|setProperty)/.test(match[0]);
    let member, layer, evidence = false;
    if (/\/usage\/Usage(?:Heatmap|TokenBars)\.tsx$|\/UsageHeatmap\.tsx$/.test(file)) {
      member = /data-usage-mark="(usage-heatmap-day|usage-token-bar)"/.exec(tag)?.[1];
      if (member) evidence = true;
      else if (/\busage-chart-target\b/.test(tag)) layer = 'hit';
      else if (/\busage-chart-indicator\b/.test(tag)) layer = 'indicator';
    }
    if (/^<kbd\s/.test(tag) && /\b(?:border|bg-)/.test(tag)) { member = 'keycap'; evidence = true; }
    const radius = /^rounded-\[([^\]]+)\]$/.exec(match[0])?.[1] ?? match[0].replace(/^rounded-/, '');
    const judgement = isRadius ? classifyDesignLayer({ member, layer, radius, evidence })
      : classifySpacing(match[0], spacingVariables);
    const offScale = isRadius ? offScaleRadius(match[0].trim()) : null;
    if (offScale !== null && declaresIntrinsicGeometry(rawSource, start.line)) {
      findings.push({ file, ...pos, rule: 'off-scale-radius', value: match[0], disposition: 'report',
        classification: 'declared-intrinsic-geometry',
        reason: `Resolves to ${offScale}px; declared intrinsic content geometry (DESIGN §5), so it is outside the radius inventory.`,
        suggestion: 'Reviewer: confirm the shape belongs to the content itself (icon mask, illustration), not to a control, container or row highlight.' });
      continue;
    }
    const raw = match[0].trim();
    const inSpan = spans => spans.some(([a, b]) => match.index >= a && match.index < b);
    const styleContext = /^rounded/.test(raw)
      ? inSpan(classSpans) || inSpan(helperSpans) || insideClassListLiteral(source, match.index)
      : /^(?:border[A-Z]|setProperty)/.test(raw)
        ? !insideStringLiteral(source, /^border[\w-]*?[Rr]adius['"]\s*\]?\s*[:=]/.test(raw) && /['"]/.test(source[match.index - 1]) ? match.index - 1 : match.index)
        : /\.(?:css|scss|less|html)$/.test(file) || inSpan(classSpans) || inSpan(helperSpans) || insideClassListLiteral(source, match.index);
    if (offScale !== null && !styleContext) {
      findings.push({ file, ...pos, rule: 'off-scale-radius', value: match[0], disposition: 'report',
        classification: 'off-scale-radius-unconfirmed-context',
        reason: `Resolves to ${offScale}px, outside the DESIGN §5 radius inventory, but it is not in a confirmed style context (class attribute, cn() call, class list, style object or CSS file).`,
        suggestion: 'If this styles a visible layer, use a governed radius (rounded-full / rounded-xl / rounded-lg); if it is prose or an embedded CSS string, ignore this report.' });
      continue;
    }
    if (offScale !== null) {
      findings.push({ file, ...pos, rule: 'off-scale-radius', value: match[0], disposition: 'block',
        classification: 'off-scale-radius',
        reason: `Resolves to ${offScale}px, outside the DESIGN §5 radius inventory (0 / 2 / 4 / 8 / 12px / pill); no layer may use it.`,
        suggestion: 'Assign the visible layer through DESIGN §5: ordinary control frame → rounded-full, container → rounded-xl (12px), inner control / textarea / row highlight → rounded-lg (8px). Intrinsic content geometry (icon mask, illustration) is outside the inventory: add a `design: intrinsic-geometry — <reason>` comment on this line or just above. A genuinely new shape needs a design ruling first.' });
      continue;
    }
    findings.push({ file, ...pos, rule: isRadius ? 'visible-layer-radius' : 'role-spacing',
      value: match[0], disposition: 'report', ...judgement,
      suggestion: isRadius
        ? 'Review the visible frame, contained mark and hit/indicator layers separately against DESIGN §5 and governance §13; register missing evidence/decisions. Do not change user radius overrides.'
        : 'Use the existing p/px/py, m/mx/my, gap/gap-x/gap-y and space-x/space-y scales from desktop-bindings.json foundations.spacing and the component treatment in DESIGN §4/5. Verify unknown variables, calculations and fallbacks; do not infer button spacing from a DOM tag.' });
  }
  if (/components\/settings\/.*(?:Dialog|Wizard)\.tsx$/.test(file) && changed.size) {
    findings.push({ file, line: Math.min(...changed), column: 1, rule: 'form-adoption', disposition: 'report',
      value: 'form consumer', reason: 'G2 independent contributor trial is pending; broad FormField adoption is not a blocking rule.',
      suggestion: 'Use DESIGN §4 and the existing DS-6 behaviour tests to review field association, focus, saving and secret controls. Do not infer behaviour from classes.' });
  }
  return findings;
}
