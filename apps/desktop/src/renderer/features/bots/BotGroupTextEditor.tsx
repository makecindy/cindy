import { useLayoutEffect, useRef, useState, type RefObject, type KeyboardEvent } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import type { JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import Placeholder from '@tiptap/extension-placeholder';
import { Selection, TextSelection } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';
import { useTranslation } from 'react-i18next';
import {
  PastedTextChipNode,
  applyPastedTextChipEdit,
  replacePastedTextChipWithPlainText,
} from '@/components/new-chat/PastedTextChipNode';
import { composerDocIsMultiline } from '@/components/new-chat/composerDocState';
import {
  ComposerBulletList,
  ComposerListItem,
  ComposerOrderedList,
  handleComposerListEnter,
  handleStructuredListBackspace,
} from '@/components/new-chat/ComposerListNodes';
import { getComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { normalizeComposerDocumentJSON } from '@/lib/composerListDocument';
import {
  countPasteLines,
  isLongPasteText,
  LONG_PASTE_MAX_CHARS,
} from '@/components/new-chat/longPasteText';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { botGroupDraftDoc } from './botGroupAttachments';
import { BOT_GROUP_COMPOSER_INPUT } from './botGroupComposerChrome';
import type { BotGroupInitialPaste, BotGroupTextInput } from './botGroupTextInput';
import {
  botGroupClipboardText,
  botGroupEditorText,
  botGroupListDoc,
  botGroupTextOffset,
  botGroupUnchangedChips,
  locateBotGroupTextPosition,
} from './botGroupEditorText';

function positionAt(doc: PMNode, offset: number): number {
  const { pos, insideChip } = locateBotGroupTextPosition(doc, offset);
  return pos + (insideChip?.size ?? 0);
}

export function BotGroupTextEditor({
  value,
  initialPaste,
  initialListSelection,
  inputRef,
  disabled,
  readOnly,
  foldRestoredValue,
  label,
  placeholder,
  maxLength = -1,
  onChange,
  onKeyDown,
  onPaste,
  onFocus,
  onBlur,
  onSelect,
  ariaProps,
}: {
  value: string;
  initialPaste?: BotGroupInitialPaste | null;
  initialListSelection?: { start: number; end: number } | null;
  inputRef: RefObject<BotGroupTextInput | null>;
  disabled: boolean;
  readOnly: boolean;
  foldRestoredValue: boolean;
  label: string;
  placeholder: string;
  maxLength?: number;
  onChange: (text: string, edit: { start: number; end: number; caret: number }) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste: (event: React.ClipboardEvent<HTMLDivElement>) => void;
  onFocus: () => void;
  onBlur: () => void;
  onSelect: () => void;
  ariaProps: Record<string, string | undefined>;
}) {
  const { t } = useTranslation();
  const editable = !disabled && !readOnly;
  const latest = useRef({ onChange, onSelect, maxLength, editable, placeholder });
  latest.current = { onChange, onSelect, maxLength, editable, placeholder };
  const [edit, setEdit] = useState<{ pos: number; text: string } | null>(null);
  const [pasteReady, setPasteReady] = useState(!initialPaste);
  const initialSelection = useRef(initialListSelection);
  const labelFor = (text: string) =>
    t('newChat.pastedText.chipLabel', { lines: countPasteLines(text) });
  const chipNode = (text: string): JSONContent => ({
    type: 'pastedTextChip', attrs: { text, display: labelFor(text) },
  });
  const chipDoc = (text: string): JSONContent => ({
    type: 'doc', content: [{ type: 'paragraph', content: [chipNode(text)] }],
  });
  const plainNodes = (text: string): JSONContent[] =>
    text
      .split('\n')
      .flatMap((line, i) => [
        ...(i ? [{ type: 'hardBreak' }] : []),
        ...(line ? [{ type: 'text', text: line }] : []),
      ]);
  const [content] = useState(() => initialPaste
    ? botGroupDraftDoc(initialPaste.before + initialPaste.selected + initialPaste.after)
    : foldRestoredValue
      ? chipDoc(value)
      : botGroupListDoc(value) ?? botGroupDraftDoc(value));
  const editor = useEditor({
    immediatelyRender: true,
    editable,
    onCreate: ({ editor: created }) => {
      if (initialPaste) {
        const start = positionAt(created.state.doc, initialPaste.before.length);
        const end = positionAt(
          created.state.doc,
          initialPaste.before.length + initialPaste.selected.length,
        );
        const tr = created.state.tr
          .replaceWith(
            start,
            end,
            created.schema.nodes.pastedTextChip.create({
              text: initialPaste.text,
              display: labelFor(initialPaste.text),
            }),
          )
          .setMeta('preventUpdate', true);
        created.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, start + 1)));
        created.view.dom.focus();
        setPasteReady(true);
      }
    },
    extensions: [
      Document,
      Paragraph,
      Text,
      ComposerListItem,
      ComposerBulletList,
      ComposerOrderedList,
      HardBreak,
      History,
      PastedTextChipNode,
      Placeholder.configure({ placeholder: () => latest.current.placeholder }),
    ],
    content,
    editorProps: {
      clipboardTextSerializer: (_slice, view) => {
        const { doc, selection } = view.state;
        return botGroupClipboardText(doc, selection.from, selection.to);
      },
      handleKeyDown: (view, event) => {
        if (!latest.current.editable || event.defaultPrevented || view.composing || event.isComposing || event.keyCode === 229)
          return false;
        if (event.key === 'Backspace' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey)
          return handleStructuredListBackspace(view);
        if (event.key !== 'Enter') return false;
        const preference = getComposerSendShortcutPreference();
        return handleComposerListEnter(view, event, preference,
          preference === 'smart' && composerDocIsMultiline(view.state.doc));
      },
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-disabled': String(disabled),
        'aria-readonly': String(readOnly),
        ...(disabled ? {} : { tabindex: '0' }),
        class: `${BOT_GROUP_COMPOSER_INPUT} whitespace-pre-wrap`,
      },
      handleClickOn: (_view, _pos, node, nodePos) => {
        if (node.type.name !== 'pastedTextChip' || !latest.current.editable) return false;
        setEdit({ pos: nodePos, text: node.attrs.text });
        return true;
      },
      handlePaste: (view, event) => {
        if (!latest.current.editable) {
          event.preventDefault();
          return true;
        }
        const text = event.clipboardData?.getData('text/plain');
        if (!text || event.defaultPrevented) return false;
        event.preventDefault();
        if (
          latest.current.maxLength >= 0 &&
          botGroupEditorText(view.state.doc).length -
            (botGroupTextOffset(view.state.doc, view.state.selection.to) -
              botGroupTextOffset(view.state.doc, view.state.selection.from)) +
            text.length >
            latest.current.maxLength
        )
          return true;
        if (isLongPasteText(text))
          view.dispatch(
            view.state.tr.replaceSelectionWith(
              view.state.schema.nodes.pastedTextChip.create({ text, display: labelFor(text) }),
            ),
          );
        else {
          const { doc, selection, schema } = view.state;
          if (selection.from <= Selection.atStart(doc).from && selection.to >= Selection.atEnd(doc).to) {
            const list = botGroupListDoc(text);
            if (list) {
              const tr = view.state.tr.replaceWith(0, doc.content.size, schema.nodeFromJSON(list).content);
              view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)));
              return true;
            }
          }
          const nodes: PMNode[] = [];
          text.split('\n').forEach((line, i) => {
            if (i) nodes.push(view.state.schema.nodes.hardBreak.create());
            if (line) nodes.push(view.state.schema.text(line));
          });
          const slice = view.state.schema.nodes.paragraph.create(null, nodes).content;
          view.dispatch(
            view.state.tr.replaceWith(view.state.selection.from, view.state.selection.to, slice),
          );
        }
        return true;
      },
    },
    onUpdate: ({ editor: current, transaction }) => {
      const next = botGroupEditorText(current.state.doc);
      if (latest.current.maxLength >= 0 && next.length > latest.current.maxLength) {
        current.commands.setContent(transaction.before.toJSON(), { emitUpdate: false });
        return;
      }
      if (next === botGroupEditorText(transaction.before)) return;
      const start = transaction.before.content.findDiffStart(current.state.doc.content) ?? 1;
      const end = transaction.before.content.findDiffEnd(current.state.doc.content)?.a ?? start;
      latest.current.onChange(next, {
        start: botGroupTextOffset(transaction.before, start),
        end: botGroupTextOffset(transaction.before, end),
        caret: botGroupTextOffset(current.state.doc, current.state.selection.from),
      });
    },
    onSelectionUpdate: () => latest.current.onSelect(),
  });
  useLayoutEffect(() => {
    if (!editor || !pasteReady || editor.isDestroyed) return;
    const handle: BotGroupTextInput = {
      element: editor.view.dom,
      get value() {
        return botGroupEditorText(editor.state.doc);
      },
      get selectionStart() {
        return botGroupTextOffset(editor.state.doc, editor.state.selection.from);
      },
      get selectionEnd() {
        return botGroupTextOffset(editor.state.doc, editor.state.selection.to);
      },
      get maxLength() {
        return latest.current.maxLength;
      },
      isMultiline: () => composerDocIsMultiline(editor.state.doc),
      focus: () => editor.view.dom.focus(),
      setSelectionRange: (start, end) =>
        editor.view.dispatch(
          editor.state.tr.setSelection(
            TextSelection.create(
              editor.state.doc,
              positionAt(editor.state.doc, start ?? 0),
              positionAt(editor.state.doc, end ?? start ?? 0),
            ),
          ),
        ),
    };
    inputRef.current = handle;
    const selection = initialSelection.current;
    if (selection) {
      initialSelection.current = null;
      handle.setSelectionRange(selection.start, selection.end);
      if (latest.current.editable) handle.focus();
    }
    latest.current.onSelect();
    return () => {
      if (inputRef.current === handle) inputRef.current = null;
    };
  }, [editor, inputRef, pasteReady]);
  useLayoutEffect(() => {
    if (!editor || !pasteReady || editor.isDestroyed) return;
    if (editor.isEditable !== editable) editor.setEditable(editable, false);
    editor.view.dom.setAttribute('aria-label', label);
    for (const [key, val] of Object.entries(ariaProps)) {
      if (val === undefined) editor.view.dom.removeAttribute(key);
      else editor.view.dom.setAttribute(key, val);
    }
    const doc = editor.state.doc;
    const current = botGroupEditorText(doc);
    if (current !== value) {
      const restored = foldRestoredValue ? chipDoc(value) : !current ? botGroupListDoc(value) : null;
      if (restored) {
        editor.commands.setContent(restored, { emitUpdate: false });
        return;
      }
      let start = 0;
      while (start < current.length && start < value.length && current[start] === value[start])
        start++;
      let tail = 0;
      while (
        tail < current.length - start &&
        tail < value.length - start &&
        current[current.length - 1 - tail] === value[value.length - 1 - tail]
      )
        tail++;
      const end = current.length - tail;
      const from = locateBotGroupTextPosition(doc, start);
      const to = locateBotGroupTextPosition(doc, end);
      const keepChipText = (text: string): JSONContent[] =>
        isLongPasteText(text)
          ? [chipNode(text)]
          : plainNodes(text);
      const replacement = [
        ...keepChipText(from.insideChip?.text.slice(0, from.insideChip.offset) ?? ''),
        ...plainNodes(value.slice(start, value.length - tail)),
        ...keepChipText(to.insideChip?.text.slice(to.insideChip.offset) ?? ''),
      ];
      const fragment = editor.schema.nodeFromJSON({
        type: 'paragraph',
        content: replacement,
      }).content;
      const tr = editor.state.tr.replaceWith(from.pos, to.pos + (to.insideChip?.size ?? 0), fragment);
      if (botGroupEditorText(tr.doc) === value) {
        editor.view.dispatch(tr.setMeta('preventUpdate', true));
        return;
      }
      const inline: JSONContent[] = [];
      let offset = 0;
      for (const chip of botGroupUnchangedChips(doc, start, end, value.length - current.length)) {
        inline.push(...plainNodes(value.slice(offset, chip.start)), chip.node.toJSON());
        offset = chip.start + chip.length;
      }
      inline.push(...plainNodes(value.slice(offset)));
      editor.commands.setContent(normalizeComposerDocumentJSON({
        type: 'doc', content: [{ type: 'paragraph', content: inline }],
      }), { emitUpdate: false });
    }
  });
  return (
    <>
      <EditorContent
        editor={editor}
        onKeyDownCapture={onKeyDown}
        onPasteCapture={onPaste}
        onFocus={onFocus}
        onBlur={onBlur}
        aria-placeholder={placeholder}
        data-bot-group-composer-loading={!pasteReady && !disabled ? '' : undefined}
      />
      {edit && (
        <ToolPayloadLightbox
          payload={{ kind: 'text', title: t('newChat.pastedText.editTitle'), text: edit.text }}
          textEdit={{
            cancelLabel: t('newChat.pastedText.cancelEdit'),
            saveLabel: t('newChat.pastedText.saveEdit'),
            onSave: (text) => {
              if (
                !editor ||
                !editable ||
                (maxLength >= 0 && value.length - edit.text.length + text.length > maxLength)
              )
                return;
              if (text.length > LONG_PASTE_MAX_CHARS) {
                replacePastedTextChipWithPlainText(editor, edit.pos, edit.text, text);
                return;
              }
              applyPastedTextChipEdit(
                editor,
                edit.pos,
                edit.text,
                text ? { text, display: labelFor(text) } : null,
              );
            },
          }}
          onClose={() => setEdit(null)}
        />
      )}
    </>
  );
}
