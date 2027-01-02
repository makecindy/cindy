import { cardPrSlotKey } from '@cindy/maker-shared';
import { parseTaskPr } from '../../shared/ghostCardTaskPr.js';

import { parseGhostCardForm, ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import { GHOST_CARD_PENDING_LABEL_ATTR, GHOST_CARD_RESTORE_WORKSPACE_ATTR, normalizeGhostCardPendingLabel, normalizeGhostCardTaskShortcut } from '@cindy/maker-shared/ghost-card-action';
import {
  GHOST_CARD_ACTION_ID_RE,
  GHOST_CARD_HTML_MAX_BYTES,
  GHOST_CARD_PROMPT_PLACEHOLDER_MAX_LEN,
  isGhostCardIconName,
  isGhostCardStatus,
  isGhostCardModelSelection,
  parseGhostCardProgress,
  isGhostCardCopyLinkAllowed,
  isGhostCardLinkAllowed,
} from '../../shared/ghost.js';

const ALLOWED_TAGS = new Set([
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4',
  'ul', 'ol', 'li',
  'strong', 'em', 'b', 'i', 'u', 's', 'small',
  'br', 'hr',
  'img', 'figure', 'figcaption',
  'blockquote', 'code', 'pre',
  'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'section', 'header', 'footer',
  'style',
  'button',
  'a',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

const DROP_WITH_CONTENT = new Set([
  'script', 'textarea', 'title', 'xmp', 'noscript', 'noembed', 'noframes',
  'iframe', 'object', 'embed', 'template', 'svg', 'math', 'select',
]);

const NON_SELF_CLOSING_DROP = new Set([
  'script', 'textarea', 'title', 'xmp', 'noscript', 'noembed', 'noframes', 'iframe',
]);

const IMG_SRC_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|gif|webp)$/;

const IMG_MODEL_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.glb$/;

const AUDIO_SLOT_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:mp3|wav|m4a)$/;

const AUDIO_DURATION_RE = /^\d{1,5}(?:\.\d{1,2})?$/;

const CSS_URL_ALLOWED_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|gif|webp)$/;

export type SanitizeCardResult =
  | { ok: true; html: string; animatedHtml?: string }
  | { ok: false; reason: string };

const KEYFRAME_ALLOWED_PROPS = new Set(['transform', 'opacity', 'animation-timing-function']);

interface CssOpts {
  keepAnimations: boolean;
  violated: { v: boolean };
}

function validateKeyframes(css: string, violated: { v: boolean }): void {
  if (/@[-a-z]*keyframes[^{]*['"]/i.test(css)) {
    violated.v = true;
    return;
  }
  const re = /@[-a-z]*keyframes[^{]*\{((?:[^{}]*\{[^{}]*\})*[^{}]*)\}/gi;
  let m: RegExpExecArray | null;
  let scanned = 0;
  while ((m = re.exec(css)) !== null) {
    scanned++;
    if (/['"]/.test(m[1])) {
      violated.v = true;
      return;
    }
    const declBlocks = m[1].match(/\{[^{}]*\}/g) ?? [];
    for (const block of declBlocks) {
      for (const decl of block.slice(1, -1).split(';')) {
        const prop = decl.split(':')[0]?.trim().toLowerCase();
        if (prop && !KEYFRAME_ALLOWED_PROPS.has(prop)) {
          violated.v = true;
          return;
        }
      }
    }
  }
  const total = (css.match(/@[-a-z]*keyframes/gi) ?? []).length;
  if (scanned !== total) violated.v = true;
}

function escapeText(s: string): string {
  return s.replace(/&(?!(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);)/gi, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function modelSelectValue(raw: string): string {
  if (!raw || raw.length > 1024) return '';
  try {
    const value: unknown = JSON.parse(raw);
    if (!isGhostCardModelSelection(value)) return '';
    const { agentKind, providerId, model, effort, fastMode, agentDeviceId, modelGroup } = value;
    return JSON.stringify({
      agentKind,
      providerId,
      model,
      effort,
      fastMode,
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(modelGroup ? { modelGroup } : {}),
    });
  } catch {
    return '';
  }
}

function stripControlChars(s: string): string {
  let r = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 32 && c !== 127) r += s[i];
  }
  return r;
}

function sanitizeCss(css: string, opts: CssOpts): string {
  let out = stripControlChars(css);
  out = out.replace(/\/\*[\s\S]*?\*\//g, '');
  if (out.includes('\\')) return '';
  if (out.includes('<')) {
    if (opts.keepAnimations) opts.violated.v = true;
    return '';
  }
  if (/@import/i.test(out) || /expression\s*\(/i.test(out)) return '';
  out = out.replace(/url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (_m, _q: string, inner: string) =>
    CSS_URL_ALLOWED_RE.test(inner.trim()) ? `url("${inner.trim()}")` : 'none',
  );
  if (opts.keepAnimations) {
    if (/!\s*important/i.test(out)) {
      opts.violated.v = true;
      return out;
    }
    validateKeyframes(out, opts.violated);
    return out;
  }
  out = out.replace(/@[-a-z]*keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi, ' ');
  out = out.replace(/(^|[;{])\s*(?:-[a-z]+-)?animation[a-z-]*\s*:[^;}]*/gi, '$1');
  if (out.includes('\\') || out.includes('<') || /@import/i.test(out) || /expression\s*\(/i.test(out)) {
    return '';
  }
  return out;
}

interface ParsedAttrs {
  [key: string]: string;
}

function decodeAttrEntities(s: string): string {
  return s
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function parseAttrs(raw: string): ParsedAttrs {
  const attrs: ParsedAttrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*(?:=\s*("([^"]*)"|'([^']*)'|[^\s"'>]+))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1].toLowerCase();
    let value = '';
    if (m[2] !== undefined) {
      if (m[3] !== undefined) value = m[3];
      else if (m[4] !== undefined) value = m[4];
      else value = m[2];
    }
    if (!(name in attrs)) attrs[name] = decodeAttrEntities(value);
  }
  return attrs;
}

function sanitizeAttrs(tag: string, attrs: ParsedAttrs, opts: CssOpts): string | null {
  const parts: string[] = [];
  if (tag === 'div' && parseGhostCardForm(attrs['data-ghost-form'])) {
    parts.push(` data-ghost-form="${escapeAttr(attrs['data-ghost-form'])}"`);
    if (GHOST_CARD_ACTION_ID_RE.test(attrs['data-ghost-change'] || '')) parts.push(` data-ghost-change="${escapeAttr(attrs['data-ghost-change'])}"`);
  }
  const style = attrs['style'];
  if (typeof style === 'string' && style.length > 0) {
    const clean = sanitizeCss(style, opts);
    if (clean.length > 0) parts.push(` style="${escapeAttr(clean)}"`);
  }
  if (tag === 'img') {
    const src = (attrs['src'] ?? '').trim();
    if (!IMG_SRC_RE.test(src)) return null;
    parts.push(` src="${escapeAttr(src)}"`);
    const alt = attrs['alt'];
    if (typeof alt === 'string') parts.push(` alt="${escapeAttr(alt)}"`);
    for (const dim of ['width', 'height'] as const) {
      const v = (attrs[dim] ?? '').trim();
      if (/^\d{1,4}$/.test(v)) parts.push(` ${dim}="${v}"`);
    }
    const model = (attrs['data-ghost-model'] ?? '').trim();
    if (IMG_MODEL_RE.test(model)) parts.push(` data-ghost-model="${escapeAttr(model)}"`);
  }
  if (tag === 'td' || tag === 'th') {
    for (const span of ['colspan', 'rowspan'] as const) {
      const v = (attrs[span] ?? '').trim();
      if (/^\d{1,2}$/.test(v)) parts.push(` ${span}="${v}"`);
    }
  }
  let audioSlot = false;
  if (tag === 'div') {
    const audioDecl = (attrs['data-ghost-audio'] ?? '').trim();
    if (AUDIO_SLOT_RE.test(audioDecl)) {
      audioSlot = true;
      parts.push(` data-ghost-audio="${escapeAttr(audioDecl)}"`);
      const dur = (attrs['data-ghost-audio-duration'] ?? '').trim();
      if (AUDIO_DURATION_RE.test(dur)) parts.push(` data-ghost-audio-duration="${dur}"`);
    }
  }
  if ((tag === 'span' || tag === 'div') && attrs['data-ghost-live'] !== undefined) parts.push(' data-ghost-live=""');
  const icon = tag === 'span' || tag === 'div' ? (attrs['data-ghost-icon'] ?? '').trim() : '';
  if (isGhostCardIconName(icon)) parts.push(` data-ghost-icon="${icon}"`);
  const status = tag === 'span' || tag === 'div' ? (attrs['data-ghost-status'] ?? '').trim() : '';
  if (isGhostCardStatus(status)) parts.push(` data-ghost-status="${status}"`);
  const progress = tag === 'div' && attrs['data-ghost-progress'] !== undefined ? parseGhostCardProgress(attrs['data-ghost-progress']) : null;
  if (progress) parts.push(` data-ghost-progress="${progress.join(',')}"`);
  if (tag === 'div' && attrs['data-ghost-callout'] !== undefined) parts.push(' data-ghost-callout=""');
  if (tag === 'div' && attrs['data-ghost-details'] !== undefined) parts.push(' data-ghost-details=""');
  const row = tag === 'div' || tag === 'button' ? attrs['data-ghost-row']?.trim() : undefined;
  if (row === '' || row === '2') parts.push(` data-ghost-row="${row}"`);
  if ((tag === 'span' || tag === 'div') && attrs['data-ghost-row-end'] !== undefined) parts.push(' data-ghost-row-end=""');
  if (tag === 'div' && attrs['data-ghost-placement']?.trim() === 'turn-end') parts.push(' data-ghost-placement="turn-end"');
  if (tag === 'div' && attrs['data-ghost-width']?.trim() === 'full') parts.push(' data-ghost-width="full"');
  const prStatus = tag === 'div' ? (attrs['data-ghost-pr-status'] ?? '').trim() : '';
  if (cardPrSlotKey(prStatus)) parts.push(` data-ghost-pr-status="${escapeAttr(prStatus)}"`);
  const prOpenOnly = tag === 'div' || tag === 'span' || tag === 'button' ? (attrs['data-ghost-pr-open-only'] ?? '').trim() : '';
  if (cardPrSlotKey(prOpenOnly)) parts.push(` data-ghost-pr-open-only="${escapeAttr(prOpenOnly)}"`);
  if (tag === 'div' && attrs['data-ghost-pr-settings'] !== undefined) {
    const label = attrs['data-ghost-pr-settings'].trim();
    if (label.length <= 64) parts.push(` data-ghost-pr-settings="${escapeAttr(label)}"`);
  }
  if (tag === 'button' && attrs['data-ghost-primary'] !== undefined) parts.push(' data-ghost-primary=""');
  if (tag === 'button' && attrs['data-ghost-selected'] !== undefined) parts.push(' data-ghost-selected=""');
  const disclosure = tag === 'button' ? (attrs['data-ghost-disclosure'] ?? '').trim() : '';
  if (disclosure === 'open' || disclosure === 'closed') {
    parts.push(` data-ghost-disclosure="${disclosure}" aria-expanded="${disclosure === 'open'}"`);
  }
  const liveLabel = tag === 'div' || tag === 'span' ? (attrs['data-ghost-live-label'] ?? '').trim() : '';
  if (liveLabel && liveLabel.length <= 64) parts.push(` data-ghost-live-label="${escapeAttr(liveLabel)}"`);
  const toggle = tag === 'button' ? (attrs['data-ghost-toggle'] ?? '').trim() : '';
  if (toggle === 'on' || toggle === 'off') parts.push(` data-ghost-toggle="${toggle}"`);
  const mergeReady = tag === 'button' && !audioSlot ? (attrs['data-ghost-pr-merge-ready'] ?? '').trim() : '';
  const mergeReadyValid = Boolean(cardPrSlotKey(mergeReady));
  const rawAction = audioSlot ? '' : (attrs['data-ghost-action'] ?? '').trim();
  const deferredMergeAction = !rawAction && mergeReadyValid ? (attrs['data-ghost-pr-merge-action'] ?? '').trim() : '';
  const action = rawAction || deferredMergeAction;
  const actionValid = GHOST_CARD_ACTION_ID_RE.test(action);
  if (actionValid) {
    parts.push(` data-ghost-action="${escapeAttr(action)}"`);
    if (tag === 'button' && attrs['data-ghost-model-select'] !== undefined) {
      parts.push(` data-ghost-model-select="${escapeAttr(modelSelectValue(attrs['data-ghost-model-select']))}"`);
      const clearAction = (attrs['data-ghost-model-clear-action'] ?? '').trim();
      const clearLabel = (attrs['data-ghost-model-clear-label'] ?? '').trim();
      if (GHOST_CARD_ACTION_ID_RE.test(clearAction) && clearLabel.length > 0 && clearLabel.length <= 64) {
        parts.push(` data-ghost-model-clear-action="${escapeAttr(clearAction)}"`);
        parts.push(` data-ghost-model-clear-label="${escapeAttr(clearLabel)}"`);
      }
    }
    if (attrs['data-ghost-submit'] === 'true') parts.push(' data-ghost-submit="true"');
    if (tag === 'button' && rawAction && attrs['data-ghost-task-shortcut'] !== undefined &&
        !['disabled', 'data-ghost-prompt', 'data-ghost-submit', 'data-ghost-link', 'data-ghost-session-link',
          'data-ghost-model-select', 'data-ghost-toggle', 'data-ghost-disclosure', 'data-ghost-pr-merge-ready',
          'data-ghost-pr-open-only'].some(name => name in attrs)) {
      const shortcut = normalizeGhostCardTaskShortcut(attrs['data-ghost-task-shortcut'], attrs['data-ghost-task-shortcut-title']);
      if (shortcut) {
        parts.push(` data-ghost-task-shortcut="${shortcut.icon}"`);
        if (shortcut.title) parts.push(` data-ghost-task-shortcut-title="${escapeAttr(shortcut.title)}"`);
      }
    }
    const pendingLabel = normalizeGhostCardPendingLabel(attrs[GHOST_CARD_PENDING_LABEL_ATTR]);
    if (pendingLabel) parts.push(` ${GHOST_CARD_PENDING_LABEL_ATTR}="${escapeAttr(pendingLabel)}"`);
    if (tag === 'button' && rawAction && attrs[GHOST_CARD_RESTORE_WORKSPACE_ATTR] !== undefined) {
      parts.push(` ${GHOST_CARD_RESTORE_WORKSPACE_ATTR}=""`);
    }
    const promptDecl = attrs['data-ghost-prompt'];
    if (typeof promptDecl === 'string' && promptDecl.length <= GHOST_CARD_PROMPT_PLACEHOLDER_MAX_LEN) {
      parts.push(` data-ghost-prompt="${escapeAttr(promptDecl)}"`);
    }
    if (mergeReadyValid) parts.push(` data-ghost-pr-merge-ready="${escapeAttr(mergeReady)}"`);
  }
  if (!audioSlot && !actionValid) {
    const explicit = (attrs['data-ghost-link'] ?? '').trim();
    const linkDecl = explicit !== '' || tag !== 'a' ? explicit : (attrs['href'] ?? '').trim();
    if (isGhostCardLinkAllowed(linkDecl)) {
      const link = ` data-ghost-link="${escapeAttr(linkDecl)}"`;
      const marker = attrs['data-ghost-task-pr'];
      if (tag === 'a' && marker && parseTaskPr(marker, linkDecl)) {
        parts.unshift(` data-ghost-task-pr="${marker}"`, link);
      } else {
        parts.push(link);
      }
    }
  }
  const sessionLink = attrs['data-ghost-session-link'] ?? '';
  if (tag === 'button' && actionValid && !audioSlot && ghostCardSessionLinkId(sessionLink) &&
      attrs['data-ghost-prompt'] === undefined && attrs['data-ghost-submit'] === undefined &&
      attrs['data-ghost-model-select'] === undefined) {
    parts.push(` data-ghost-session-link="${escapeAttr(sessionLink)}"`);
  }
  if (tag === 'button' && !actionValid && !parts.some(p => p.startsWith(' data-ghost-link='))) {
    const archive = (attrs['data-ghost-task-archive'] ?? '').trim();
    if (cardPrSlotKey(archive)) {
      parts.push(` data-ghost-task-archive="${escapeAttr(archive)}"`);
      const state = (attrs['data-ghost-task-archive-state'] ?? '').trim();
      if (state === 'merged' || state === 'closed') parts.push(` data-ghost-task-archive-state="${state}"`);
      if (attrs['data-ghost-task-archive-auto'] !== undefined) parts.push(' data-ghost-task-archive-auto=""');
    }
  }
  if (tag === 'button' && !actionValid && !parts.some(p => p.startsWith(' data-ghost-link=') || p.startsWith(' data-ghost-task-archive='))) {
    const copyLink = (attrs['data-ghost-copy-link'] ?? '').trim();
    if (isGhostCardCopyLinkAllowed(copyLink)) parts.push(` data-ghost-copy-link="${escapeAttr(copyLink)}"`);
  }
  if (tag === 'button') {
    parts.push(` type="button"`);
    const aria = attrs['aria-label'];
    if (typeof aria === 'string' && aria.length > 0 && aria.length <= 128) {
      parts.push(` aria-label="${escapeAttr(aria)}"`);
    }
    if ('disabled' in attrs) parts.push(` disabled`);
  }
  return parts.join('');
}

function findRawTextClose(input: string, pos: number, name: string): { index: number; end: number } | null {
  const re = new RegExp(`</${name}(?=[\\s>/])|</${name}$`, 'ig');
  re.lastIndex = pos;
  const m = re.exec(input);
  if (!m) return null;
  const gt = input.indexOf('>', m.index);
  return { index: m.index, end: gt === -1 ? input.length : gt + 1 };
}

function skipToClose(input: string, pos: number, name: string): number {
  const close = findRawTextClose(input, pos, name);
  return close ? close.end : input.length;
}

export function sanitizeGhostCardHtml(html: string): SanitizeCardResult {
  const staticResult = rebuildGhostCardHtml(html, { keepAnimations: false, violated: { v: false } });
  if (!staticResult.ok) return staticResult;
  if (!/animation|@[-a-z]*keyframes/i.test(html)) return staticResult;
  const violated = { v: false };
  const animated = rebuildGhostCardHtml(html, { keepAnimations: true, violated });
  if (!animated.ok || violated.v || animated.html === staticResult.html) return staticResult;
  return { ok: true, html: staticResult.html, animatedHtml: animated.html };
}

function rebuildGhostCardHtml(
  html: string,
  opts: CssOpts,
): { ok: true; html: string } | { ok: false; reason: string } {
  if (typeof html !== 'string' || html.trim().length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (Buffer.byteLength(html, 'utf8') > GHOST_CARD_HTML_MAX_BYTES) {
    return { ok: false, reason: 'oversize' };
  }

  const out: string[] = [];
  const stack: string[] = [];
  let i = 0;
  const n = html.length;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(escapeText(html.slice(i)));
      break;
    }
    if (lt > i) out.push(escapeText(html.slice(i, lt)));

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      i = end === -1 ? n : end + 1;
      continue;
    }

    if (html.startsWith('</', lt)) {
      const m = /^<\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(html.slice(lt));
      if (!m) {
        out.push('&lt;');
        i = lt + 1;
        continue;
      }
      const name = m[1].toLowerCase();
      const idx = stack.lastIndexOf(name);
      if (idx !== -1) {
        while (stack.length > idx) {
          out.push(`</${stack.pop()}>`);
        }
      }
      i = lt + m[0].length;
      continue;
    }

    const m = /^<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/.exec(html.slice(lt));
    if (!m) {
      out.push('&lt;');
      i = lt + 1;
      continue;
    }
    const name = m[1].toLowerCase();
    const rawAttrs = m[2];
    const selfClosed = /\/\s*$/.test(rawAttrs);
    const afterTag = lt + m[0].length;

    if (name === 'plaintext') {
      break;
    }
    if (DROP_WITH_CONTENT.has(name)) {
      i = selfClosed && !NON_SELF_CLOSING_DROP.has(name) ? afterTag : skipToClose(html, afterTag, name);
      continue;
    }
    if (!ALLOWED_TAGS.has(name)) {
      i = afterTag;
      continue;
    }

    if (name === 'style') {
      const close = findRawTextClose(html, afterTag, 'style');
      const cssEnd = close ? close.index : n;
      const clean = sanitizeCss(html.slice(afterTag, cssEnd), opts);
      if (clean.includes('<')) {
        if (opts.keepAnimations) opts.violated.v = true;
      } else if (clean.trim().length > 0) {
        out.push(`<style>${clean}</style>`);
      }
      i = close ? close.end : n;
      continue;
    }

    const attrs = sanitizeAttrs(name, parseAttrs(rawAttrs), opts);
    if (attrs === null) {
      i = afterTag;
      continue;
    }

    if (VOID_TAGS.has(name)) {
      out.push(`<${name}${attrs}/>`);
      i = afterTag;
      continue;
    }

    out.push(`<${name}${attrs}>`);
    if (!selfClosed) stack.push(name);
    else out.push(`</${name}>`);
    i = afterTag;
  }

  while (stack.length > 0) out.push(`</${stack.pop()}>`);

  const result = out.join('');
  if (result.trim().length === 0) return { ok: false, reason: 'empty-after-sanitize' };
  return { ok: true, html: result };
}
