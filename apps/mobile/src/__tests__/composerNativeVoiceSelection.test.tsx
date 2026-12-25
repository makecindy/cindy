// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act, createElement, createRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { ComposerNativeInput } from '@/session/ComposerNativeInput.ios';
import type { ComposerRichInputHandle, ComposerRichInputProps } from '@/session/ComposerRichInput';
import { appendComposerNode, type ComposerDocument } from '@/session/composerDocument';

const bridge = vi.hoisted(() => ({ props: {} as any, setDocument: vi.fn(), writeImage: vi.fn(), deleteImage: vi.fn() }));
vi.mock('expo', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    requireOptionalNativeModule: () => ({}),
    requireNativeView: () => forwardRef((props, ref) => {
      bridge.props = props;
      useImperativeHandle(ref, () => ({ setDocument: bridge.setDocument }));
      return null;
    }),
  };
});
vi.mock('react-native-reanimated', () => ({
  default: { View: ({ children }: { children: ReactNode }) => createElement('div', null, children) },
  useAnimatedStyle: () => ({}),
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ mode: 'light' }) }));
vi.mock('expo-file-system', () => ({ File: class { uri = 'file:///cache/native-paste.png'; }, Paths: {} }));
vi.mock('expo-file-system/legacy', () => ({ EncodingType: { Base64: 'base64' }, writeAsStringAsync: bridge.writeImage, deleteAsync: bridge.deleteImage }));

const cleanups: Array<() => void> = [];
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => { cleanups.splice(0).forEach((cleanup) => cleanup()); vi.clearAllMocks(); });
function mount(text: string, initialProps: Partial<ComposerRichInputProps> = {}) {
  const container = document.createElement('div');
  const root = createRoot(container);
  const ref = createRef<ComposerRichInputHandle>();
  const render = (text: string, prefix: ComposerDocument['nodes'] = [], props = initialProps) => {
    const document: ComposerDocument = { version: 1, nodes: [...prefix, { type: 'text', text }] };
    act(() => root.render(createElement(ComposerNativeInput, {
      ref, document, height: 40, theme: {}, onChangeDocument: vi.fn(), ...props,
    } as unknown as ComposerRichInputProps & { ref: typeof ref })));
    return document;
  };
  render(text);
  cleanups.push(() => act(() => root.unmount()));
  return { input: ref, render };
}

function runSessionQuoteEffect(bindings: Record<string, unknown>) {
  const page = ts.createSourceFile('session.tsx', readFileSync('app/sessions/[sessionId].tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(page) === 'useEffect'
      && node.arguments[1]?.getText(page) === '[applyComposerDocument, composerDraftHydrated, quotes, sessionId]') effect = node.arguments[0];
    ts.forEachChild(node, visit);
  };
  visit(page);
  if (!effect) throw new Error('Missing session quote effect');
  const code = ts.transpileModule(`const effect = ${effect.getText(page)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function(...Object.keys(bindings), `${code}\neffect();`)(...Object.values(bindings));
}

it.each<{ draft: ComposerDocument['nodes']; end: number }>([
  { draft: [{ type: 'text', text: '帮我看看' }], end: 5 },
  { draft: [{ type: 'quote', quote: { text: '第一段' } }], end: 2 },
])('puts the caret after selected text added to a draft without raising the keyboard ($end)', ({ draft, end }) => {
  const { input, render } = mount('');
  const document: ComposerDocument = { version: 1, nodes: draft };
  render('', [], { document });
  const applied = vi.fn();
  runSessionQuoteEffect({
    appendComposerNode, applyComposerDocument: applied, clearQuotes: vi.fn(), composerDocumentRef: { current: document },
    composerDraftHydrated: true, composerInputRef: input, messageEditingRef: { current: null }, queueEditingRef: { current: null },
    quotes: [{ text: '选中的内容' }], sessionId: 's1',
  });
  const next = applied.mock.calls[0]![0] as ComposerDocument;
  expect(next.nodes).toEqual([...draft, { type: 'quote', quote: { text: '选中的内容' } }]);
  expect(bridge.setDocument).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ nodes: next.nodes.map((node) => expect.objectContaining({ node })) }), end, false,
  );
});

it('keeps the final dictated caret across render and stale native selection echoes', () => {
  const { input, render } = mount('第一句');
  const final = '第一句，第二句话🙂。';
  input.current!.rememberSelection(final, { start: final.length, end: final.length });
  expect(input.current!.getSelection(final).end).toBe(final.length);
  const document = render(final);
  bridge.props.onSelectionChange({ nativeEvent: { start: 3, end: 3, revision: 0 } });
  const end = input.current!.getSelection(final).end;
  expect(end).toBe(final.length);
  input.current!.applyDocumentAndFocusSelection(document, end);
  expect(bridge.setDocument).toHaveBeenLastCalledWith(expect.anything(), final.length, true);
});

it('allows the stop callback to restore the caret after the final transcript renders', () => {
  const { input, render } = mount('开头');
  const inputBeforeStop = input.current!;
  const final = '开头，最后一句话。';
  inputBeforeStop.rememberSelection(final, { start: final.length, end: final.length });
  const document = render(final);
  const end = input.current!.getSelection(final).end;
  if (input.current === inputBeforeStop) {
    inputBeforeStop.applyDocumentAndSetSelection(document, end);
  }
  expect(bridge.setDocument).toHaveBeenCalledWith(expect.anything(), final.length, false);
});

it('restores the insertion end before an existing suffix and maps quote attachments', () => {
  const { input, render } = mount('前后');
  const final = '前语音内容后';
  input.current!.rememberSelection(final, { start: 5, end: 5 });
  const document = render(final, [{ type: 'quote', quote: { text: '引用' } }]);
  input.current!.applyDocumentAndFocusSelection(document, input.current!.getSelection(final).end);
  expect(bridge.setDocument).toHaveBeenLastCalledWith(expect.anything(), 6, true);
});

it('lets subsequent native editing own the caret instead of reusing dictation memory', () => {
  const { input, render } = mount('语音');
  input.current!.rememberSelection('语音结果', { start: 4, end: 4 });
  render('语音结果');
  bridge.props.onDocumentChange({ nativeEvent: {
    document: { version: 1, nodes: [{ type: 'text', text: '语音结果' }] }, revision: 1,
  } });
  bridge.props.onSelectionChange({ nativeEvent: { start: 1, end: 1, revision: 1 } });
  expect(input.current!.getSelection('语音结果').end).toBe(1);
  expect(input.current!.getSelection('别的草稿').end).toBe(4);
});

it.each([{ images: [] }, { images: ['eA=='] }])('does not let a rejected native image batch release an accepted batch placeholder ($images)', async ({ images }) => {
  let finishWrite!: () => void;
  bridge.writeImage.mockReturnValue(new Promise<void>((resolve) => { finishWrite = resolve; }));
  bridge.deleteImage.mockResolvedValue(undefined);
  let placeholders = 0;
  const fail = vi.fn(() => { placeholders -= 1; });
  const deliver = vi.fn(() => { placeholders -= 1; });
  const props = {
    onPasteImages: deliver,
    onPasteImagesLoading: (count: number) => { placeholders += count; },
    onPasteImagesLoadFailed: fail,
  };
  const { render } = mount('draft with an image', props);
  act(() => bridge.props.onPasteImages({ nativeEvent: { images: ['eA=='] } }));
  expect(placeholders).toBe(1);
  render('draft with an image', [], { ...props, onPasteImages: undefined, onPasteImagesLoading: undefined });
  act(() => bridge.props.onPasteImages({ nativeEvent: { images } }));
  expect(placeholders).toBe(1);
  expect(fail).not.toHaveBeenCalled();
  expect(bridge.writeImage).toHaveBeenCalledTimes(1);
  await act(async () => finishWrite());
  expect(deliver).toHaveBeenCalledExactlyOnceWith(['file:///cache/native-paste.png']);
  expect(placeholders).toBe(0);
  expect(fail).not.toHaveBeenCalled();
});

it('hands native the dictation insertion point so it can scroll to new text', () => {
  const { input, render } = mount('前后');
  expect(bridge.props.document.caret).toBeUndefined();
  const partial = '前语音内容后';
  input.current!.rememberSelection(partial, { start: 5, end: 5 });
  render(partial, [{ type: 'quote', quote: { text: '引用' } }]);
  expect(bridge.props.document.caret).toBe(6);
  render('别的草稿');
  expect(bridge.props.document.caret).toBeUndefined();
});

it('ignores late selection events from before a document edit', () => {
  const { input, render } = mount('hello');
  const document = render('hello!');
  act(() => bridge.props.onDocumentChange({ nativeEvent: { document, revision: 2 } }));
  bridge.props.onSelectionChange({ nativeEvent: { start: 2, end: 4, revision: 2 } });
  bridge.props.onSelectionChange({ nativeEvent: { start: 1, end: 1, revision: 1 } });
  expect(input.current!.getSelection('hello!')).toEqual({ start: 2, end: 4, atomRange: { start: 0, end: 0 } });
});

it('reuses the native payload for a height-only change but updates its revision on edits', () => {
  const { render } = mount('sample');
  const document: ComposerDocument = { version: 1, nodes: [{ type: 'text', text: 'sample' }] };
  render('', [], { document });
  const previous = bridge.props.document;
  render('', [], { document, height: 65 });
  expect(bridge.props.document).toBe(previous);
  act(() => bridge.props.onDocumentChange({ nativeEvent: { revision: 2, document } }));
  render('', [], { document, height: 75 });
  expect(bridge.props.document.ack).toBe(2);
  expect(bridge.props.document.nodes[0].node.text).toBe('sample');
});

it('passes the tap round only with the traced voice edit', () => {
  const { input, render } = mount('');
  const document = render('abc');
  input.current!.applyDocumentAndFocusSelection(document, 2, { showKeyboardIf: () => true, voiceKeyboardRound: 'ios-tap-4' });
  expect(bridge.setDocument).toHaveBeenLastCalledWith(expect.objectContaining({ voiceKeyboardRound: 'ios-tap-4' }), 2, true);
  input.current!.applyDocumentAndFocusSelection(document, 1);
  expect(bridge.setDocument).toHaveBeenLastCalledWith(expect.not.objectContaining({ voiceKeyboardRound: expect.anything() }), 1, true);
});
