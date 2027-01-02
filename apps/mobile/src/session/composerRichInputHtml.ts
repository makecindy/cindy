import type { ComposerDocument } from '@/session/composerDocument';
import {
  MAX_PASTED_IMAGE_BASE64_CHARS,
  MAX_PASTED_IMAGE_COUNT,
  MAX_PASTED_IMAGE_NAME_CHARS,
  MAX_PASTED_TEXT_CHARS,
  SUPPORTED_PASTED_IMAGE_MIME_TYPES,
} from '@/session/composerRichInputProtocol';
import {
  COMPOSER_SINGLE_LINE_HEIGHT,
  COMPOSER_TEXT_FONT_SIZE,
  COMPOSER_TEXT_HORIZONTAL_PADDING,
  COMPOSER_TEXT_LINE_HEIGHT,
  composerTextPaddingForPlatform,
  type ComposerTextPlatform,
} from '@/session/composerTextMetrics';

export interface ComposerRichInputTheme {
  background: string;
  border: string;
  chip: string;
  focus: string;
  placeholder: string;
  text: string;
  textSecondary: string;
}

export interface ComposerRichInputConfig {
  accessibilityLabel: string;
  document: ComposerDocument;
  editable: boolean;
  hardwareSubmitEnabled?: boolean;
  maxHeight: number;
  opticalPadding?: boolean;
  placeholder: string;
  platform?: ComposerTextPlatform;
  theme: ComposerRichInputTheme;
}

export function buildComposerRichInputHtml(config: ComposerRichInputConfig): string {
  const bootstrap = JSON.stringify(config).replace(/</g, '\\u003c');
  const composerTextPadding = composerTextPaddingForPlatform(config.platform ?? 'ios', {
    optical: config.opticalPadding !== false,
  });
  return `<!doctype html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  /* 字号 / 行高 / 内边距来自 composerTextMetrics(与原生输入框、语音听写覆盖层同源):
     任一处漂移都会让同一段文字在两个渲染器里换行位置不同,听写时新起的行被裁在框外。 */
  #editor {
    color: var(--text); caret-color: var(--focus);
    font-size: ${COMPOSER_TEXT_FONT_SIZE}px; line-height: ${COMPOSER_TEXT_LINE_HEIGHT}px;
    /* The native frame sets the viewport on UI, without a JS config roundtrip.
       Keep natural content height so scrollHeight still measures short drafts. */
    min-height: ${COMPOSER_SINGLE_LINE_HEIGHT}px; max-height: min(var(--max-height), 100vh);
    overflow-y: auto; outline: none;
    padding: ${composerTextPadding.top}px ${COMPOSER_TEXT_HORIZONTAL_PADDING}px ${composerTextPadding.bottom}px;
    white-space: pre-wrap; overflow-wrap: anywhere; -webkit-user-select: text;
  }
  #editor:empty::before { content: attr(data-placeholder); color: var(--placeholder); pointer-events: none; }
  .atom {
    display: inline-flex; align-items: center; max-width: min(240px, 72vw);
    position: relative; top: -1px; margin: 0 2px; padding: 2px 8px;
    vertical-align: middle; border: 1px solid var(--border);
    border-radius: 9999px; background: var(--chip); color: var(--text); font-size: 12px;
    line-height: 20px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    -webkit-touch-callout: none; -webkit-user-select: none; user-select: none;
  }
  .atom::before { content: attr(data-icon); margin-right: 6px; color: var(--secondary); }
  .slash {
    color: var(--text); background: var(--chip); border: 1px solid var(--border);
    border-radius: 9999px; margin: 0 2px; padding: 2px 8px; font: inherit;
    box-decoration-break: clone; -webkit-box-decoration-break: clone;
  }
  @media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto !important; } }
</style></head><body>
<div id="editor" role="textbox" aria-multiline="true" spellcheck="true"></div>
<script>
(() => {
  let config = ${bootstrap};
  const root = document.getElementById('editor');
  const style = document.documentElement.style;
  const applyConfig = (next) => {
    config = Object.assign({}, config, next, { theme: Object.assign({}, config.theme, next.theme || {}) });
    style.setProperty('--text', config.theme.text);
    style.setProperty('--secondary', config.theme.textSecondary);
    style.setProperty('--placeholder', config.theme.placeholder);
    style.setProperty('--chip', config.theme.chip);
    style.setProperty('--border', config.theme.border);
    style.setProperty('--focus', config.theme.focus);
    style.setProperty('--max-height', config.maxHeight + 'px');
    const padding = ${JSON.stringify({
      ios: {
        optical: composerTextPaddingForPlatform('ios'),
        geometric: composerTextPaddingForPlatform('ios', { optical: false }),
      },
      android: {
        optical: composerTextPaddingForPlatform('android'),
        geometric: composerTextPaddingForPlatform('android', { optical: false }),
      },
      default: {
        optical: composerTextPaddingForPlatform('default'),
        geometric: composerTextPaddingForPlatform('default', { optical: false }),
      },
    })}[(config.platform || 'ios')][config.opticalPadding === false ? 'geometric' : 'optical'];
    root.style.paddingTop = padding.top + 'px';
    root.style.paddingBottom = padding.bottom + 'px';
    root.dataset.placeholder = config.placeholder;
    root.setAttribute('aria-label', config.accessibilityLabel);
    root.contentEditable = config.editable ? 'true' : 'false';
  };
  applyConfig(config);

  let applying = false;
  let reportUserSelection = false;
  let documentId = 0;
  let editRevision = 0;
  let nextEditStart = null;
  let pendingDraftDetach = null;
  let pendingDraftDetachId = 0;
  let detachedDraftId = 0;
  let reconciledDraftDetachId = 0;
  let pendingSendCapture = null;
  const editStarts = [];
  let editHistoryStartRevision = 0;
  let retainedEditDocumentChars = 0;
  let composing = false;
  let compositionStartedAt = 0;
  let compositionStartOffset = 0;
  let compositionSettling = false;
  let lastSignature = '';
  let lastSelection = null;
  let pasteRequestSequence = 0;
  const pasteMarkers = new Map();
  const CARET_ANCHOR = '\\u200B';
  const MAX_PASTED_IMAGE_BASE64_CHARS = ${MAX_PASTED_IMAGE_BASE64_CHARS};
  const MAX_PASTED_IMAGE_COUNT = ${MAX_PASTED_IMAGE_COUNT};
  const MAX_PASTED_IMAGE_NAME_CHARS = ${MAX_PASTED_IMAGE_NAME_CHARS};
  const SUPPORTED_PASTED_IMAGE_MIME_TYPES = new Set(${JSON.stringify(SUPPORTED_PASTED_IMAGE_MIME_TYPES)});

  const post = (payload, serialized) => {
    // Native clears its atom selection when accepting a document, even when
    // its text is unchanged (Send snapshots). Allow the next selection through.
    if (payload.type === 'change' || payload.type === 'snapshot' || payload.type === 'hidden-snapshot'
      || payload.type === 'focus' || payload.type === 'blur') lastSelection = null;
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(serialized || JSON.stringify(payload));
  };
  const isCaretAnchor = (node) =>
    Boolean(node && node.nodeType === Node.TEXT_NODE && String(node.nodeValue || '').startsWith(CARET_ANCHOR));
  const isEmptyCaretAnchor = (node) => isCaretAnchor(node) && node.nodeValue === CARET_ANCHOR;
  const makeCaretAnchor = () => document.createTextNode(CARET_ANCHOR);
  const atomLabel = (node) => {
    if (node.type === 'quote') return String(node.quote && node.quote.text || '').replace(/\\s+/g, ' ').trim();
    if (node.type === 'mention' || node.type === 'session-link') return node.label;
    if (node.type === 'pasted-text') return node.display;
    return '';
  };
  const atomIcon = (node) => {
    if (node.type === 'quote' || (node.type === 'session-link' && node.messageClientId)) return '❝';
    if (node.type === 'mention') return node.kind === 'dir' || node.kind === 'project' ? '⌁' : node.kind === 'agent' ? '◇' : node.kind === 'todo' ? '☐' : '▧';
    if (node.type === 'session-link') return '↳';
    return '▤';
  };
  const makeNode = (node) => {
    if (node.type === 'text') {
      if (node.slashCommand === node.text) {
        const mark = document.createElement('span');
        mark.className = 'slash';
        mark.dataset.slashValue = node.slashCommand;
        mark.textContent = node.text;
        return mark;
      }
      return document.createTextNode(node.text);
    }
    const atom = document.createElement('span');
    atom.className = 'atom';
    atom.contentEditable = 'false';
    atom.dataset.node = encodeURIComponent(JSON.stringify(node));
    atom.dataset.icon = atomIcon(node);
    atom.textContent = atomLabel(node) || 'Reference';
    atom.setAttribute('role', 'button');
    atom.setAttribute('aria-label', atomLabel(node) || 'Reference');
    atom.tabIndex = -1;
    return atom;
  };
  const makeDomNodes = (node) => {
    const element = makeNode(node);
    return node.type === 'text' ? [element] : [element, makeCaretAnchor()];
  };
  const flattenDomNodes = (nodes) => {
    const elements = [];
    (nodes || []).forEach((node) => {
      makeDomNodes(node).forEach((element) => elements.push(element));
    });
    return elements;
  };
  const render = (documentValue, focusAfter) => {
    // Programmatic DOM replace (inserting a directory chip, applying a draft)
    // can drop compositionend. Clear its selection guard for the new document.
    composing = false;
    compositionSettling = false;
    applying = true;
    pasteMarkers.clear();
    reportUserSelection = false;
    lastSelection = null;
    // Android WebView 85 lacks the modern child-replacement API; use legacy DOM primitives.
    const fragment = document.createDocumentFragment();
    flattenDomNodes(documentValue.nodes).forEach((node) => fragment.appendChild(node));
    while (root.firstChild) root.removeChild(root.firstChild);
    root.appendChild(fragment);
    applying = false;
    lastSignature = JSON.stringify(changeMessage());
    reportLayout();
    if (focusAfter) placeCaretAtEnd();
  };
  const pushText = (nodes, text, slashCommand) => {
    if (!text) return;
    const previous = nodes[nodes.length - 1];
    if (previous && previous.type === 'text' && previous.slashCommand === slashCommand) previous.text += text;
    else nodes.push(Object.assign({ type: 'text', text }, slashCommand ? { slashCommand } : {}));
  };
  const walk = (parent, nodes) => {
    const children = Array.from(parent.childNodes);
    children.forEach((child, index) => {
      if (child.nodeType === Node.TEXT_NODE) {
        pushText(nodes, String(child.nodeValue || '').split(CARET_ANCHOR).join(''));
        return;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) return;
      const element = child;
      if (element.classList.contains('atom') && element.dataset.node) {
        try { nodes.push(JSON.parse(decodeURIComponent(element.dataset.node))); } catch (_) {}
        return;
      }
      if (element.tagName === 'BR') {
        pushText(nodes, '\\n');
        return;
      }
      if (element.classList.contains('slash')) {
        const value = element.textContent || '';
        const mark = value === element.dataset.slashValue ? value : undefined;
        pushText(nodes, value, mark);
        return;
      }
      const before = nodes.length ? nodes[nodes.length - 1] : null;
      walk(element, nodes);
      const isBlock = /^(DIV|P|LI)$/.test(element.tagName);
      if (isBlock && index < children.length - 1) {
        const after = nodes.length ? nodes[nodes.length - 1] : null;
        if (after !== before || (after && after.type === 'text')) pushText(nodes, '\\n');
      }
    });
  };
  const readDocument = () => {
    const nodes = [];
    walk(root, nodes);
    return { version: 1, nodes };
  };
  // Count prefixes without cloning DOM or decoding atom payloads. Native owns
  // each atom's projected length, including long pasted text and titled links.
  const prefixAt = (container, offset) => {
    let textLength = 0, atomCount = 0, lastText = false, stopped = false;
    const addText = (text, end, rawText) => {
      let length = end;
      if (!rawText) for (let at = text.indexOf(CARET_ANCHOR); at >= 0 && at < end; at = text.indexOf(CARET_ANCHOR, at + 1)) length--;
      textLength += length;
      if (length) lastText = true;
    };
    const visit = (parent, rawText = false) => {
      const children = parent.childNodes;
      for (let index = 0; index < children.length; index++) {
        if (parent === container && index === offset) { stopped = true; return; }
        const child = children[index];
        if (child.nodeType === Node.TEXT_NODE) {
          const text = child.nodeValue || '';
          addText(text, child === container ? offset : text.length, rawText);
          if (child === container) { stopped = true; return; }
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          // walk serializes slash spans via textContent, without block/BR separators.
          if (rawText || child.classList.contains('slash')) {
            visit(child, true);
            if (stopped) return;
            continue;
          }
          if (child.classList.contains('atom')) { atomCount++; lastText = false; continue; }
          if (child.tagName === 'BR') { textLength++; lastText = true; continue; }
          const beforeText = textLength, beforeAtoms = atomCount;
          visit(child);
          if (stopped) return;
          if (/^(DIV|P|LI)$/.test(child.tagName) && index < children.length - 1
            && (textLength !== beforeText || atomCount !== beforeAtoms || lastText)) {
            textLength++; lastText = true;
          }
        }
      }
      if (parent === container) stopped = true;
    };
    visit(root);
    return { textLength, atomCount };
  };
  const reportSelection = () => {
    if (applying || composing || !reportUserSelection) return;
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
    const before = prefixAt(range.startContainer, range.startOffset);
    // Typing normally has a collapsed caret: both endpoints share one prefix.
    const through = range.startContainer === range.endContainer && range.startOffset === range.endOffset
      ? before : prefixAt(range.endContainer, range.endOffset);
    // input and selectionchange can describe the same selection. Compare the
    // measured values, not DOM positions: edits can keep a node/offset in place.
    if (lastSelection && lastSelection.documentId === documentId
      && lastSelection.before.textLength === before.textLength && lastSelection.before.atomCount === before.atomCount
      && lastSelection.through.textLength === through.textLength && lastSelection.through.atomCount === through.atomCount) return;
    lastSelection = { type: 'selection', documentId, before, through };
    post(lastSelection);
  };
  document.addEventListener('selectionchange', reportSelection);
  ['touchstart', 'mousedown', 'keydown', 'input'].forEach((name) => {
    root.addEventListener(name, () => { reportUserSelection = true; });
  });
  let lastReportedHeight = null;
  const reportHeight = (scrollHeight) => {
    const height = Math.min(config.maxHeight, Math.max(${COMPOSER_SINGLE_LINE_HEIGHT}, scrollHeight));
    // Viewport resizing can notify every frame without changing content height.
    if (height === lastReportedHeight) return;
    lastReportedHeight = height;
    post({ type: 'height', height });
  };
  // 文字滚到哪一端：原生侧据此决定按在文字上上下拖动是滚动还是调高输入框。
  let lastScrollEdge = '';
  const reportScrollEdge = (scrollHeight) => {
    // Sub-line overflow (padding rounding) still reads as fitting text.
    const range = scrollHeight - root.clientHeight;
    const fits = range < ${COMPOSER_TEXT_LINE_HEIGHT} / 2;
    const atTop = fits || root.scrollTop <= 2;
    const atBottom = fits || root.scrollTop >= range - 2;
    const key = String(atTop) + String(atBottom);
    if (key === lastScrollEdge) return;
    lastScrollEdge = key;
    post({ type: 'scroll-edge', atTop, atBottom });
  };
  const reportLayout = () => {
    const height = root.scrollHeight;
    reportHeight(height);
    reportScrollEdge(height);
  };
  root.addEventListener('scroll', () => reportScrollEdge(root.scrollHeight), { passive: true });
  const changeMessage = () => Object.assign({ type: 'change', document: readDocument() }, documentId ? { documentId } : {});
  const notify = (compositionAt) => {
    // Preedit is visible draft content too. Native acknowledges these documents
    // without rendering them back into this DOM, preserving the IME and caret.
    if (applying) return;
    const value = changeMessage();
    const signature = JSON.stringify(value);
    if (signature !== lastSignature) {
      editRevision++;
      if (editStarts.length === 64) retainedEditDocumentChars -= editStarts.shift().before?.length ?? 0;
      const before = config.platform === 'ios' ? lastSignature : null;
      retainedEditDocumentChars += before?.length ?? 0;
      const budget = Math.max(${MAX_PASTED_TEXT_CHARS}, before?.length ?? 0);
      for (const edit of editStarts) {
        if (retainedEditDocumentChars <= budget) break;
        retainedEditDocumentChars -= edit.before?.length ?? 0;
        edit.before = null;
      }
      const start = nextEditStart?.start ?? (compositionAt === undefined ? 0 : compositionStartOffset);
      editStarts.push({ start, at: compositionAt ?? nextEditStart?.at ?? Date.now(), before });
      lastSignature = signature;
      if (config.platform === 'ios' || detachedDraftId) {
        post(Object.assign(value, config.platform === 'ios' ? { editRevision } : {},
          detachedDraftId ? { detachedRequestId: detachedDraftId } : {}));
      } else {
        post(value, signature);
      }
    }
    nextEditStart = null;
    reportLayout();
    reportSelection();
  };
  const setCaretAfter = (node, selection) => {
    const range = document.createRange();
    if (isCaretAnchor(node)) {
      range.setStart(node, Math.min(CARET_ANCHOR.length, String(node.nodeValue || '').length));
    } else if (node && node.nodeType === Node.TEXT_NODE) {
      range.setStart(node, String(node.nodeValue || '').length);
    } else {
      range.setStartAfter(node);
    }
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  const placeCaretAtEnd = () => {
    root.focus();
    const selection = window.getSelection();
    if (!selection) return;
    const last = root.lastChild;
    if (last) {
      setCaretAfter(last, selection);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(root);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  };
  const insertAtSelection = (node) => {
    composing = false;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !root.contains(selection.anchorNode)) placeCaretAtEnd();
    const current = window.getSelection();
    if (!current || current.rangeCount === 0) return;
    const range = current.getRangeAt(0);
    range.deleteContents();
    const inserted = makeDomNodes(node);
    const fragment = document.createDocumentFragment();
    inserted.forEach((element) => fragment.appendChild(element));
    range.insertNode(fragment);
    setCaretAfter(inserted[inserted.length - 1], current);
    notify();
  };
  const createPasteMarker = (awaitingText) => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !root.contains(selection.anchorNode)) placeCaretAtEnd();
    const current = window.getSelection();
    if (!current || current.rangeCount === 0) return null;
    const range = current.getRangeAt(0);
    const requestId = String(++pasteRequestSequence);
    if (awaitingText && !range.collapsed) {
      if (!root.contains(range.commonAncestorContainer)) return null;
      pasteMarkers.set(requestId, {
        marker: range.endContainer, replacement: range.cloneRange(), selected: range.toString(),
      });
      range.collapse(false);
      return requestId;
    }
    range.deleteContents();
    const marker = document.createComment('cindy-paste:' + requestId);
    range.insertNode(marker);
    const anchor = makeCaretAnchor();
    marker.parentNode.insertBefore(anchor, marker.nextSibling);
    setCaretAfter(anchor, current);
    pasteMarkers.set(requestId, { marker, anchor });
    return requestId;
  };
  const commitPaste = (requestId, nodes) => {
    const pending = pasteMarkers.get(requestId);
    pasteMarkers.delete(requestId);
    let marker = pending && pending.marker;
    if (!marker || !root.contains(marker)) return;
    const inserted = flattenDomNodes(Array.isArray(nodes) ? nodes : []);
    if (pending.replacement) {
      const { replacement, selected } = pending;
      if (!inserted.length || replacement.collapsed || replacement.toString() !== selected) {
        notify();
        return;
      }
      replacement.deleteContents();
      marker = document.createComment('cindy-paste:' + requestId);
      replacement.insertNode(marker);
    }
    inserted.forEach((node) => marker.parentNode.insertBefore(node, marker));
    const selection = window.getSelection();
    const trailing = pending.anchor;
    if (isEmptyCaretAnchor(trailing)) trailing.remove();
    marker.remove();
    if (inserted.length) {
      if (selection) setCaretAfter(inserted[inserted.length - 1], selection);
      root.focus();
    }
    notify();
  };
  const resolveSessionLink = (href, semantic) => {
    const label = semantic && semantic.label;
    if (!href || !label) return;
    let changed = false;
    root.querySelectorAll('.atom').forEach((atom) => {
      if (!atom.dataset.node) return;
      try {
        const node = JSON.parse(decodeURIComponent(atom.dataset.node));
        if (node.type !== 'session-link' || node.href !== href || node.titled) return;
        const next = Object.assign({}, node, semantic, { label, titled: true });
        atom.dataset.node = encodeURIComponent(JSON.stringify(next));
        atom.textContent = label;
        atom.setAttribute('aria-label', label);
        changed = true;
      } catch (_) {}
    });
    if (changed) notify();
  };
  const asAtom = (node) =>
    node && node.nodeType === Node.ELEMENT_NODE && node.classList.contains('atom') ? node : null;
  const atomAcrossEmptyAnchor = (node, backward) => {
    let candidate = node;
    if (isEmptyCaretAnchor(candidate)) {
      candidate = backward ? candidate.previousSibling : candidate.nextSibling;
    }
    return asAtom(candidate);
  };
  const adjacentAtom = (backward) => {
    const selection = window.getSelection();
    if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    let container = range.startContainer;
    let offset = range.startOffset;
    if (container === root || container.nodeType === Node.ELEMENT_NODE) {
      const child = container.childNodes[backward ? offset - 1 : offset];
      return atomAcrossEmptyAnchor(child, backward);
    }
    if (isCaretAnchor(container)) {
      if (backward && offset <= CARET_ANCHOR.length) return asAtom(container.previousSibling);
      if (!backward && offset >= String(container.nodeValue || '').length) return asAtom(container.nextSibling);
      return null;
    }
    if (container.nodeType === Node.TEXT_NODE && ((backward && offset === 0) || (!backward && offset === container.nodeValue.length))) {
      const sibling = backward ? container.previousSibling : container.nextSibling;
      return atomAcrossEmptyAnchor(sibling, backward);
    }
    return null;
  };
  const removeAtom = (atom) => {
    const parent = atom.parentNode;
    if (!parent) return;
    const index = Array.prototype.indexOf.call(parent.childNodes, atom);
    const anchor = atom.nextSibling;
    let trailing = null;
    if (isCaretAnchor(anchor)) {
      const text = String(anchor.nodeValue || '').slice(CARET_ANCHOR.length);
      if (text) {
        anchor.nodeValue = text;
        trailing = anchor;
      } else {
        anchor.remove();
      }
    }
    atom.remove();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      if (trailing) range.setStart(trailing, 0);
      else range.setStart(parent, Math.min(index, parent.childNodes.length));
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };
  const isolateCaretAnchor = (atom) => {
    let anchor = atom.nextSibling;
    if (!isCaretAnchor(anchor)) {
      anchor = makeCaretAnchor();
      atom.parentNode.insertBefore(anchor, atom.nextSibling);
      return anchor;
    }
    const trailing = String(anchor.nodeValue || '').slice(CARET_ANCHOR.length);
    if (trailing) {
      anchor.nodeValue = CARET_ANCHOR;
      anchor.parentNode.insertBefore(document.createTextNode(trailing), anchor.nextSibling);
    }
    return anchor;
  };
  const elementDropRange = (element, clientX, pairAnchor) => {
    const range = document.createRange();
    const rect = element.getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) range.setStartBefore(element);
    else range.setStartAfter(pairAnchor || element);
    range.collapse(true);
    return range;
  };
  const placeCaretAroundAtom = (atom, clientX) => {
    root.focus();
    const selection = window.getSelection();
    if (!selection) return;
    const range = elementDropRange(atom, clientX, isolateCaretAnchor(atom));
    selection.removeAllRanges();
    selection.addRange(range);
  };

  if (config.platform === 'android' || config.platform === 'ios') document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    const pendingPaste = Array.from(pasteMarkers.values()).some(({ marker }) => root.contains(marker));
    post({ type: 'hidden-snapshot', capturedAt: Date.now(), documentId, document: readDocument(), pendingPaste });
  });
  root.addEventListener('beforeinput', (event) => {
    const selection = window.getSelection();
    const ranges = event.getTargetRanges ? event.getTargetRanges() : [];
    const inputType = String(event.inputType || '');
    const range = ranges[0] || (selection && selection.rangeCount && selection.getRangeAt(0));
    let start = range && root.contains(range.startContainer)
      ? prefixAt(range.startContainer, range.startOffset).textLength : 0;
    if (!ranges[0] && range?.collapsed && inputType === 'deleteContentBackward') start = Math.max(0, start - 1);
    if (!ranges[0] && inputType.startsWith('delete') && !/^deleteContent(Backward|Forward)$/.test(inputType)) start = 0;
    nextEditStart = { start, at: Date.now() };
  });
  const isCompositionInput = (event) => event?.isComposing || event?.inputType === 'insertCompositionText'
    || event?.inputType === 'insertFromComposition' || event?.inputType === 'deleteCompositionText';
  root.addEventListener('input', (event) => notify(composing || (compositionSettling && isCompositionInput(event))
    ? compositionStartedAt : undefined));
  root.addEventListener('compositionstart', () => {
    composing = true;
    compositionStartedAt = Date.now();
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    compositionStartOffset = range && root.contains(range.startContainer)
      ? prefixAt(range.startContainer, range.startOffset).textLength : 0;
  });
  const finishComposition = () => {
    composing = false;
    compositionSettling = config.platform === 'ios';
    notify(compositionStartedAt);
    const capture = pendingSendCapture;
    const detach = pendingDraftDetach;
    if (compositionSettling || capture || detach) setTimeout(() => {
      compositionSettling = false;
      capture?.();
      detach?.();
    }, 0);
  };
  root.addEventListener('compositionend', finishComposition);
  root.addEventListener('compositioncancel', finishComposition);
  root.addEventListener('focus', () => post({ type: 'focus' }));
  const allowKeyboard = () => { root.inputMode = ''; };
  root.addEventListener('pointerdown', allowKeyboard);
  // A resize-to-collapsed gesture blurs the WebView immediately. Flush any
  // settled DOM edits before native changes state. A pending paste has already
  // deleted its selection; let commitPaste publish the completed replacement.
  root.addEventListener('blur', () => {
    const pendingPaste = Array.from(pasteMarkers.values()).some(({ marker }) => root.contains(marker));
    if (!pendingPaste) notify(composing || compositionSettling ? compositionStartedAt : undefined);
    post({ type: 'blur' });
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.code === 'Enter' || event.code === 'NumpadEnter')
      && config.hardwareSubmitEnabled && config.editable && document.activeElement === root
      && !event.defaultPrevented && !composing && !event.isComposing && event.keyCode !== 229
      && !event.shiftKey && !event.altKey && !event.ctrlKey) {
      event.preventDefault();
      if (!event.repeat) post({ type: 'hardware-submit' });
      return;
    }
    const backward = event.key === 'Backspace';
    if (!backward && event.key !== 'Delete') return;
    const atom = adjacentAtom(backward);
    if (!atom) return;
    event.preventDefault();
    removeAtom(atom);
    notify();
  });
  root.addEventListener('paste', (event) => {
    const items = Array.from(event.clipboardData && event.clipboardData.items || []);
    const images = items
      .filter((item) => item.type && item.type.startsWith('image/'))
      .slice(0, MAX_PASTED_IMAGE_COUNT);
    if (images.length) {
      event.preventDefault();
      const requestId = 'images-' + String(++pasteRequestSequence);
      post({ type: 'paste-images-start', requestId, count: images.length });
      images.forEach((item, index) => {
        const file = item.getAsFile();
        if (!file) return post({ type: 'paste-image-failed', requestId, index });
        const mimeType = file.type || item.type;
        const name = file.name || ('pasted-image-' + index);
        if (!SUPPORTED_PASTED_IMAGE_MIME_TYPES.has(mimeType) || name.length > MAX_PASTED_IMAGE_NAME_CHARS) {
          return post({ type: 'paste-image-failed', requestId, index });
        }
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const comma = result.indexOf(',');
          const base64 = comma >= 0 ? result.slice(comma + 1) : '';
          if (!base64 || base64.length > MAX_PASTED_IMAGE_BASE64_CHARS) {
            post({ type: 'paste-image-failed', requestId, index });
            return;
          }
          post({
            type: 'paste-image', requestId, index, mimeType, name, base64,
          });
        };
        reader.onerror = () => post({ type: 'paste-image-failed', requestId, index });
        reader.readAsDataURL(file);
      });
      return;
    }
    event.preventDefault();
    const clipboardText = event.clipboardData && event.clipboardData.getData('text/plain') || '';
    const text = clipboardText.length <= 4000000 ? clipboardText || undefined : undefined;
    const requestId = createPasteMarker(!text);
    if (requestId) post({ type: 'paste-text-request', requestId, text });
  });

  root.addEventListener('mousedown', (event) => {
    const atom = event.target && event.target.closest && event.target.closest('.atom');
    if (!atom) return;
    event.preventDefault();
    placeCaretAroundAtom(atom, event.clientX);
  });
  root.addEventListener('touchstart', (event) => {
    const atom = event.target && event.target.closest && event.target.closest('.atom');
    const touch = event.touches && event.touches[0];
    if (!atom || !touch) return;
    event.preventDefault();
    placeCaretAroundAtom(atom, touch.clientX);
  }, { passive: false });

  const hasPendingPaste = () => Array.from(pasteMarkers.values()).some(({ marker }) => root.contains(marker));
  window.cindyComposer = {
    ping(id) { post({ type: 'pong', id }); },
    snapshot(requestId) {
      // A read barrier, not a blur/DOM replacement: Send must await this reply,
      // even if the last input/change event is still crossing the native bridge.
      const pendingPaste = hasPendingPaste();
      post({ type: 'snapshot', requestId, documentId, document: readDocument(), pendingPaste, editRevision,
        ...(detachedDraftId ? { detachedRequestId: detachedDraftId } : {}) });
    },
    captureDraftForSend(requestId, clickedAt) {
      const captureDocumentId = documentId;
      const compositionAtCapture = compositionStartedAt;
      const settleComposition = composing && compositionAtCapture <= clickedAt;
      const refocus = settleComposition && document.activeElement === root;
      const restoreFocus = () => {
        if (refocus && !document.hidden && document.activeElement === document.body) root.focus();
      };
      const finish = (timedOut = false) => {
        if (pendingSendCapture !== finish || documentId !== captureDocumentId) return;
        if (settleComposition && composing && compositionStartedAt === compositionAtCapture) {
          if (!timedOut) return;
          if (document.activeElement !== root) finishComposition();
        }
        pendingSendCapture = null;
        const currentDocument = readDocument();
        const firstLaterEdit = editStarts.findIndex(edit => edit.at > clickedAt);
        const savedBoundary = editStarts[firstLaterEdit]?.before;
        const sendDocument = firstLaterEdit < 0 ? currentDocument : savedBoundary && JSON.parse(savedBoundary).document;
        const sendRevision = firstLaterEdit < 0 ? editRevision : editRevision - editStarts.length + firstLaterEdit;
        const truncated = firstLaterEdit === 0 && sendRevision !== editHistoryStartRevision;
        post({ type: 'snapshot', requestId, documentId, document: currentDocument, editRevision,
          pendingPaste: hasPendingPaste() || !sendDocument || truncated
            || (settleComposition && composing && compositionStartedAt === compositionAtCapture),
          sendDocument, sendRevision, ...(detachedDraftId ? { detachedRequestId: detachedDraftId } : {}) });
        restoreFocus();
      };
      pendingSendCapture = finish;
      if (!settleComposition) {
        finish();
        return;
      }
      if (refocus) {
        root.blur();
        setTimeout(() => {
          if (pendingSendCapture === finish && documentId === captureDocumentId) restoreFocus();
        }, 0);
      }
      setTimeout(() => finish(true), 2200);
    },
    reconcileDraftDetach(requestId, expectedDocumentId) {
      if (documentId === expectedDocumentId) {
        reconciledDraftDetachId = Math.max(reconciledDraftDetachId, requestId);
        if (pendingDraftDetachId === requestId) pendingDraftDetach = null;
      }
      const detached = documentId === expectedDocumentId && detachedDraftId === requestId;
      post({ type: 'snapshot', requestId, documentId, document: readDocument(), pendingPaste: !detached, editRevision });
    },
    detachDraftForSend(requestId, expected, expectedDocumentId = documentId, expiresAt = Infinity) {
      const document = readDocument();
      const blocked = documentId !== expectedDocumentId || requestId <= reconciledDraftDetachId || Date.now() >= expiresAt
        || composing || hasPendingPaste() || JSON.stringify(expected) !== JSON.stringify(document);
      if (!blocked) {
        render({ version: 1, nodes: [] }, false);
        editRevision++;
        detachedDraftId = requestId;
      }
      post({ type: 'snapshot', requestId, documentId, document: readDocument(), pendingPaste: blocked, editRevision });
    },
    detachDraftAfterEdits(requestId, expected, expectedDocumentId, expectedRevision, clickedAt, expiresAt = Infinity) {
      const respond = (blocked) => {
        post({ type: 'snapshot', requestId, documentId, document: readDocument(), pendingPaste: blocked, editRevision });
      };
      const finish = () => {
        if (pendingDraftDetach !== finish) return;
        const current = readDocument();
        const prefix = expected.nodes.map((node) => node.text).join('');
        const actual = current.nodes.map((node) => node.text).join('');
        const count = editRevision - expectedRevision;
        const exact = count === 0 && JSON.stringify(expected) === JSON.stringify(current);
        const suffix = count > 0 && count <= editStarts.length && actual.startsWith(prefix)
          && editStarts.slice(-count).every((edit) => edit.start >= prefix.length && edit.at >= clickedAt);
        if (documentId !== expectedDocumentId || requestId <= reconciledDraftDetachId || Date.now() >= expiresAt
          || !prefix || (!exact && !suffix)
          || [...expected.nodes, ...current.nodes].some((node) => node.type !== 'text' || node.slashCommand)
          || hasPendingPaste()) {
          pendingDraftDetach = null;
          respond(true);
          return;
        }
        if (composing) return;
        pendingDraftDetach = null;
        const rest = actual.slice(prefix.length);
        render({ version: 1, nodes: rest ? [{ type: 'text', text: rest }] : [] }, document.activeElement === root);
        editRevision++;
        detachedDraftId = requestId;
        editHistoryStartRevision = editRevision;
        editStarts.length = 0;
        retainedEditDocumentChars = 0;
        if (Number.isFinite(expiresAt)) post({ type: 'change', document: readDocument(), documentId, editRevision,
          detachedRequestId: requestId });
        respond(false);
      };
      pendingDraftDetach = finish;
      pendingDraftDetachId = requestId;
      finish();
      if (pendingDraftDetach === finish) setTimeout(() => {
        if (pendingDraftDetach !== finish) return;
        pendingDraftDetach = null;
        respond(true);
      }, 2200);
    },
    applyDocument(value, focusAfter, caret, nextDocumentId) {
      if (Number.isSafeInteger(nextDocumentId) && documentId !== nextDocumentId) {
        documentId = nextDocumentId;
        editRevision = 0;
        editHistoryStartRevision = 0;
        editStarts.length = 0;
        retainedEditDocumentChars = 0;
        pendingDraftDetach = null;
        pendingDraftDetachId = 0;
        detachedDraftId = 0;
        reconciledDraftDetachId = 0;
        pendingSendCapture = null;
      }
      if (focusAfter) allowKeyboard();
      render(value, focusAfter === true && !caret);
      if (!caret) return;
      // Without focusAfter, restore the caret only for an editor that already has
      // focus (keyboard open); never focus it here, which would raise the keyboard.
      if (focusAfter) root.focus();
      else if (document.activeElement !== root) return;
      const nodes = Array.from(root.childNodes).filter((node) => !isEmptyCaretAnchor(node));
      const node = nodes[caret.nodeIndex];
      const selection = window.getSelection();
      if (!node || !selection) { placeCaretAtEnd(); return; }
      reportUserSelection = true;
      if (node.nodeType !== Node.TEXT_NODE && !node.classList.contains('slash')) {
        setCaretAfter(node, selection);
      } else {
        const textNode = node.nodeType === Node.TEXT_NODE ? node : node.firstChild;
        const range = document.createRange();
        range.setStart(textNode, Math.min(caret.offset, (textNode.nodeValue || '').length));
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      reportSelection();
    },
    focus() {
      allowKeyboard();
      reportUserSelection = true;
      lastSelection = null;
      placeCaretAtEnd();
      reportSelection();
    },
    blur() { root.blur(); },
    hideKeyboard() { root.inputMode = 'none'; },
    insertNode(node) { insertAtSelection(node); },
    commitPaste(requestId, nodes) { commitPaste(requestId, nodes); },
    resolveSessionLink(href, label) { resolveSessionLink(href, label); },
    setConfig(value) { applyConfig(value || {}); reportLayout(); },
  };
  new ResizeObserver(() => { reportLayout(); }).observe(root);
  render(config.document, false);
  post({ type: 'ready' });
})();
</script></body></html>`;
}
