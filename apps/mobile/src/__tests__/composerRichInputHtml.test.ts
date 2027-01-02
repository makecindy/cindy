// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import ts from 'typescript';
import { mergeMobileLocalSlashCommands } from '@/session/systemCard';
import { mergeMobileGoalCommand } from '@/session/desktopSlashCommands';
import { composerSlashInvocationName, detectComposerTrigger, filterSlashCommands } from '@/session/composerPalette';
import { composerDocumentProjectedText, mentionComposerNode, replaceComposerTextRange, slashCommandTextNode, textComposerDocument } from '@/session/composerDocument';
import { buildComposerRichInputHtml } from '@/session/composerRichInputHtml';
import { parseComposerWebMessage } from '@/session/composerRichInputProtocol';
import { createVoiceDraftTapTracker } from '@/session/voiceDraftTapToStop';

const pageTree = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function pageCallback(name: string, bindings: Record<string, unknown>, page = pageTree) {
  let initializer: ts.Expression | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(page) === name) initializer = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(page);
  if (!initializer) throw new Error('Missing production composer callback ' + name);
  const expression = ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
  const code = ts.transpileModule('const callback = ' + expression.getText(page), { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), code + '\nreturn callback;')(...Object.values(bindings));
}

it.each(['existing', 'new'])('offers every loaded skill in the %s task slash palette', (entry) => {
  const page = entry === 'existing' ? pageTree : ts.createSourceFile('new.tsx',
    readFileSync(resolve(process.cwd(), 'app/sessions/new.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const skills = Array.from({ length: 32 }, (_, i) => ({
    kind: 'agent-skill' as const,
    name: `review-${i}`,
    source: 'skill' as const,
  }));
  const visible = pageCallback('visibleSlashCommands', {
    canUseComposer: true,
    canUseSideChats: false,
    composerTrigger: detectComposerTrigger('/'),
    slashCommands: skills,
    filterSlashCommands,
    mergeMobileLocalSlashCommands,
    mergeMobileGoalCommand,
    t: (key: string) => key,
  }, page)();
  expect(visible.filter((command: { kind: string }) => command.kind === 'agent-skill'))
    .toEqual([...skills].sort((a, b) => a.name.localeCompare(b.name)));

});

it.each([false, true])('atomically applies a selected slash command while queue editing=%s', (editing) => {
  const apply = vi.fn(); const placeCaret = vi.fn(); const focus = vi.fn();
  const bindings = { pendingSkillSelectionRef: { current: null }, sessionId: 's1', draftRef: { current: '/he' },
    composerDocumentRef: { current: textComposerDocument('/he') }, queueEditingRef: { current: editing }, messageEditingRef: { current: null },
    composerInputRef: { current: { applyDocumentAndSetSelectionToEnd: placeCaret, focus } },
    applyComposerDocument: apply, composerSlashInvocationName, detectComposerTrigger, replaceComposerTextRange, slashCommandTextNode };
  pageCallback('selectSlashCommand', bindings)({ name: 'help', kind: 'agent-skill' });
  const document = apply.mock.calls[0][0];
  expect(document.nodes).toEqual([{ type: 'text', text: '/help', slashCommand: '/help' }, { type: 'text', text: ' ' }]);
  expect(apply.mock.calls[0][1]).toEqual(editing ? { persist: false } : undefined);
  expect(placeCaret).toHaveBeenCalledExactlyOnceWith(document);
  expect(focus).not.toHaveBeenCalled();
  expect(bindings.pendingSkillSelectionRef.current).toEqual({ name: 'help', sid: 's1' });
});

it.each([
  ['selectSlashCommand', '/', 'com', { name: 'compact', kind: 'agent-builtin' }, '/compact '],
  ['selectAtResource', 'read @', 'ses', { type: 'file', name: 'sessions.ts', relPath: 'src/sessions.ts' }, 'read @src/sessions.ts '],
])('%s keeps a quote that sits inside the trigger token', (handler, head, tail, item, expectedText) => {
  const apply = vi.fn();
  const quote = { type: 'quote' as const, quote: { text: 'quoted' } };
  pageCallback(handler, { pendingSkillSelectionRef: { current: null }, sessionId: 's1', draftRef: { current: head + tail },
    composerDocumentRef: { current: { version: 1, nodes: [{ type: 'text', text: head }, quote, { type: 'text', text: tail }] } },
    queueEditingRef: { current: false }, messageEditingRef: { current: null },
    composerInputRef: { current: { applyDocumentAndSetSelectionToEnd: vi.fn() } },
    applyComposerDocument: apply, composerSlashInvocationName, detectComposerTrigger, replaceComposerTextRange, slashCommandTextNode, mentionComposerNode })(item);
  const document = apply.mock.calls[0][0];
  expect(composerDocumentProjectedText(document)).toBe(expectedText);
  expect(document.nodes.at(-1)).toEqual(quote);
});

it.each([false, true])('stops dictation only on a tap of the overlay, not when a swipe starts there (native=%s)', (nativeComposerAvailable) => {
  const finish = vi.fn();
  const press = pageCallback('handleComposerInputPressIn', { voiceRecordingActiveRef: { current: true }, voiceState: 'listening', finishVoiceRecordingRef: { current: finish } });
  const deferred: Array<() => void> = [];
  const tracker = createVoiceDraftTapTracker(press, { defer: (run) => { deferred.push(run); } });
  const flush = () => { deferred.splice(0).forEach((run) => run()); };
  const at = (pageX: number, pageY: number) => ({ nativeEvent: { pageX, pageY, touches: [{}] } });
  const lifted = { nativeEvent: { touches: [] } };
  const voiceDraftTap = {
    onTouchStart: (event: ReturnType<typeof at>) => tracker.touchStart(event.nativeEvent.pageX, event.nativeEvent.pageY),
    onTouchMove: (event: ReturnType<typeof at>) => tracker.touchMove(event.nativeEvent.pageX, event.nativeEvent.pageY),
    onTouchEnd: () => tracker.touchEnd(),
    onTouchCancel: () => tracker.touchEnd(),
    onPress: () => tracker.press(),
  };
  const bindings = { React, voiceIsListening: true, usesNativeComposer: nativeComposerAvailable, Pressable: 'Pressable', ScrollView: 'ScrollView', View: 'View', Text: 'Text', VoiceMicWaveCaret: 'Caret',
    t: (key: string) => key, styles: {}, voiceDraftTap, voiceDraftScrollRef: {}, voiceDraftCaretFrame: { top: 0 },
    composerCardActive: true, composerInputScrollEnabled: false, voiceDraftShowsListeningPrompt: true, colors: { textPrimary: '#000' }, composerLayout: { input: { placeholder: 'Listening' } } };
  const overlay = pageCallback('renderComposerInputOverlay', bindings)();
  expect(overlay.props.accessibilityRole).toBe('button');

  overlay.props.onTouchStart(at(100, 400));
  expect(finish).not.toHaveBeenCalled();
  overlay.props.onTouchMove(at(100, 360));
  overlay.props.onTouchEnd(lifted);
  overlay.props.onPress();
  flush();
  expect(finish).not.toHaveBeenCalled();

  overlay.props.onTouchStart(at(100, 400));
  overlay.props.onTouchMove(at(100, 300));
  overlay.props.onTouchCancel();
  flush();
  overlay.props.onPress();
  expect(finish).toHaveBeenNthCalledWith(1, { focusInput: true });

  overlay.props.onTouchStart(at(100, 400));
  overlay.props.onTouchMove(at(103, 402));
  overlay.props.onTouchEnd(lifted);
  overlay.props.onPress();
  flush();
  expect(finish).toHaveBeenNthCalledWith(2, { focusInput: true });
  expect(pageCallback('renderComposerInputOverlay', { ...bindings, voiceIsListening: false })()).toBeNull();
});

describe('mobile composer rich input HTML', () => {

  const config = {
    accessibilityLabel: '输入消息',
    document: { version: 1, nodes: [{ type: 'quote', quote: { text: '<quoted>' } }] },
    editable: true,
    maxHeight: 264,
    placeholder: '发送消息',
    theme: {
      background: '#eee',
      border: '#aaa',
      chip: '#ddd',
      focus: '#555',
      placeholder: '#777',
      text: '#111',
      textSecondary: '#333',
    },
  } satisfies Parameters<typeof buildComposerRichInputHtml>[0];
  const html = buildComposerRichInputHtml(config);

  it('ships an offline contenteditable protocol with atom deletion and caret placement', () => {
    expect(html).toContain('max-height: min(var(--max-height), 100vh)');
    expect(html).toContain('overflow-y: auto');
    expect(html).toContain('root.scrollHeight');
    expect(html).not.toContain('height: 100vh;');
    expect(html).toContain('contentEditable');
    expect(html).toContain("event.key === 'Backspace'");
    expect(html).toContain('placeCaretAroundAtom(atom, event.clientX)');
    expect(html).toContain('placeCaretAroundAtom(atom, touch.clientX)');
    expect(html).not.toContain('drag-start');
    expect(html).not.toContain('touchmove');
    expect(html).toContain("compositionstart");
    expect(html).toContain("compositioncancel");
    expect(html).toContain("paste-images-start");
    expect(html).toContain('.slice(0, MAX_PASTED_IMAGE_COUNT)');
    expect(html).toContain('SUPPORTED_PASTED_IMAGE_MIME_TYPES.has(mimeType)');
    expect(html).toContain("post({ type: 'paste-image-failed', requestId, index })");
    expect(html).toContain("type: 'paste-text-request'");
    expect(html).toContain("document.createComment('cindy-paste:' + requestId)");
    expect(html).toContain('commitPaste(requestId, nodes)');
    expect(html).toContain('resolveSessionLink(href, label)');
    expect(html).toContain('setConfig(value)');
    expect(html).toContain("style.setProperty('--chip', config.theme.chip)");
    expect(html).not.toContain('https://');
  });

  it('counts selection prefixes without cloning or reading atom payloads', () => {
    const text = (nodeValue: string) => ({ nodeType: 3, nodeValue });
    const element = (tagName: string, childNodes: unknown[], atom = false) => ({
      nodeType: 1, tagName, childNodes, classList: { contains: (name: string) => atom && name === 'atom' },
      get dataset() { throw new Error('selection must not read semantic payloads'); },
    });
    const suffix = text('\u200B🙂尾');
    const root = element('DIV', [element('DIV', [text('前')]), element('SPAN', [], true), suffix]);
    const source = html.slice(html.indexOf('const prefixAt ='), html.indexOf('const reportSelection ='));
    const measure = (container: unknown, offset: number) => runInNewContext(
      source + '; prefixAt(container, offset);',
      { root, container, offset, CARET_ANCHOR: '\u200B', Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 } },
    );
    expect(measure(root, 1)).toEqual({ textLength: 2, atomCount: 0 });
    expect(measure(suffix, 3)).toEqual({ textLength: 4, atomCount: 1 });
    expect(source).not.toContain('cloneContents');
    const message = { type: 'selection', documentId: 7, before: measure(root, 1), through: measure(suffix, 3) };
    expect(JSON.stringify(message).length).toBeLessThan(160);
    expect(parseComposerWebMessage(JSON.stringify(message))).toEqual(message);
    expect(parseComposerWebMessage(JSON.stringify({ ...message, documentId: -1 }))).toBeNull();
    expect(parseComposerWebMessage(JSON.stringify({ ...message, before: { textLength: -1, atomCount: 0 } }))).toBeNull();
    const slashTail = text('b\u200B');
    const slash = element('SPAN', [text('/a'), element('BR', []), slashTail]);
    slash.classList.contains = (name) => name === 'slash';
    root.childNodes = [slash, text('尾')];
    expect(measure(slashTail, 0)).toEqual({ textLength: 2, atomCount: 0 });
    expect(measure(root, 1)).toEqual({ textLength: 4, atomCount: 0 });
  });

  it('submits one hardware Return or Command-Return without consuming software Return, edits or IME', () => {
    const hardwareConfig = { ...config, hardwareSubmitEnabled: true };
    const html = buildComposerRichInputHtml(hardwareConfig);
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const window = frame.contentWindow! as Window & typeof globalThis;
    window.document.documentElement.innerHTML = html;
    const submit = vi.fn();
    Object.assign(window, {
      ReactNativeWebView: { postMessage: (data: string) => {
        if (parseComposerWebMessage(data)?.type === 'hardware-submit') submit();
      } },
    });
    try {
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node,
        ResizeObserver: class { observe() {} },
        setTimeout: (callback: () => void, delay: number) => { if (delay === 0) callback(); },
      });
      const root = window.document.getElementById('editor')!;
      const composer = (window as unknown as { cindyComposer: { setConfig(config: object): void } }).cindyComposer;
      root.tabIndex = 0;
      root.focus();
      const press = (key: KeyboardEventInit = {}) => root.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ...key,
      }));
      for (const key of [{ code: '' }, { code: 'Unidentified' }, { shiftKey: true }, { altKey: true }, { ctrlKey: true },
        { isComposing: true }, { keyCode: 229 }, { key: 'a', code: 'KeyA' }]) {
        expect(press(key)).toBe(true);
      }
      root.dispatchEvent(new window.Event('compositionstart'));
      expect(press({ metaKey: true })).toBe(true);
      root.dispatchEvent(new window.Event('compositionend'));
      expect(submit).not.toHaveBeenCalled();
      expect(press()).toBe(false);
      expect(press({ repeat: true })).toBe(false);
      expect(submit).toHaveBeenCalledOnce();
      expect(press({ metaKey: true })).toBe(false);
      expect(submit).toHaveBeenCalledTimes(2);
      root.blur();
      expect(press()).toBe(true);
      root.focus();
      composer.setConfig({ hardwareSubmitEnabled: false });
      expect(press()).toBe(true);
      expect(submit).toHaveBeenCalledTimes(2);
    } finally {
      frame.remove();
    }
  });

  it('reports the caret again when it is focused without moving', () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const window = frame.contentWindow! as Window & typeof globalThis;
      const html = buildComposerRichInputHtml({ ...config, document: textComposerDocument('draft'), platform: 'android' });
      window.document.documentElement.innerHTML = html;
      const messages: Array<Record<string, unknown>> = [];
      Object.assign(window, { ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) } });
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node,
        ResizeObserver: class { observe() {} },
        setTimeout: vi.fn(),
      });
      const composer = (window as unknown as { cindyComposer: { focus(): void } }).cindyComposer;
      window.document.getElementById('editor')!.tabIndex = 0;
      composer.focus();
      messages.length = 0;
      composer.focus();
      expect(messages.filter(message => message.type === 'selection')).toMatchObject([{ before: { textLength: 5, atomCount: 0 } }]);
    } finally {
      frame.remove();
    }
  });

  it.each(['tap', 'focus', 'voice edit', 'dictated text'] as const)('hides the keyboard without giving up the focus until the next %s', next => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const window = frame.contentWindow! as Window & typeof globalThis;
      const html = buildComposerRichInputHtml({ ...config, platform: 'android' });
      window.document.documentElement.innerHTML = html;
      const messages: Array<Record<string, unknown>> = [];
      Object.assign(window, { ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) } });
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node,
        ResizeObserver: class { observe() {} },
        setTimeout: vi.fn(),
      });
      const composer = (window as unknown as { cindyComposer: {
        hideKeyboard(): void; focus(): void; applyDocument(value: object, focus: boolean, caret: object): void;
      } }).cindyComposer;
      const root = window.document.getElementById('editor')!;
      root.tabIndex = 0;
      root.focus();
      composer.hideKeyboard();
      expect(root.inputMode).toBe('none');
      expect(window.document.activeElement).toBe(root);
      if (next === 'tap') root.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      else if (next === 'focus') composer.focus();
      else composer.applyDocument(textComposerDocument('words'), next === 'voice edit', { nodeIndex: 0, offset: 5 });
      expect(root.inputMode).toBe(next === 'dictated text' ? 'none' : '');
      expect(messages.some(message => message.type === 'blur')).toBe(false);
    } finally {
      frame.remove();
    }
  });

  it.each(['android', 'ios'] as const)('deduplicates selection messages without losing edits or background snapshots on %s', (platform) => {
    const html = buildComposerRichInputHtml({ ...config, platform });
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const window = frame.contentWindow! as Window & typeof globalThis;
    window.document.documentElement.innerHTML = html;
    const messages: Array<Record<string, unknown>> = [];
    Object.assign(window, {
      ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) },
    });
    try {
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node,
        ResizeObserver: class { observe() {} },
        setTimeout: (callback: () => void, delay: number) => { if (delay === 0) callback(); },
      });
      const composer = (window as unknown as { cindyComposer: {
        applyDocument(value: unknown, focus: boolean, caret: unknown, id: number): void;
        snapshot(id: number): void;
        detachDraftForSend(id: number, expected: unknown): void;
        detachDraftAfterEdits(id: number, expected: unknown, documentId: number, revision: number, clickedAt: number): void;
      } }).cindyComposer;
      const root = window.document.getElementById('editor')!;
      const draft = { version: 1, nodes: [
        { type: 'text', text: '前文' }, { type: 'quote', quote: { text: '引用' } },
        { type: 'text', text: '尾文' },
      ] };
      composer.applyDocument(draft, false, null, 7);
      const selection = window.getSelection()!;
      const select = (start: Node, from: number, end = start, to = from) => {
        const range = window.document.createRange();
        range.setStart(start, from);
        range.setEnd(end, to);
        selection.removeAllRanges();
        selection.addRange(range);
        window.document.dispatchEvent(new window.Event('selectionchange'));
      };
      root.dispatchEvent(new window.Event('touchstart'));
      const tail = root.lastChild!;
      const prefixReads = vi.spyOn(root.firstChild!, 'nodeValue', 'get');
      messages.length = 0;
      select(tail, 1);
      expect(messages).toEqual([{ type: 'selection', documentId: 7,
        before: { textLength: 3, atomCount: 1 }, through: { textLength: 3, atomCount: 1 } }]);
      expect(prefixReads).toHaveBeenCalledTimes(1);
      for (let event = 0; event < 100; event++) window.document.dispatchEvent(new window.Event('selectionchange'));
      root.dispatchEvent(new window.Event('input'));
      expect(messages).toHaveLength(1);

      select(root, 1, tail, 2);
      expect(messages.at(-1)).toEqual({ type: 'selection', documentId: 7,
        before: { textLength: 2, atomCount: 0 }, through: { textLength: 4, atomCount: 1 } });
      select(tail, 1);
      messages.length = 0;
      tail.nodeValue = '改文';
      selection.collapse(tail, 1);
      root.dispatchEvent(new window.Event('input'));
      expect(messages.map(message => message.type)).toEqual(['change', 'selection']);
      expect(messages[1]).toMatchObject({ before: { textLength: 3, atomCount: 1 } });
      window.document.dispatchEvent(new window.Event('selectionchange'));
      expect(messages).toHaveLength(2);

      messages.length = 0;
      composer.snapshot(42);
      window.document.dispatchEvent(new window.Event('selectionchange'));
      expect(messages.map(message => message.type)).toEqual(['snapshot', 'selection']);
      expect(messages[0]).toMatchObject({ requestId: 42, documentId: 7,
        document: { ...draft, nodes: [...draft.nodes.slice(0, 2), { type: 'text', text: '改文' }] } });

      messages.length = 0;
      Object.defineProperty(window.document, 'hidden', { configurable: true, value: true });
      window.document.dispatchEvent(new window.Event('visibilitychange'));
      window.document.dispatchEvent(new window.Event('selectionchange'));
      expect(messages.map(message => message.type)).toEqual(['hidden-snapshot', 'selection']);
      expect(messages[0]).toMatchObject({ documentId: 7, pendingPaste: false,
        document: { ...draft, nodes: [...draft.nodes.slice(0, 2), { type: 'text', text: '改文' }] } });

      root.dispatchEvent(new window.Event('focus'));
      messages.length = 0;
      window.document.dispatchEvent(new window.Event('selectionchange'));
      expect(messages.map(message => message.type)).toEqual(['selection']);

      composer.applyDocument(draft, false, null, 8);
      root.dispatchEvent(new window.Event('touchstart'));
      messages.length = 0;
      select(root.lastChild!, 1);
      expect(messages).toEqual([{ type: 'selection', documentId: 8,
        before: { textLength: 3, atomCount: 1 }, through: { textLength: 3, atomCount: 1 } }]);

      const first = textComposerDocument('message A');
      const replacement = textComposerDocument('message B');
      composer.applyDocument(replacement, false, null, 9);
      composer.detachDraftForSend(43, first);
      expect(messages.at(-1)).toMatchObject({ requestId: 43, pendingPaste: true, document: replacement });
      composer.detachDraftForSend(44, replacement);
      expect(messages.at(-1)).toMatchObject({ requestId: 44, pendingPaste: false,
        document: textComposerDocument('') });
      composer.applyDocument(first, true, null, 10);
      const clickedAt = Date.now();
      const node = root.firstChild!;
      select(node, 'message A'.length);
      root.dispatchEvent(new window.InputEvent('beforeinput', { inputType: 'insertText' }));
      node.nodeValue = (node.nodeValue ?? '') + 'message B';
      root.dispatchEvent(new window.InputEvent('input', { inputType: 'insertText' }));
      composer.detachDraftAfterEdits(45, first, 10, 0, clickedAt);
      expect(messages.at(-1)).toMatchObject({ requestId: 45, pendingPaste: false, document: replacement });

      const chinese = textComposerDocument('甲');
      composer.applyDocument(chinese, true, null, 11);
      const composingNode = root.firstChild!;
      select(composingNode, 1);
      root.dispatchEvent(new window.Event('compositionstart'));
      root.dispatchEvent(new window.InputEvent('beforeinput', { inputType: 'insertCompositionText' }));
      composingNode.nodeValue = '甲nihao';
      root.dispatchEvent(new window.InputEvent('input', { inputType: 'insertCompositionText' }));
      composer.detachDraftAfterEdits(46, chinese, 11, 0, clickedAt);
      expect(root.textContent).toBe('甲nihao');
      select(composingNode, 1, composingNode, 6);
      root.dispatchEvent(new window.InputEvent('beforeinput', { inputType: 'insertCompositionText' }));
      composingNode.nodeValue = '甲你好';
      root.dispatchEvent(new window.InputEvent('input', { inputType: 'insertCompositionText' }));
      root.dispatchEvent(new window.Event('compositionend'));
      expect(messages).toContainEqual(expect.objectContaining({
        requestId: 46, pendingPaste: false, document: textComposerDocument('你好'),
      }));
    } finally {
      window.close();
      frame.remove();
    }
  });

  it.each(['late-change', 'active-composition', 'refocus-compositionend', 'delayed-compositionend', 'missing-compositionend', 'settle-before-capture', 'next-composition', 'cleared-continuation'] as const)(
    'captures the original send and preserves the newest editor state for %s', (scenario) => {
      const first = textComposerDocument('甲');
      const html = buildComposerRichInputHtml({ ...config, platform: 'ios', document: first });
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      const window = frame.contentWindow! as Window & typeof globalThis;
      window.document.documentElement.innerHTML = html;
      const messages: Array<{ requestId?: number; document?: unknown; sendDocument?: unknown; sendRevision?: number; pendingPaste?: boolean }> = [];
      const tasks: Array<() => void> = [];
      const deadlines: Array<() => void> = [];
      let now = 100;
      Object.assign(window, { ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) } });
      try {
        runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
          window, document: window.document, Node: window.Node, Date: { now: () => now },
          ResizeObserver: class { observe() {} },
          setTimeout: (callback: () => void, delay: number) => (delay === 0 ? tasks : deadlines).push(callback),
        });
        const root = window.document.getElementById('editor')!;
        const composer = (window as unknown as { cindyComposer: {
          captureDraftForSend?(id: number, clickedAt: number): void;
          detachDraftAfterEdits(id: number, expected: unknown, documentId: number, revision: number, clickedAt: number): void;
        } }).cindyComposer;
        root.tabIndex = 0;
        root.focus();
        const edit = (value: string, offset: number, inputType = 'insertText') => {
          window.getSelection()!.collapse(root.firstChild!, offset);
          root.dispatchEvent(new window.InputEvent('beforeinput', { inputType }));
          root.firstChild!.nodeValue = value;
          root.dispatchEvent(new window.InputEvent('input', { inputType }));
        };
        const tick = () => tasks.splice(0).forEach(task => task());
        const composition = (part: 'start' | 'end') => root.dispatchEvent(new window.Event('composition' + part));
        root.addEventListener('blur', () => {
          if (scenario === 'active-composition') composition('end');
          if (scenario === 'active-composition' || scenario === 'missing-compositionend') {
            edit('甲你好', 1, 'insertCompositionText');
          }
        });
        if (scenario === 'active-composition' || scenario === 'refocus-compositionend' || scenario === 'delayed-compositionend'
          || scenario === 'missing-compositionend' || scenario === 'settle-before-capture') {
          composition('start');
          edit('甲nihao', 1, 'insertCompositionText');
        } else {
          edit('甲末', 1);
        }
        const clickTime = ++now;
        if (scenario === 'settle-before-capture') {
          ++now;
          composition('end');
          edit('甲你好', 1, 'insertCompositionText');
          tick();
        }
        if (scenario === 'next-composition' || scenario === 'cleared-continuation') {
          ++now;
          window.getSelection()!.collapse(root.firstChild!, 2);
          composition('start');
          edit('甲末ni', 2, 'insertCompositionText');
        }
        const refocused = vi.fn();
        root.addEventListener('focus', refocused);
        composer.captureDraftForSend?.(33, clickTime);
        tick();
        if (scenario === 'refocus-compositionend') {
          expect(messages.find(message => message.requestId === 33)).toBeUndefined();
          expect(refocused).toHaveBeenCalledOnce();
          now += 50;
          edit('甲', 1, 'deleteCompositionText');
          now += 52;
          edit('甲你好', 1, 'insertFromComposition');
          composition('end');
          tick();
        }
        if (scenario === 'delayed-compositionend') {
          expect(messages.find(message => message.requestId === 33)).toBeUndefined();
          expect(window.document.activeElement).toBe(root);
          now += 60;
          edit('甲', 1, 'deleteCompositionText');
          now += 240;
          edit('甲你好', 1, 'insertFromComposition');
          now += 55;
          composition('end');
          tick();
        }
        if (scenario === 'missing-compositionend') {
          deadlines.splice(0).forEach(finish => finish());
          expect(messages.find(message => message.requestId === 33)).toMatchObject({
            pendingPaste: true, document: textComposerDocument('甲你好'),
          });
          expect(root.textContent).toBe('甲你好');
          return;
        }
        const captured = messages.find(message => message.requestId === 33);
        const sent = captured?.sendDocument ?? first;
        const boundaryRevision = captured?.sendRevision ?? 0;
        composer.detachDraftAfterEdits(34, sent, 0, boundaryRevision, clickTime);
        if (scenario === 'next-composition' || scenario === 'cleared-continuation') {
          expect(root.textContent).toBe('甲末ni');
          root.firstChild!.nodeValue = scenario === 'next-composition' ? '甲末你' : '甲末';
          composition('end');
          tick();
        }
        const detached = messages.find(message => message.requestId === 34);
        expect(detached).toMatchObject({ pendingPaste: false,
          document: textComposerDocument(scenario === 'next-composition' ? '你' : '') });
        expect(sent).toEqual(textComposerDocument(scenario === 'late-change' || scenario === 'next-composition'
          || scenario === 'cleared-continuation' ? '甲末' : '甲你好'));
        expect(messages.filter(message => message.requestId === 34)).toHaveLength(1);
      } finally {
        frame.remove();
      }
    },
  );

  it.each([1, 65])('keeps two sends in the same WebView with %i edits after the second click', (continuationEdits) => {
    const html = buildComposerRichInputHtml({ ...config, platform: 'ios', document: textComposerDocument('a') });
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const window = frame.contentWindow! as Window & typeof globalThis;
    window.document.documentElement.innerHTML = html;
    const snapshots: Array<{
      requestId: number; document: unknown; editRevision: number; sendDocument?: unknown; sendRevision?: number; pendingPaste: boolean;
    }> = [];
    let now = 100;
    Object.assign(window, { ReactNativeWebView: { postMessage: (data: string) => {
      const message = JSON.parse(data);
      if (message.type === 'snapshot') snapshots.push(message);
    } } });
    try {
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node, Date: { now: () => now },
        ResizeObserver: class { observe() {} },
      });
      const root = window.document.getElementById('editor')!;
      const composer = (window as unknown as { cindyComposer: {
        captureDraftForSend(id: number, clickedAt: number): void;
        detachDraftAfterEdits(id: number, expected: unknown, documentId: number, revision: number, clickedAt: number): void;
      } }).cindyComposer;
      const edit = (text: string, offset: number) => {
        now++;
        window.getSelection()!.collapse(root.firstChild!, offset);
        root.dispatchEvent(new window.InputEvent('beforeinput', { inputType: 'insertText' }));
        root.firstChild!.nodeValue = text;
        root.dispatchEvent(new window.InputEvent('input', { inputType: 'insertText' }));
      };

      edit('A', 0);
      const firstClick = ++now;
      composer.captureDraftForSend(41, firstClick);
      expect(snapshots.at(-1)).toMatchObject({ requestId: 41, sendRevision: 1, editRevision: 1,
        pendingPaste: false, sendDocument: textComposerDocument('A') });
      edit('AB', 1);
      composer.detachDraftAfterEdits(42, textComposerDocument('A'), 0, 1, firstClick);
      expect(snapshots.at(-1)).toMatchObject({ requestId: 42, editRevision: 3,
        pendingPaste: false, document: textComposerDocument('B') });

      const secondClick = ++now;
      for (let index = 0; index < continuationEdits; index++) edit('B' + 'C'.repeat(index + 1), index + 1);
      composer.captureDraftForSend(43, secondClick);
      const current = textComposerDocument('B' + 'C'.repeat(continuationEdits));
      if (continuationEdits > 1) {
        expect(snapshots.at(-1)).toMatchObject({ requestId: 43, editRevision: 68,
          pendingPaste: true, document: current });
        return;
      }
      expect(snapshots.at(-1)).toMatchObject({ requestId: 43, sendRevision: 3, editRevision: 4,
        pendingPaste: false, sendDocument: textComposerDocument('B'), document: current });
      composer.detachDraftAfterEdits(44, textComposerDocument('B'), 0, 3, secondClick);
      expect(snapshots.at(-1)).toMatchObject({ requestId: 44, editRevision: 5,
        pendingPaste: false, document: textComposerDocument('C') });
      edit('C edited', 1);
      composer.captureDraftForSend(45, ++now);
      expect(snapshots.at(-1)).toMatchObject({ requestId: 45, sendRevision: 6, editRevision: 6,
        pendingPaste: false, document: textComposerDocument('C edited') });
      expect(snapshots.map(snapshot => snapshot.requestId)).toEqual([41, 42, 43, 44, 45]);
    } finally {
      frame.remove();
    }
  });

  it.each(['detached', 'expired', 'cancelled'] as const)('reconciles the DOM when a detach is %s', (state) => {
    const first = textComposerDocument('A');
    const latest = textComposerDocument('B');
    const html = buildComposerRichInputHtml({ ...config, platform: 'ios', document: first });
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const window = frame.contentWindow! as Window & typeof globalThis;
    window.document.documentElement.innerHTML = html;
    const messages: unknown[] = [];
    let now = 100;
    Object.assign(window, { ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) } });
    try {
      runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node, Date: { now: () => now },
        ResizeObserver: class { observe() {} },
        setTimeout: () => {},
      });
      const root = window.document.getElementById('editor')!;
      const composer = (window as unknown as { cindyComposer: {
        detachDraftAfterEdits(id: number, expected: unknown, documentId: number, revision: number, clickedAt: number, expiresAt: number): void;
        reconcileDraftDetach(id: number, documentId: number): void;
        captureDraftForSend(id: number, clickedAt: number): void;
      } }).cindyComposer;
      if (state === 'expired') now = 200;
      if (state === 'cancelled') {
        root.dispatchEvent(new window.Event('compositionstart'));
      }
      composer.detachDraftAfterEdits(21, first, 0, 0, 100, 200);
      if (state === 'detached') {
        root.textContent = 'B';
        root.dispatchEvent(new window.Event('input'));
      }
      composer.reconcileDraftDetach(21, 0);
      expect(messages.at(-1)).toMatchObject({
        type: 'snapshot', requestId: 21, document: state === 'detached' ? latest : first,
        pendingPaste: state !== 'detached',
      });
      if (state === 'cancelled') {
        root.dispatchEvent(new window.Event('compositionend'));
        composer.detachDraftAfterEdits(21, first, 0, 0, 100, 200);
        expect(messages.at(-1)).toMatchObject({ requestId: 21, document: first, pendingPaste: true });
      }
      composer.captureDraftForSend(22, ++now);
      const capture = messages.at(-1);
      expect(capture).toMatchObject({ type: 'snapshot', requestId: 22, document: state === 'detached' ? latest : first });
      if (state === 'detached') expect(capture).toHaveProperty('detachedRequestId', 21);
      else expect(capture).not.toHaveProperty('detachedRequestId');
    } finally {
      frame.remove();
    }
  });

  it('initializes on the Android WebView 85 API baseline', () => {
    const legacyHtml = buildComposerRichInputHtml({
      accessibilityLabel: '输入消息',
      document: { version: 1, nodes: [{ type: 'text', text: 'hello' }] },
      editable: true,
      maxHeight: 264,
      platform: 'android',
      placeholder: '发送消息',
      theme: {
        background: '#eee',
        border: '#aaa',
        chip: '#ddd',
        focus: '#555',
        placeholder: '#777',
        text: '#111',
        textSecondary: '#333',
      },
    });
    const script = legacyHtml.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
    expect(script).toBeTruthy();

    const messages: unknown[] = [];
    const listeners = new Map<string, (...args: unknown[]) => void>();
    type StubNode = {
      classList?: { contains(value: string): boolean };
      className?: string;
      contentEditable?: string;
      dataset?: Record<string, string>;
      readonly nextSibling: StubNode | null;
      nodeType: number;
      nodeValue?: string;
      parentNode: StubParent | null;
      remove(): void;
      setAttribute?: () => void;
      tabIndex?: number;
      tagName?: string;
      textContent?: string;
    };
    type StubParent = {
      appendChild(node: StubNode | StubParent): StubNode | StubParent;
      childNodes: StubNode[];
      insertBefore(node: StubNode, reference: StubNode | null): StubNode;
    };
    type StubRange = {
      collapse(): void;
      deleteContents(): void;
      insertNode(node: StubNode | StubParent): void;
      selectNodeContents(): void;
      setStart(node: StubNode, offset: number): void;
      setStartAfter(node: StubNode): void;
      startNode: StubNode | null;
      startOffset: number;
    };
    const detach = (node: StubNode) => {
      const parent = node.parentNode;
      const index = parent?.childNodes.indexOf(node) ?? -1;
      if (parent && index >= 0) parent.childNodes.splice(index, 1);
      node.parentNode = null;
    };
    const insertBefore = (
      parent: StubParent,
      node: StubNode,
      reference: StubNode | null,
    ) => {
      detach(node);
      const index = reference ? parent.childNodes.indexOf(reference) : -1;
      if (index >= 0) parent.childNodes.splice(index, 0, node);
      else parent.childNodes.push(node);
      node.parentNode = parent;
      return node;
    };
    const createNode = (nodeType: number, nodeValue?: string): StubNode => {
      const node: StubNode = {
        get nextSibling() {
          const parent = node.parentNode;
          const index = parent?.childNodes.indexOf(node) ?? -1;
          return parent && index >= 0 ? parent.childNodes[index + 1] || null : null;
        },
        nodeType,
        nodeValue,
        parentNode: null,
        remove() {
          detach(node);
        },
      };
      return node;
    };
    const createFragment = (): StubParent => {
      const fragment: StubParent = {
        appendChild(node) {
          if (!('nodeType' in node)) throw new Error('Nested fragments are not supported');
          return insertBefore(fragment, node, null);
        },
        childNodes: [],
        insertBefore(node, reference) {
          return insertBefore(fragment, node, reference);
        },
      };
      return fragment;
    };
    const children: StubNode[] = [];
    const root = {
      addEventListener(type: string, listener: (...args: unknown[]) => void) {
        listeners.set(type, listener);
      },
      appendChild(node: StubNode | StubParent) {
        if ('nodeType' in node) return insertBefore(root, node, null);
        [...node.childNodes].forEach((child) => insertBefore(root, child, null));
        return node;
      },
      childNodes: children,
      contentEditable: 'false',
      contains(node: unknown) {
        return children.includes(node as StubNode);
      },
      dataset: {} as Record<string, string>,
      get firstChild() {
        return children[0] || null;
      },
      focus() {},
      insertBefore(node: StubNode, reference: StubNode | null) {
        return insertBefore(root, node, reference);
      },
      get lastChild() {
        return children[children.length - 1] || null;
      },
      removeChild(node: StubNode) {
        detach(node);
        return node;
      },
      clientHeight: 264,
      scrollHeight: 0,
      scrollTop: 0,
      setAttribute() {},
      style: {
        paddingBottom: '',
        paddingTop: '',
        setProperty() {},
      },
    };
    const staleNode = createNode(1);
    staleNode.parentNode = root;
    children.push(staleNode);
    let activeRange: StubRange | null = null;
    const createRange = (): StubRange => ({
      collapse() {},
      deleteContents() {},
      insertNode(node) {
        const reference = this.startNode?.nextSibling || null;
        if ('nodeType' in node) root.insertBefore(node, reference);
        else [...node.childNodes].forEach((child) => root.insertBefore(child, reference));
      },
      selectNodeContents() {},
      setStart(node, offset) {
        this.startNode = node;
        this.startOffset = offset;
      },
      setStartAfter(node) {
        this.startNode = node;
        this.startOffset = 1;
      },
      startNode: null,
      startOffset: 0,
    });
    const selection = {
      anchorNode: null as StubNode | null,
      anchorOffset: 0,
      addRange(range: StubRange) {
        activeRange = range;
        this.anchorNode = range.startNode;
        this.anchorOffset = range.startOffset;
      },
      getRangeAt() {
        if (!activeRange) throw new Error('No active range');
        return activeRange;
      },
      get rangeCount() {
        return activeRange ? 1 : 0;
      },
      removeAllRanges() {
        activeRange = null;
        this.anchorNode = null;
        this.anchorOffset = 0;
      },
    };
    const documentStub = {
      addEventListener() {},
      createComment(value: string) {
        return createNode(8, value);
      },
      createDocumentFragment() {
        return createFragment();
      },
      createElement(tagName: string) {
        const element = createNode(1);
        element.className = '';
        element.classList = {
          contains(value: string) {
            return element.className?.split(/\s+/).includes(value) === true;
          },
        };
        element.contentEditable = '';
        element.dataset = {};
        element.setAttribute = () => {};
        element.tabIndex = 0;
        element.tagName = tagName.toUpperCase();
        element.textContent = '';
        return element;
      },
      createRange,
      createTextNode(value: string) {
        return createNode(3, value);
      },
      documentElement: {
        style: {
          setProperty() {},
        },
      },
      getElementById() {
        return root;
      },
    };
    const windowStub: {
      ReactNativeWebView: { postMessage(payload: string): void };
      cindyComposer?: {
        applyDocument(value: unknown, focusAfter?: boolean, caret?: { nodeIndex: number; offset: number }): void;
        commitPaste(requestId: string, nodes: unknown[]): void;
        snapshot(requestId: number): void;
        setConfig(value: { maxHeight: number }): void;
      };
      getSelection(): typeof selection;
    } = {
      ReactNativeWebView: {
        postMessage(payload: string) {
          messages.push(JSON.parse(payload));
        },
      },
      getSelection() {
        return selection;
      },
    };

    let onResize = () => {};
    runInNewContext(
      `Array.prototype.flatMap = undefined;\n${script}`,
      {
        document: documentStub,
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
        ResizeObserver: class {
          constructor(callback: () => void) { onResize = callback; }
          observe() {}
        },
        window: windowStub,
      },
    );
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ nodeType: 3, nodeValue: 'hello' });
    expect(messages).toContainEqual({ type: 'ready' });
    let measurements = 0;
    let measuredHeight = 500;
    Object.defineProperty(root, 'scrollHeight', {
      get() { measurements += 1; return measuredHeight; },
      set(value) { measuredHeight = value; },
    });
    const beforeResize = messages.length;
    for (let frame = 0; frame < 100; frame += 1) onResize();
    expect(measurements).toBe(100);
    expect(messages.slice(beforeResize)).toEqual([
      { type: 'height', height: 264 },
      { type: 'scroll-edge', atTop: true, atBottom: false },
    ]);
    const beforeScroll = messages.length;
    root.scrollTop = 120;
    listeners.get('scroll')?.();
    root.scrollTop = 236;
    listeners.get('scroll')?.();
    listeners.get('scroll')?.();
    expect(messages.slice(beforeScroll)).toEqual([
      { type: 'scroll-edge', atTop: false, atBottom: false },
      { type: 'scroll-edge', atTop: false, atBottom: true },
    ]);
    const beforeReplace = messages.length;
    root.scrollTop = 0;
    windowStub.cindyComposer?.applyDocument({ version: 1, nodes: [{ type: 'text', text: 'replaced' }] }, false);
    expect(messages.slice(beforeReplace)).toContainEqual({ type: 'scroll-edge', atTop: true, atBottom: false });
    windowStub.cindyComposer?.setConfig({ maxHeight: 400 });
    expect(messages.at(-1)).toEqual({ type: 'height', height: 400 });
    root.scrollHeight = 80;
    root.scrollTop = 0;
    const beforeContentShrink = messages.length;
    onResize();
    onResize();
    expect(messages.slice(beforeContentShrink)).toEqual([
      { type: 'height', height: 80 },
      { type: 'scroll-edge', atTop: true, atBottom: true },
    ]);
    children[0].nodeValue = 'hello world';
    listeners.get('input')?.();
    expect(messages).toContainEqual({
      type: 'change',
      document: { version: 1, nodes: [{ type: 'text', text: 'hello world' }] },
    });

    listeners.get('compositionstart')?.();
    children[0].nodeValue = 'hello world composing';
    listeners.get('input')?.();
    expect(messages).toContainEqual({
      type: 'change',
      document: { version: 1, nodes: [{ type: 'text', text: 'hello world composing' }] },
    });
    windowStub.cindyComposer?.applyDocument({
      version: 1,
      nodes: [{ type: 'text', text: 'hello world' }],
    }, true);
    children[0].nodeValue = 'hello world after chip';
    listeners.get('input')?.();
    expect(messages).toContainEqual({
      type: 'change',
      document: { version: 1, nodes: [{ type: 'text', text: 'hello world after chip' }] },
    });
    windowStub.cindyComposer?.applyDocument({
      version: 1,
      nodes: [{ type: 'text', text: 'hello world' }],
    }, true);

    children[0].nodeValue = 'draft flushed on blur';
    const beforeBlur = messages.length;
    listeners.get('blur')?.();
    expect(messages.slice(beforeBlur)).toEqual([
      {
        type: 'change',
        document: { version: 1, nodes: [{ type: 'text', text: 'draft flushed on blur' }] },
      },
      { type: 'blur' },
    ]);

    listeners.get('compositionstart')?.();
    children[0].nodeValue = '자동완성 껐';
    windowStub.cindyComposer?.snapshot(77);
    expect(messages.at(-1)).toMatchObject({ type: 'snapshot', requestId: 77, documentId: 0,
      document: textComposerDocument('자동완성 껐'), pendingPaste: false });
    expect(children[0].nodeValue).toBe('자동완성 껐');
    children[0].nodeValue = '자동완성 껐는데';
    listeners.get('input')?.();
    expect(messages.at(-1)).toEqual({ type: 'change', document: textComposerDocument('자동완성 껐는데') });

    for (const completion of ['compositionend', 'compositioncancel']) {
      for (const blurFirst of [false, true]) {
        windowStub.cindyComposer?.applyDocument({
          version: 1,
          nodes: [{ type: 'text', text: '草稿' }],
        }, true);
        const beforeComposition = messages.length;
        listeners.get('compositionstart')?.();
        children[0].nodeValue = '草稿候选';
        listeners.get('input')?.();
        const preedit = { type: 'change', document: textComposerDocument('草稿候选') };
        expect(messages.slice(beforeComposition)).toEqual([preedit]);
        if (blurFirst) {
          listeners.get('blur')?.();
          expect(messages.slice(beforeComposition)).toEqual([preedit, { type: 'blur' }]);
          expect(children[0].nodeValue).toBe('草稿候选');
        }

        const finalText = completion === 'compositionend' ? '草稿完成' : '草稿';
        children[0].nodeValue = finalText;
        listeners.get(completion)?.();
        listeners.get('input')?.();
        if (!blurFirst) listeners.get('blur')?.();
        const changes = [{
          type: 'change',
          document: { version: 1, nodes: [{ type: 'text', text: finalText }] },
        }];
        expect(messages.slice(beforeComposition)).toEqual(blurFirst
          ? [preedit, { type: 'blur' }, ...changes]
          : [preedit, ...changes, { type: 'blur' }]);

        listeners.get('focus')?.();
        children[0].nodeValue = `${finalText}继续编辑`;
        listeners.get('input')?.();
        expect(messages.at(-1)).toEqual({
          type: 'change',
          document: { version: 1, nodes: [{ type: 'text', text: `${finalText}继续编辑` }] },
        });
      }
    }
    windowStub.cindyComposer?.applyDocument({
      version: 1,
      nodes: [{ type: 'text', text: 'hello world' }],
    }, true);

    const pasteRange = createRange();
    pasteRange.setStart(children[0], String(children[0].nodeValue).length);
    selection.addRange(pasteRange);
    listeners.get('paste')?.({
      clipboardData: {
        getData: () => ' pasted',
        items: [],
      },
      preventDefault() {},
    });
    expect(messages).toContainEqual({
      type: 'paste-text-request',
      requestId: '1',
      text: ' pasted',
    });
    windowStub.cindyComposer?.commitPaste('1', [
      { type: 'text', text: ' pasted' },
      { type: 'pasted-text', text: 'full pasted text', display: 'Pasted text' },
    ]);
    expect(children).toHaveLength(4);
    expect(children[1]).toMatchObject({ nodeType: 3, nodeValue: ' pasted' });
    expect(children[2]).toMatchObject({ className: 'atom', nodeType: 1 });
    expect(children[3]).toMatchObject({ nodeType: 3, nodeValue: '\u200B' });
    expect(selection.anchorNode).toBe(children[3]);
    expect(selection.anchorOffset).toBe(1);
    expect(messages).toContainEqual({
      type: 'change',
      document: {
        version: 1,
        nodes: [
          { type: 'text', text: 'hello world pasted' },
          { type: 'pasted-text', text: 'full pasted text', display: 'Pasted text' },
        ],
      },
    });
    expect(legacyHtml).not.toContain('replaceChildren');
    for (const finish of ['commit', 'replace-document']) {
      windowStub.cindyComposer?.applyDocument({
        version: 1,
        nodes: [{ type: 'text', text: 'hello world' }],
      }, true);
      const selectedPasteRange = createRange();
      selectedPasteRange.setStart(children[0], 5);
      selectedPasteRange.deleteContents = () => { children[0].nodeValue = 'hello'; };
      selection.addRange(selectedPasteRange);
      const beforePaste = messages.length;
      listeners.get('paste')?.({
        clipboardData: { getData: () => ' replacement', items: [] },
        preventDefault() {},
      });
      const requestId = finish === 'commit' ? '2' : '3';
      const pasteRequest = { type: 'paste-text-request', requestId, text: ' replacement' };
      expect(children[0].nodeValue).toBe('hello');
      listeners.get('blur')?.();
      expect(messages.slice(beforePaste)).toEqual([pasteRequest, { type: 'blur' }]);

      if (finish === 'commit') {
        windowStub.cindyComposer?.commitPaste(requestId, [{ type: 'text', text: ' replacement' }]);
        expect(messages.slice(beforePaste)).toEqual([
          pasteRequest,
          { type: 'blur' },
          {
            type: 'change',
            document: { version: 1, nodes: [{ type: 'text', text: 'hello replacement' }] },
          },
        ]);
      } else {
        windowStub.cindyComposer?.applyDocument({
          version: 1,
          nodes: [{ type: 'text', text: 'new draft' }],
        }, true);
        children[0].nodeValue = 'new draft edited';
        const beforeNewBlur = messages.length;
        listeners.get('blur')?.();
        expect(messages.slice(beforeNewBlur)).toEqual([
          {
            type: 'change',
            document: { version: 1, nodes: [{ type: 'text', text: 'new draft edited' }] },
          },
          { type: 'blur' },
        ]);
        const beforeLatePaste = messages.length;
        windowStub.cindyComposer?.commitPaste(requestId, [{ type: 'text', text: ' replacement' }]);
        expect(messages).toHaveLength(beforeLatePaste);
        expect(children[0].nodeValue).toBe('new draft edited');
      }
    }
    windowStub.cindyComposer?.applyDocument({
      version: 1,
      nodes: [
        { type: 'pasted-text', text: 'long raw text', display: 'chip' },
        { type: 'text', text: 'dictated suffix' },
      ],
    }, true, { nodeIndex: 1, offset: 8 });
    expect(selection.anchorNode).toBe(children[2]);
    expect(selection.anchorOffset).toBe(8);
    let focusCalls = 0;
    root.focus = () => { focusCalls += 1; };
    const dictated = {
      version: 1,
      nodes: [{ type: 'text', text: 'dictated text' }],
    };
    selection.removeAllRanges();
    windowStub.cindyComposer?.applyDocument(dictated, false, { nodeIndex: 0, offset: 4 });
    expect(selection.anchorNode).toBeNull();
    Object.assign(documentStub, { activeElement: root });
    windowStub.cindyComposer?.applyDocument(dictated, false, { nodeIndex: 0, offset: 4 });
    expect(selection.anchorNode).toBe(children[0]);
    expect(selection.anchorOffset).toBe(4);
    expect(focusCalls).toBe(0);
    windowStub.cindyComposer?.applyDocument({
      version: 1,
      nodes: [{ type: 'text', text: 'draft' }, { type: 'quote', quote: { text: 'quoted' } }],
    }, false, { nodeIndex: 2, offset: 0 });
    expect(children).toHaveLength(3);
    expect(selection.anchorNode).toBe(children[2]);
    expect(legacyHtml).not.toContain('.flatMap(');
  });

  it.each(['android', 'ios'] as const)('replaces a selection only after a usable clipboard reply on %s', (platform) => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const window = frame.contentWindow! as Window & typeof globalThis;
    const source = buildComposerRichInputHtml({ ...config, platform });
    window.document.documentElement.innerHTML = source;
    const messages: Array<Record<string, unknown>> = [];
    Object.assign(window, {
      ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) },
    });
    try {
      runInNewContext(source.match(/<script>([\s\S]*?)<\/script>/i)![1], {
        window, document: window.document, Node: window.Node,
        ResizeObserver: class { observe() {} },
      });
      const composer = (window as unknown as { cindyComposer: {
        applyDocument(value: unknown, focus: boolean, caret: unknown, id: number): void;
        commitPaste(id: string, nodes: unknown[]): void;
        snapshot(id: number): void;
      } }).cindyComposer;
      const editor = window.document.getElementById('editor')!;
      const selection = window.getSelection()!;
      const draft = { version: 1, nodes: [
        { type: 'text', text: '前文' }, { type: 'quote', quote: { text: '引用' } },
        { type: 'text', text: '尾文' },
      ] };
      const paste = (collapsed = false) => {
        composer.applyDocument(draft, false, null, 7);
        const range = window.document.createRange();
        range.setStart(editor.firstChild!, 1);
        if (collapsed) range.collapse(true);
        else range.setEnd(editor.lastChild!, 1);
        selection.removeAllRanges();
        selection.addRange(range);
        messages.length = 0;
        const event = new window.Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', { value: { items: [], getData: () => '' } });
        editor.dispatchEvent(event);
        const request = messages.find(message => message.type === 'paste-text-request');
        expect(request).toEqual({ type: 'paste-text-request', requestId: expect.any(String) });
        return String(request!.requestId);
      };
      const snapshot = () => {
        composer.snapshot(13);
        return messages.at(-1);
      };
      const failed = paste();
      editor.dispatchEvent(new window.Event('blur'));
      composer.commitPaste(failed, []);
      expect(snapshot()).toMatchObject({ pendingPaste: false, document: draft });
      expect(messages.some(message => message.type === 'change')).toBe(false);

      const accepted = paste();
      expect(snapshot()).toMatchObject({ pendingPaste: true, document: draft });
      const replacement = textComposerDocument('替换').nodes;
      composer.commitPaste(accepted, replacement);
      expect(snapshot()).toMatchObject({ pendingPaste: false, document: textComposerDocument('前替换文') });

      const late = paste();
      (editor.firstChild as Text).insertData(2, '新');
      editor.dispatchEvent(new window.Event('input'));
      composer.commitPaste(late, replacement);
      expect(snapshot()).toMatchObject({ pendingPaste: false, document: {
        ...draft, nodes: [{ type: 'text', text: '前文新' }, ...draft.nodes.slice(1)],
      } });

      const atCaret = paste(true);
      (selection.anchorNode as Text).insertData(selection.anchorOffset, '新');
      editor.dispatchEvent(new window.Event('input'));
      composer.commitPaste(atCaret, []);
      expect(snapshot()).toMatchObject({ pendingPaste: false, document: {
        ...draft, nodes: [{ type: 'text', text: '前新文' }, ...draft.nodes.slice(1)],
      } });

      const stale = paste();
      const fresh = textComposerDocument('另一份草稿');
      composer.applyDocument(fresh, false, null, 8);
      composer.commitPaste(stale, replacement);
      expect(snapshot()).toMatchObject({ documentId: 8, pendingPaste: false, document: fresh });
    } finally {
      window.close();
      frame.remove();
    }
  });

  it('uses the shared compact pill geometry for atoms and slash decorations', () => {
    expect(html).toContain('padding: 2px 8px');
    expect(html).toContain('margin-right: 6px');
    expect(html).toContain('border-radius: 9999px');
    expect(html).toContain('font-size: 12px');
    expect(html).toContain('line-height: 20px');
    expect(html).toContain('position: relative; top: -1px');
    expect(html).toContain('vertical-align: middle');
    expect(html).not.toContain('vertical-align: -7px');
    expect(html).not.toContain('border-radius: 4px');
  });

  it('does not apply the iOS optical offset to Android rich input', () => {
    const androidHtml = buildComposerRichInputHtml({
      accessibilityLabel: '输入消息',
      document: { version: 1, nodes: [] },
      editable: true,
      maxHeight: 264,
      platform: 'android',
      placeholder: '发送消息',
      theme: {
        background: '#eee',
        border: '#aaa',
        chip: '#ddd',
        focus: '#555',
        placeholder: '#777',
        text: '#111',
        textSecondary: '#333',
      },
    });
    expect(androidHtml).toContain('padding: 3px 4px 3px;');
    expect(androidHtml).not.toContain('padding: 6px 4px 0px;');
  });

  it('keeps the WebKit caret in an editable text anchor after every atom', () => {
    expect(html).toContain("const CARET_ANCHOR = '\\u200B'");
    expect(html).toContain('return node.type === \'text\' ? [element] : [element, makeCaretAnchor()]');
    expect(html).toContain("String(child.nodeValue || '').split(CARET_ANCHOR).join('')");
    expect(html).toContain('setCaretAfter(inserted[inserted.length - 1], current)');
    expect(html).toContain('if (isCaretAnchor(container))');
    expect(html).toContain('removeAtom(atom)');
    expect(html).toContain('composing = false;');
    expect(html).toContain("root.addEventListener('compositioncancel'");
  });

  it('escapes bootstrap markup instead of injecting it into the page', () => {
    expect(html).toContain('\\u003cquoted>');
    expect(html).not.toContain('"text":"<quoted>"');
  });

  it('rejects malformed image messages at the WebView boundary', () => {
    expect(parseComposerWebMessage(JSON.stringify({ type: 'paste-images-start', count: '2' }))).toBeNull();
    expect(parseComposerWebMessage(JSON.stringify({ type: 'scroll-edge', atTop: true, atBottom: false })))
      .toEqual({ type: 'scroll-edge', atTop: true, atBottom: false });
    expect(parseComposerWebMessage(JSON.stringify({ type: 'scroll-edge', atTop: 'yes', atBottom: false }))).toBeNull();
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-images-start',
      requestId: 'images-1',
      count: 2,
    }))).toEqual({
      type: 'paste-images-start',
      requestId: 'images-1',
      count: 2,
    });
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-image-failed',
      requestId: 'images-1',
      index: 1,
    }))).toEqual({
      type: 'paste-image-failed',
      requestId: 'images-1',
      index: 1,
    });
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-image',
      requestId: 'images-1',
      base64: '',
      mimeType: 'image/png',
      name: 'paste.png',
      index: 0,
    }))).toBeNull();
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-image',
      requestId: 'images-1',
      base64: 'PHN2Zz4=',
      mimeType: 'image/svg+xml',
      name: 'paste.svg',
      index: 0,
    }))).toBeNull();
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-image',
      requestId: 'images-1',
      base64: 'aGVsbG8=',
      mimeType: 'image/png',
      name: 'paste.png',
      index: 0,
    }))).toEqual({
      type: 'paste-image',
      requestId: 'images-1',
      base64: 'aGVsbG8=',
      mimeType: 'image/png',
      name: 'paste.png',
      index: 0,
    });
  });

  it('accepts bounded native text-paste requests and rejects malformed ones', () => {
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-text-request',
      requestId: '12',
    }))).toEqual({
      type: 'paste-text-request',
      requestId: '12',
    });
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-text-request',
      requestId: '13',
      text: 'cindy://session/a',
    }))).toEqual({
      type: 'paste-text-request',
      requestId: '13',
      text: 'cindy://session/a',
    });
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-text-request',
      requestId: 14,
      text: 'plain',
    }))).toBeNull();
    expect(parseComposerWebMessage(JSON.stringify({
      type: 'paste-text-request',
      requestId: '15',
      text: 42,
    }))).toBeNull();
  });
});
