// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor, Node, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
const mocks = vi.hoisted(() => ({ list: vi.fn(), session: vi.fn() }));
vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: mocks.list, getSessionFor: mocks.session }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {} }));
import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';
import { serializeEditorContent, type SerializedComposerContent } from '@/components/new-chat/composerContentSerialization';
import { applyPastedTextChipEdit } from '@/components/new-chat/PastedTextChipNode';
import type { QueuedMessage } from '@/lib/makerChatStore';
import { queueMessageToComposerEditDraft } from '@/lib/queueComposerEdit';

const TestPastedTextChip = Node.create({
  name: 'pastedTextChip', inline: true, group: 'inline', atom: true,
  addAttributes() { return { text: { default: '' }, display: { default: '' } }; },
  renderHTML({ HTMLAttributes }) { return ['span', HTMLAttributes]; },
});
const editors: Editor[] = [];
function makeEditor(content?: JSONContent): Editor {
  const editor = new Editor({ element: document.createElement('div'), extensions: [Document, Paragraph, Text, ComposerListItem, ComposerBulletList, ComposerOrderedList, TestPastedTextChip], content: content ?? doc(paragraph()) });
  editors.push(editor);
  return editor;
}
const clone = (value: JSONContent): JSONContent => JSON.parse(JSON.stringify(value)) as JSONContent;
const text = (value: string): JSONContent => ({ type: 'text', text: value });
const chip = (value: string): JSONContent => ({ type: 'pastedTextChip', attrs: { text: value, display: 'Pasted text' } });
const paragraph = (...content: JSONContent[]): JSONContent => ({ type: 'paragraph', ...(content.length ? { content } : {}) });
const bulletItem = (...content: JSONContent[]): JSONContent => ({ type: 'listItem', content });
const bulletList = (...items: JSONContent[]): JSONContent => ({ type: 'bulletList', attrs: { marker: '-', separator: ' ' }, content: items });
const orderedList = (start: number, ...items: JSONContent[]): JSONContent => ({ type: 'orderedList', attrs: { start, marker: '.', separator: ' ' }, content: items });
const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content });
function chipTexts(node: JSONContent | null | undefined): string[] {
  if (!node) return [];
  if (node.type === 'pastedTextChip') return [String(node.attrs?.text ?? '')];
  return (node.content ?? []).flatMap(chipTexts);
}
function queueEntry(textValue: string, pastedTextRanges: NonNullable<QueuedMessage['chatMessage']['pastedTextRanges']> = []): QueuedMessage {
  return { clientId: 'queue-1', text: textValue, persistedContent: JSON.stringify({ text: textValue }), model: 'model', effort: 'medium', permissionMode: 'default', workingDir: 'C:\\workspace', files: [], chatMessage: { clientId: 'queue-1', role: 'user', content: textValue, isStreaming: false, ...(pastedTextRanges.length ? { pastedTextRanges } : {}) }, createOpts: { agentKind: 'claude-code', workingDir: 'C:\\workspace', model: 'model' } };
}
function queueEdit(serialized: SerializedComposerContent): { serialized: SerializedComposerContent; draft: JSONContent | null } {
  const prepared = queueMessageToComposerEditDraft('session-1', queueEntry(serialized.text, serialized.pastedTextRanges));
  const draft = prepared.draft.text;
  return { serialized: serializeEditorContent(makeEditor(draft ? clone(draft) : undefined)), draft };
}
function expectQueueEditsStable(sent: SerializedComposerContent, rounds = 5): void {
  let current = sent;
  for (let round = 1; round <= rounds; round += 1) {
    const next = queueEdit(current).serialized;
    expect(next.text, `round ${round}`).toBe(sent.text);
    expect(next.pastedTextRanges, `round ${round}`).toEqual(sent.pastedTextRanges);
    current = next;
  }
}
afterEach(() => { for (const editor of editors.splice(0)) editor.destroy(); });
describe('queued message editing with pasted blocks in list items', () => {
  it('keeps pasted list blocks stable across five queue edits', () => {
    const pasted = ['    function demo() {', '\tconst tabbed = 1;', '', '        deeplyNested();', ' oneSpaceShallow();', '    }'].join('\n');
    const sent = serializeEditorContent(makeEditor(doc(bulletList(bulletItem(paragraph(chip(pasted)))))));
    expect(sent.text).toBe('-     function demo() {\n  \tconst tabbed = 1;\n  \n          deeplyNested();\n   oneSpaceShallow();\n      }');
    const first = queueEdit(sent);
    expect(chipTexts(first.draft)).toEqual([pasted]);
    expect(first.serialized.text).toBe(sent.text);
    expect(first.serialized.pastedTextRanges).toEqual(sent.pastedTextRanges);
    expectQueueEditsStable(sent);
  });
  it('keeps wide ordered markers stable across five queue edits', () => {
    const pasted = ['    const first = 1;', '        const second = 2;', '    const third = 3;'].join('\n');
    const sent = serializeEditorContent(makeEditor(doc(orderedList(10, bulletItem(paragraph(chip(pasted))), bulletItem(paragraph(text('next item')))))));
    expect(sent.text).toBe('10.     const first = 1;\n            const second = 2;\n        const third = 3;\n11. next item');
    const first = queueEdit(sent);
    expect(chipTexts(first.draft)).toEqual([pasted]);
    expect(first.serialized.text).toBe(sent.text);
    expectQueueEditsStable(sent);
  });
  it('uses expanded width for a tab-separated list prefix', () => {
    const pasted = ['    alpha();', '    beta();'].join('\n');
    const list = { type: 'bulletList', attrs: { marker: '-', separator: '\t' }, content: [bulletItem(paragraph(chip(pasted)))] };
    const sent = serializeEditorContent(makeEditor(doc(list)));
    const first = queueEdit(sent);
    expect(chipTexts(first.draft)).toEqual([pasted]);
    expect(first.serialized.text).toBe(sent.text);
  });
  it('leaves lines shallower than the list indent untouched', () => {
    const wire = '- first\n shallow\nsecond';
    const prepared = queueMessageToComposerEditDraft('session-1', queueEntry(wire, [{ start: 2, end: wire.length, display: 'Pasted' }]));
    expect(chipTexts(prepared.draft.text)).toEqual(['first\n shallow\nsecond']);
  });
  it('keeps a nested list stable across five queue edits', () => {
    const pasted = ['    const nested = true;', '    return nested;'].join('\n');
    const sent = serializeEditorContent(makeEditor(doc(bulletList(bulletItem(paragraph(text('parent')), bulletList(bulletItem(paragraph(chip(pasted)))))))));
    expect(sent.text).toContain('- parent\n  -     const nested = true;\n        return nested;');
    const first = queueEdit(sent);
    expect(first.serialized.text).toBe(sent.text);
    expect(first.serialized.pastedTextRanges).toEqual(sent.pastedTextRanges);
    expectQueueEditsStable(sent);
  });
  it('strips one indent from both pasted blocks in one message', () => {
    const a = ['    const a = 1;', '    const b = 2;'].join('\n');
    const b = ['        const c = 3;', '\tconst d = 4;'].join('\n');
    const sent = serializeEditorContent(makeEditor(doc(bulletList(bulletItem(paragraph(chip(a))), bulletItem(paragraph(chip(b)))))));
    const first = queueEdit(sent);
    expect(chipTexts(first.draft)).toEqual([a, b]);
    expect(first.serialized.text).toBe(sent.text);
    expect(first.serialized.pastedTextRanges).toEqual(sent.pastedTextRanges);
  });
  it('preserves indentation the user changes while editing the queued message', () => {
    const pasted = ['    const a = 1;', '    const b = 2;'].join('\n');
    const sent = serializeEditorContent(makeEditor(doc(bulletList(bulletItem(paragraph(chip(pasted)))))));
    const first = queueEdit(sent);
    expect(chipTexts(first.draft)).toEqual([pasted]);
    const draftEditor = makeEditor(clone(first.draft!));
    let chipPos = -1;
    draftEditor.state.doc.descendants((node, pos) => { if (node.type.name === 'pastedTextChip' && chipPos < 0) chipPos = pos; return true; });
    expect(chipPos).toBeGreaterThanOrEqual(0);
    const edited = ['        const a = 1;', '    const b = 2;', '', '\tconst c = 3;', '  const d = 4;'].join('\n');
    expect(applyPastedTextChipEdit(draftEditor, chipPos, pasted, { text: edited, display: 'Pasted text' })).toBe(true);
    const saved = serializeEditorContent(draftEditor);
    expect(saved.text).toBe('-         const a = 1;\n      const b = 2;\n  \n  \tconst c = 3;\n    const d = 4;');
    expectQueueEditsStable(saved);
  });
});
