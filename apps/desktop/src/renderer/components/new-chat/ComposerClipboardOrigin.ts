import { Extension } from '@tiptap/core';
import { Fragment, Slice, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';

import { prepareComposerClipboard, resolveOwnComposerHtml, signComposerHtml } from '@/lib/composerClipboardOrigin';
import { COMPOSER_QUOTE_NODE_TYPE } from '@/lib/composerQuoteDocument';

import { htmlCarriesOwnChipMarkup } from './pastePipeline';

const CHIP_TEXT_ATTRIBUTE: Record<string, string> = {
  mentionChip: 'label',
  pastedTextChip: 'display',
  [COMPOSER_QUOTE_NODE_TYPE]: 'text',
};

function requiresCindyOrigin(node: PMNode): boolean {
  if (node.type.name in CHIP_TEXT_ATTRIBUTE) return true;
  if (node.type.name !== 'bulletList' && node.type.name !== 'orderedList') return false;
  const { separator, marker, start } = node.attrs;
  return (
    !/^[ \t]*$/.test(String(separator ?? '')) ||
    !/^[-+*•.)、]?$/.test(String(marker ?? '')) ||
    !/^\d*$/.test(String(start ?? ''))
  );
}

function plainTextSlice(schema: Schema, text: string): Slice {
  const nodes: PMNode[] = [];
  text.split(/\r\n?|\n/).forEach((line, index) => {
    if (index > 0) nodes.push(schema.nodes.hardBreak.create());
    if (line) nodes.push(schema.text(line));
  });
  return new Slice(Fragment.from(nodes), 0, 0);
}

function withoutForeignChips(slice: Slice, schema: Schema): Slice {
  let found = false;
  slice.content.descendants((node) => {
    found ||= requiresCindyOrigin(node);
    return !found;
  });
  if (!found) return slice;
  const text = slice.content.textBetween(0, slice.content.size, '\n', (node) => {
    if (node.type.name === 'hardBreak') return '\n';
    const attribute = CHIP_TEXT_ATTRIBUTE[node.type.name];
    return attribute ? String(node.attrs[attribute] ?? '') : '';
  });
  return plainTextSlice(schema, text);
}

export const ComposerClipboardOrigin = Extension.create({
  name: 'composerClipboardOrigin',

  addProseMirrorPlugins() {
    let parsingForeignHtml = false;
    return [
      new Plugin({
        props: {
          transformPastedHTML: (html) => {
            const own = resolveOwnComposerHtml(html);
            parsingForeignHtml = own === null;
            return own ?? html;
          },
          transformPasted: (slice, view) => {
            const foreign = parsingForeignHtml;
            parsingForeignHtml = false;
            return foreign ? withoutForeignChips(slice, view.state.schema) : slice;
          },
          handleDrop: (view, event) => {
            if (view.dragging?.slice) return false;
            const html = event.dataTransfer?.getData('text/html');
            const text = event.dataTransfer?.getData('text/plain');
            if (!html || !text || !htmlCarriesOwnChipMarkup(html) || resolveOwnComposerHtml(html) !== null) {
              return false;
            }
            const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (!target) return false;
            view.focus();
            view.dispatch(
              view.state.tr
                .replaceRange(target.pos, target.pos, plainTextSlice(view.state.schema, text))
                .setMeta('uiEvent', 'drop'),
            );
            return true;
          },
        },
        view: ({ dom }) => {
          prepareComposerClipboard();
          const sign = (event: ClipboardEvent | DragEvent) => {
            const data = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
            const html = data?.getData('text/html');
            if (!data || !html || !htmlCarriesOwnChipMarkup(html)) return;
            const signed = signComposerHtml(html);
            if (signed) data.setData('text/html', signed);
          };
          dom.addEventListener('copy', sign);
          dom.addEventListener('cut', sign);
          dom.addEventListener('dragstart', sign);
          return {
            destroy: () => {
              dom.removeEventListener('copy', sign);
              dom.removeEventListener('cut', sign);
              dom.removeEventListener('dragstart', sign);
            },
          };
        },
      }),
    ];
  },
});
